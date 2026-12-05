import type { IncomingMessage, ServerResponse } from 'node:http';
import { extractLocalDocument, identifyLocalDocument } from '@mangekyo/executor-document-extraction/local';
import { mineruSupports } from '@mangekyo/executor-document-extraction/mineru';
import type { CrossModuleWrites } from '../../kernel/src/commands/contracts.ts';
import {
  commandId, createSettledDerivation, factId, isFactUnavailable, isKernelErrorKind, LifecycleError,
  type CommandHooks, type CommandId, type Db, type DbTransaction, type FactId, type Json, type Tick,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import type { WorkRef } from '../../kernel/src/work/index.ts';
import { gradeIntakeView } from '../../modules/activity/captured-paper-grade-view.ts';
import capturedPaperGrade from '../../modules/activity/derivers/captured-paper-grade.ts';
import * as intakeOps from '../../modules/capture/intake-operations.ts';
import { buildWorkbookDraftFromIntakeSelection, projectIntakeQuestionCards, type IntakeWorkbookSelection } from '../../modules/capture/intake-question-cards.ts';
import {
  enableIntakeLearningCommand, intakeLearningInput, appendIntakePagesCommand, captureIntakeCommand, completeCloudIntakeCommand, completeVisionIntakeCommand,
  correctIntakeCommand, intakeDocument, intakeDocumentPages, intakePurpose, intakeTextLimit,
  pendingMineruExtraction, pendingVisionExtraction, retainedWithoutExtraction, retryVisionIntakeCommand,
  setIntakeResearchCommand, type IntakeExtraction, type IntakeOriginal,
} from '../../modules/capture/intake-values.ts';
import type { IntakeMetadata } from '../../modules/capture/intake-view.ts';
import type { paperReturnSelection } from '../../modules/capture/paper.ts';
import { clientRequest, RequestError, submittedWatermark } from '../../modules/capture/request.ts';
import { captureSourceType } from '../../modules/capture/source.ts';
import {
  assetType as questionAssetType, classifyConfirmIntakeError, confirmIntakeQuestionsCommand,
  parseBankConfirmRequest, summarizeIntakeQuestionConfirmation,
} from '../../modules/content/intake-question-bank.ts';
import { questionMetaDraftType, questionStateType } from '../../modules/content/question-state.ts';
import { materialType } from '../../modules/content/text-material.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import type { IntakePaperIngestor } from './context.ts';
import { readHttpBody, sendHttpJson } from './http-kit.ts';
import { parseRequest, stableId, studioHost, studioLearner, ulidPattern } from './identity.ts';
import { cloudIntakeSlot, enqueueCloudIntake, mineruToken, type CloudIntakeInput } from './intake-cloud.ts';
import { completeIntakeWorkCommand, intakeCaptureId, intakeIdFor, openIntakeLifecycle } from './intake-lifecycle.ts';
import { digest, openIntakeObjects } from './intake-objects.ts';
import { completeVisionIntake, enqueueVisionIntake, resolveVisionIntakeConfig, type VisionIntakeInput, type VisionOcrCallTelemetry } from './intake-vision.ts';

export { intakeSwiftTimeoutMs } from '@mangekyo/executor-document-extraction/local';
export type { IntakeMetadata };

type LocalDocumentKind = Parameters<typeof extractLocalDocument>[0];

export const intakeWriteTargets = {
  [enableIntakeLearningCommand]: { set_purpose: [materialType] },
  [captureIntakeCommand]: { create: [materialType] },
  [correctIntakeCommand]: { correct: [materialType] },
  [completeCloudIntakeCommand]: { correct: [materialType] },
  [completeVisionIntakeCommand]: { correct: [materialType] },
  [retryVisionIntakeCommand]: { correct: [materialType] },
  [appendIntakePagesCommand]: { correct: [materialType] },
  [confirmIntakeQuestionsCommand]: { create: [questionAssetType, questionStateType, questionMetaDraftType] },
} satisfies CrossModuleWrites;

export const readBody = (request: IncomingMessage, limit: number) =>
  readHttpBody(request, limit, () => new RequestError(413, '请求内容过长。'));

export type IntakeUpload = Omit<intakeOps.IntakeCaptureInput, 'bytes'> & { readonly bytes: Buffer };

const isBlindDropMedia = (mediaType: string | undefined) =>
  mediaType === 'application/pdf' || mediaType === 'image/png' || mediaType === 'image/jpeg';

export function captureBlindDrop(intake: Pick<ReturnType<typeof openIntake>, 'capture'>, upload: IntakeUpload) {
  if (upload.expiresAt !== undefined || (upload.purposePreset !== undefined && upload.purposePreset !== 'learning'))
    throw new RequestError(400, '盲投会保存原卷并切题，请选择学习使用。');
  if (!isBlindDropMedia(identifyLocalDocument(upload.bytes, '', undefined)?.mediaType))
    throw new RequestError(415, '盲投支持 PDF、PNG 或 JPEG 原件。');
  const requestId = `blind-drop-${digest(Buffer.from(clientRequest(upload.requestId)))}`;
  return intake.capture({ ...upload, requestId, extraction: 'vision_llm', purposePreset: 'learning', blindDrop: true });
}

export function openIntake(
  db: Db,
  captureModule: LoadedModule,
  content: LoadedModule,
  hooks: CommandHooks = createStudioCommandHooks(),
  workbook?: { save(input: unknown): Promise<{ id: string }> },
) {
  const host = studioHost(db);
  const runtime = { modules: [captureModule, content], crossModuleWrites: intakeWriteTargets };
  const exec = host.boundHandler(runtime.modules, hooks, undefined, { crossModuleWrites: intakeWriteTargets });
  const objects = openIntakeObjects(db);
  const lifecycle = openIntakeLifecycle(db, objects.erase);
  const saveWith = (before: (tx: DbTransaction, tick: Tick) => Promise<void>) =>
    host.boundHandler(runtime.modules, {
      async onFactsChanged(tx, tick, changes) {
        await before(tx, tick);
        await hooks.onFactsChanged(tx, tick, changes);
      },
    }, undefined, { crossModuleWrites: intakeWriteTargets });
  const readGrades = createSettledDerivation(db, { learner: studioLearner, purpose: intakePurpose }, capturedPaperGrade);
  const grades = (documentId: ReturnType<typeof intakeIdFor>, rev: number) =>
    readGrades(documentId, { documentId }, value => value.intake.rev === rev &&
      (value.items.length > 0 || value.references.length > 0 || Boolean(value.process?.length)));

  const prepareDeps: Parameters<typeof intakeOps.prepareIntakeCapture>[1] = {
    isBuffer: Buffer.isBuffer,
    parseWatermark: submittedWatermark,
    materialIdFor: requestId => factId(stableId('intake-material', requestId)),
    identify: (bytes, ext, declaredType) => identifyLocalDocument(bytes as Buffer, ext, declaredType),
    sha256: bytes => digest(bytes as Buffer),
  };

  const factsFor = (materialId: string, watermark?: string) => {
    const id = factId(materialId);
    const intakeId = intakeIdFor(id);
    return host.snapshot(async tx => {
      if (watermark !== undefined) await lifecycle.checkCapture(tx, id, watermark);
      const material = await host.read(tx, intakePurpose).fact(id, { mode: 'following' });
      if (watermark !== undefined && material.type === captureSourceType) {
        throw new RequestError(409, '同一个请求标识已用于纸卷拍回。');
      }
      const document = await host.read(tx, intakePurpose).fact(intakeId, { mode: 'following' });
      return { id, material, document, intakeId };
    });
  };
  const readFacts = (materialId: string, watermark?: string) =>
    factsFor(materialId, watermark).catch(e => {
      throw intakeOps.translateIntakeReadError(e, e instanceof LifecycleError, isFactUnavailable(e));
    });
  const projectFacts = (f: Awaited<ReturnType<typeof factsFor>>) =>
    ({
      ...intakeOps.projectIntakeFacts(f.id, f.material.value, f.document.value, f.document.ref.rev, f.document.purpose),
      teaching: [f.material, f.document].every(row => row.purpose.includes('teaching') || row.purpose.includes('all')),
    });
  const metadataFor = async (materialId: string, watermark?: string): Promise<IntakeMetadata & { teaching: boolean; questionCards: ReturnType<typeof projectIntakeQuestionCards> }> => {
    const f = await readFacts(materialId, watermark);
    return { ...projectFacts(f), questionCards: projectIntakeQuestionCards(f.document.value) };
  };
  const metadataOrNull = (materialId: string, watermark: string) =>
    metadataFor(materialId, watermark).catch(e => (e instanceof RequestError && e.status === 404 ? null : Promise.reject(e)));

  const runCommand = async (
    materialId: string, type: string, id: CommandId, input: Json,
    translate: (e: unknown, unavailable: boolean) => unknown, runner = exec,
  ) => {
    try {
      await runner({ purpose: intakePurpose, type, id, input });
    } catch (error) {
      throw translate(error, isFactUnavailable(error));
    }
    return metadataFor(materialId);
  };

  async function commitCapture(
    materialId: FactId,
    requestId: string,
    deletionWatermark: string,
    matches: (prior: IntakeMetadata) => boolean,
    stage: (commit: (install: () => Promise<void>, commandInput: Json, enqueue?: (tx: DbTransaction, tick: Tick) => Promise<void>) => Promise<void>) => Promise<void>,
  ) {
    const prior = await metadataOrNull(materialId, deletionWatermark);
    if (prior) {
      if (!matches(prior)) throw new RequestError(409, '同一个请求标识已经用于不同文件或标题。');
      return { ...prior, created: false };
    }
    let installed = false;
    try {
      await stage((install, commandInput, enqueue) =>
        saveWith(async (tx, tick) => {
          await install();
          installed = true;
          await enqueue?.(tx, tick);
        })({
          purpose: intakePurpose,
          type: captureIntakeCommand,
          id: intakeCaptureId(requestId),
          deletionWatermark,
          input: commandInput,
        }).then(() => undefined),
      );
    } catch (error) {
      if (error instanceof LifecycleError) throw error;
      const raced = await metadataOrNull(materialId, deletionWatermark);
      if (raced && matches(raced)) return { ...raced, created: false };
      if (raced || isKernelErrorKind(error, 'duplicate_command')) {
        throw new RequestError(409, '同一个请求标识已经用于不同内容。');
      }
      throw error;
    }
    return { ...(await metadataFor(materialId)), created: installed };
  }

  async function useEphemeral(
    materialId: FactId, watermark: string, expiresAt: string, signal: AbortSignal | undefined,
    entries: readonly { bytes: Buffer; original: IntakeOriginal; detected: intakeOps.DetectedDocument }[],
  ) {
    signal?.throwIfAborted();
    const expiry = Date.parse(expiresAt);
    const check = () => host.snapshot(tx => lifecycle.checkCapture(tx, materialId, watermark));
    await check();
    return objects.withEphemeralOriginals(materialId, entries, expiry, async read => {
      const pages: string[] = [];
      for (const [index, entry] of entries.entries()) {
        signal?.throwIfAborted();
        const bytes = await read(index + 1, entry.original);
        try {
          const extracted = await extractLocalDocument(entry.detected.kind as LocalDocumentKind, '-', bytes, intakeTextLimit);
          if (extracted.text) pages.push(extracted.text);
        } finally { bytes.fill(0); }
      }
      signal?.throwIfAborted();
      if (Date.now() >= expiry) throw new RequestError(410, '临时原件已到期。');
      await check();
      return { purposePreset: 'ephemeral_24h' as const, expiresAt, shredded: true, text: pages.join('\n\n').slice(0, 2_000_000) };
    }, signal);
  }

  async function extractLocalPages(
    pages: readonly { bytes: Buffer; detected: intakeOps.DetectedDocument }[],
    staged: readonly string[],
  ): Promise<IntakeExtraction> {
    const results: IntakeExtraction[] = [];
    for (const [index, { bytes, detected }] of pages.entries()) {
      results.push(await extractLocalDocument(detected.kind as LocalDocumentKind, staged[index]!, bytes, intakeTextLimit));
    }
    const readable = results.filter(result => result.text.trim());
    const first = readable[0];
    if (!first) {
      const failure = results.find(result => result.error);
      return {
        ...retainedWithoutExtraction, method: failure?.method ?? results[0]!.method, pages: pages.length,
        error: failure?.error ?? '多页原件已保存，本地识别未得到可读文字。',
      };
    }
    const merged = readable.map(result => result.text.trim()).join('\n\n');
    const text = merged.slice(0, intakeTextLimit).toWellFormed();
    const truncated = merged.length > intakeTextLimit || readable.some(result => result.truncated);
    const warnings = [
      ...(results.length > readable.length ? ['部分页面未识别到文字，原件已保存。'] : []),
      ...(merged.length > intakeTextLimit ? ['合并正文超过保存上限，已保留前 200 万字。'] : []),
      ...readable.flatMap(result => result.warnings),
    ].slice(0, 8);
    return {
      status: truncated || warnings.length > 0 || results.some(result => result.status !== 'ok') ? 'partial' : 'ok',
      method: first.method, text, error: null, warnings, pages: pages.length, truncated, characterCount: text.length,
    };
  }

  const baseCorrect = (input: intakeOps.IntakeCorrectInput) => {
    const { materialId, requestId, data } = intakeOps.prepareIntakeCorrection(input, intakeIdFor);
    return runCommand(materialId, correctIntakeCommand, commandId(stableId('intake-correction', requestId)), data, intakeOps.translateIntakeCorrectionError);
  };

  const baseQuestionCards = async (materialId: string) => {
    const f = await readFacts(materialId);
    return {
      materialId: f.id,
      materialRev: f.material.ref.rev,
      intakeRev: f.document.ref.rev,
      title: projectFacts(f).title,
      questionCards: projectIntakeQuestionCards(f.document.value),
    };
  };

  return {
    lifecycle,
    metadata: metadataFor,
    cloudOriginal: (materialId: string, sha256: string) => objects.read(materialId, { sha256 }),
    original: async (materialId: string) => {
      const id = factId(materialId);
      const original = await host.snapshot(async tx => {
        const fact = await host.readOrNull(tx, intakePurpose, id, { mode: 'following' });
        return fact ? intakeOps.extractPaperReturnOriginal(fact, id) : null;
      });
      const metadata = original ? { original } : await metadataFor(id);
      return { metadata, stored: metadata.original, bytes: await objects.read(id, metadata.original) };
    },
    originalPage: async (materialId: string, page: number) => {
      const facts = await factsFor(materialId);
      const entry = intakeDocumentPages(intakeDocument(facts.document.value)).find(item => item.page === page);
      if (!entry) throw new RequestError(404, '找不到该页原件。');
      return { original: entry, bytes: await objects.readPage(facts.id, page, entry) };
    },
    capture: async (input: IntakeUpload & { readonly blindDrop?: true }) => {
      const { requestId, materialId, deletionWatermark, detected, title, learnerNote, original, purposePreset, expiresAt } = intakeOps.prepareIntakeCapture(input, prepareDeps);
      if (purposePreset === 'ephemeral_24h') {
        return useEphemeral(materialId, deletionWatermark, expiresAt, input.signal, [{ ...input, original, detected }]);
      }
      const intakeId = intakeIdFor(materialId);
      const requestedExtraction = purposePreset === 'learning' ? input.extraction : 'local';
      const { requested, cloud, asyncVision } = intakeOps.resolveCaptureExtraction(requestedExtraction, detected.mediaType, mineruSupports, { asyncPhotoDefault: true });
      if (cloud && !mineruToken()) throw new RequestError(503, 'MinerU 云识别尚未配置。');
      return commitCapture(
        materialId,
        requestId,
        deletionWatermark,
        prior => (prior.purposePreset ?? 'save_only') === purposePreset && intakeOps.matchesCaptureReplay(prior, original, title, detected.mediaType, requested, learnerNote),
        commit => objects.withOriginal(materialId, input.bytes, original, async (staged, install) => {
          const extraction: IntakeExtraction = purposePreset === 'save_only' && detected.kind !== 'text'
            ? retainedWithoutExtraction
            : cloud
              ? pendingMineruExtraction()
              : asyncVision
                ? pendingVisionExtraction('queued')
                : await extractLocalDocument(detected.kind as LocalDocumentKind, staged, input.bytes, intakeTextLimit);
          await commit(
            install,
            {
              materialId, intakeId, title, original, purposePreset, extraction, savedAt: new Date().toISOString(),
              ...(learnerNote === undefined ? {} : { learnerNote }),
              ...(input.blindDrop ? { blindDrop: true } : {}),
              ...(cloud ? { requestedExtraction: 'mineru' } : asyncVision ? { requestedExtraction: 'vision_llm' } : {}),
            },
            cloud ? (tx, tick) => enqueueCloudIntake(tx, tick, intakeId) : asyncVision ? (tx, tick) => enqueueVisionIntake(tx, tick, intakeId) : undefined,
          );
        }),
      );
    },
    capturePages: async (input: Omit<intakeOps.IntakeMultiPageCaptureInput<Buffer>, 'pages'> & { readonly pages: readonly { filename?: unknown; declaredType?: unknown; bytes: Buffer }[] }) => {
      const { requestId, materialId, deletionWatermark, title, learnerNote, original, originals, pages, purposePreset, expiresAt } = intakeOps.prepareIntakeMultiPageCapture(input, prepareDeps);
      if (purposePreset === 'ephemeral_24h') {
        return useEphemeral(materialId, deletionWatermark, expiresAt, input.signal, pages);
      }
      const intakeId = intakeIdFor(materialId);
      const learning = purposePreset === 'learning';
      if (learning && input.extraction === 'mineru') throw new RequestError(400, '多页合并拍卷请使用本地或视觉模型识别。');
      const { requested, asyncVision } = intakeOps.resolveCaptureExtraction(
        learning ? (input.extraction ?? 'vision_llm') : 'local',
        original.mediaType,
        mineruSupports,
        { asyncPhotoDefault: true },
      );
      return commitCapture(
        materialId,
        requestId,
        deletionWatermark,
        prior => (prior.purposePreset ?? 'save_only') === purposePreset && intakeOps.matchesMultiPageCaptureReplay(prior, originals, title, requested, learnerNote),
        commit => objects.withOriginals(
          materialId,
          pages.map(item => ({ bytes: item.bytes, original: item.original })),
          async (staged, install) => {
            const extraction = asyncVision
              ? pendingVisionExtraction('queued', { pageCount: originals.length })
              : learning || purposePreset === 'turn_only' ? await extractLocalPages(pages, staged) : retainedWithoutExtraction;
            await commit(
              install,
              {
                materialId, intakeId, title, original, originals, purposePreset, extraction, savedAt: new Date().toISOString(),
                ...(learnerNote === undefined ? {} : { learnerNote }),
                ...(asyncVision ? { requestedExtraction: 'vision_llm' } : {}),
              },
              asyncVision ? (tx, tick) => enqueueVisionIntake(tx, tick, intakeId) : undefined,
            );
          },
        ),
      );
    },
    appendPages: async (input: intakeOps.IntakeAppendPagesInput<Buffer>) => {
      const { materialId, requestId, data, pages } = intakeOps.prepareIntakeAppendPages(input, intakeIdFor, prepareDeps);
      let installed = false;
      try {
        const current = await factsFor(materialId);
        const appendId = commandId(stableId('intake-append-pages', requestId));
        const startPage = intakeDocumentPages(intakeDocument(current.document.value)).length + 1;
        if (current.document.ref.rev !== data.expectedRev) {
          await exec({ purpose: intakePurpose, type: appendIntakePagesCommand, id: appendId, input: data });
          return { ...(await metadataFor(materialId)), created: false };
        }
        await objects.appendOriginals(
          materialId,
          startPage,
          pages.map(p => ({ bytes: p.bytes, original: p.original })),
          (_staged, install) =>
            saveWith(async (tx, tick) => {
              await install();
              installed = true;
              await enqueueVisionIntake(tx, tick, data.intakeId);
            })({
              purpose: intakePurpose,
              type: appendIntakePagesCommand,
              id: appendId,
              input: data,
            }),
          {
            whenUncommitted: async undo => {
              const now = await factsFor(materialId).catch(() => null);
              const existingPages = now ? intakeDocumentPages(intakeDocument(now.document.value)) : [];
              if (!existingPages.some(p => p.page >= startPage)) await undo();
            },
          },
        );
      } catch (error) {
        throw intakeOps.translateIntakeAppendPagesError(error, isFactUnavailable(error));
      }
      return { ...(await metadataFor(materialId)), created: installed };
    },
    confirmDrafts: async (materialId: string, input: unknown, workbookOverride = workbook) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new RequestError(400, '拍卷确认请求格式无效。');
      }
      const value = input as Record<string, unknown>;
      if (value.mode === 'workbook') {
        const target = workbookOverride ?? workbook;
        if (!target) throw new RequestError(500, '练习模块未启用。');
        const facts = await readFacts(materialId);
        if (value.expectedIntakeRev !== undefined && value.expectedIntakeRev !== facts.document.ref.rev) {
          throw new RequestError(409, '题卡已更新，请重新核对再生成练习。');
        }
        const draft = parseRequest(
          () => buildWorkbookDraftFromIntakeSelection(facts.document.value, value as IntakeWorkbookSelection,
            { rev: facts.material.ref.rev, accessEpoch: facts.material.accessEpoch },
            { id: facts.intakeId, rev: facts.document.ref.rev, epoch: facts.document.accessEpoch }),
          '微卷选题格式无效。',
        );
        const saved = await target.save({
          requestId: value.requestId, title: draft.title, materialId: draft.materialId,
          questions: draft.questions, expectedIntakeRev: facts.document.ref.rev,
        });
        return { kind: 'workbook' as const, paperId: saved.id, href: '/papers/' + saved.id, title: draft.title, questionCount: draft.questions.length };
      }
      if (value.mode !== 'bank') throw new RequestError(400, '拍卷确认方式无效。');
      const requestId = clientRequest(value.requestId);
      const data = parseRequest(() => parseBankConfirmRequest(materialId, value), '拍卷题目确认无效。');
      const receipt = await exec({
        purpose: intakePurpose,
        type: confirmIntakeQuestionsCommand,
        id: commandId(stableId('intake-question-confirmation', requestId)),
        input: data,
      }).catch(error => {
        const mapped = classifyConfirmIntakeError(error, isFactUnavailable(error));
        throw mapped ? new RequestError(mapped.status, mapped.message) : error;
      });
      const summary = await host.snapshot(tx => summarizeIntakeQuestionConfirmation(host.read(tx, intakePurpose), data, receipt.wrote));
      return { kind: 'bank' as const, ...summary };
    },
    paperReturn: <R>(
      input: Omit<intakeOps.IntakeCaptureInput, 'bytes'> & { readonly bytes: Buffer } & Parameters<typeof paperReturnSelection>[0],
      papers: IntakePaperIngestor<R>,
    ) => {
      const { requestId, materialId, deletionWatermark, detected, title, original } = intakeOps.prepareIntakeCapture(input, prepareDeps);
      return objects.withOriginal(materialId, input.bytes, original, (_, install) => {
        const upload = {
          command: intakeCaptureId(requestId),
          deletionWatermark,
          title,
          original,
          install,
          bytes: input.bytes,
          signal: input.signal,
        };
        return papers.upload(intakeOps.resolvePaperReturnSelection(input, materialId, detected.kind), upload);
      });
    },
    correct: (input: intakeOps.IntakeCorrectInput) =>
      gradeIntakeView(baseCorrect(input), view => grades(intakeIdFor(factId(view.id)), view.revision)),
    retryVision: (input: intakeOps.IntakeRetryVisionInput) => {
      const { materialId, requestId, data } = intakeOps.prepareIntakeVisionRetry(input, intakeIdFor);
      return runCommand(
        materialId,
        retryVisionIntakeCommand,
        commandId(stableId('intake-vision-retry', requestId)),
        data,
        intakeOps.translateIntakeVisionRetryError,
        saveWith((tx, tick) => enqueueVisionIntake(tx, tick, data.intakeId)),
      );
    },
    enableLearning: async (materialId: string, input: unknown) => {
      const id = factId(materialId);
      let data;
      try {
        data = intakeLearningInput({ ...(input as object), materialId: id, intakeId: intakeIdFor(id) });
      } catch {
        throw new RequestError(400, '原件版本无效。');
      }
      try {
        await host.lockedTx(async tx => {
          const command = (phase: 'authorize' | 'activate', expectedRev: number) => ({
            purpose: intakePurpose, type: enableIntakeLearningCommand,
            id: commandId(stableId(enableIntakeLearningCommand, id, String(data.expectedRev), phase)),
            input: { ...data, phase, expectedRev },
          });
          const writes = { crossModuleWrites: intakeWriteTargets };
          await host.boundHandler(runtime.modules, hooks, tx, writes)(command('authorize', data.expectedRev));
          // The kernel permits a single write per fact per command. Both revisions commit together.
          await host.boundHandler(runtime.modules, {
            async onFactsChanged(inner, tick, changes) {
              const doc = intakeDocument((await host.read(inner, intakePurpose).fact(data.intakeId, { mode: 'following' })).value);
              if (doc.extraction.status === 'pending' && doc.requestedExtraction === 'vision_llm')
                await enqueueVisionIntake(inner, tick, data.intakeId);
              await hooks.onFactsChanged(inner, tick, changes);
            },
          }, tx, writes)(command('activate', data.expectedRev + 1));
        });
      } catch (error) {
        throw intakeOps.translateIntakeResearchError(error, isFactUnavailable(error));
      }
      return metadataFor(id);
    },
    setResearch: (materialId: string, input: unknown) => {
      const { id, data } = intakeOps.prepareIntakeResearchPermission(materialId, input, intakeIdFor);
      return runCommand(
        id,
        setIntakeResearchCommand,
        commandId(stableId('intake-research', id, String(data.expectedRev), String(data.enabled))),
        data,
        intakeOps.translateIntakeResearchError,
      );
    },
    questionCards: (id: string) =>
      gradeIntakeView(baseQuestionCards(id), view => grades(intakeIdFor(factId(id)), view.intakeRev)),
    completeCloud: (ref: WorkRef, input: CloudIntakeInput, extraction: IntakeExtraction) =>
      completeIntakeWorkCommand(db, runtime, hooks, ref, input, extraction, {
        slotType: cloudIntakeSlot, commandType: completeCloudIntakeCommand, stableTag: 'intake-mineru-result',
      }),
    completeVision: (ref: WorkRef, input: VisionIntakeInput, extraction: IntakeExtraction, telemetry?: readonly VisionOcrCallTelemetry[]) =>
      completeVisionIntake(db, runtime, hooks, ref, input, extraction, telemetry),
  };
}

const cardRouteRegex = new RegExp(`^/api/materials/(${ulidPattern})/(question-cards|confirm-drafts)$`);

export async function handleIntakeRequest(
  intake: ReturnType<typeof openIntake>,
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  method: string | undefined,
  papers?: IntakePaperIngestor,
  workbook?: { save(input: unknown): Promise<{ id: string }> },
): Promise<boolean> {
  const cardRoute = cardRouteRegex.exec(pathname);
  if (cardRoute?.[1]) {
    const isCards = cardRoute[2] === 'question-cards';
    if (method !== (isCards ? 'GET' : 'POST')) {
      sendHttpJson(response, 405, { error: '这个入口只接受指定操作。' });
      return true;
    }
    try {
      const result = isCards
        ? await intake.questionCards(cardRoute[1])
        : await intake.confirmDrafts(cardRoute[1], JSON.parse((await readBody(request, 1_048_576)).toString('utf8')), workbook);
      sendHttpJson(response, isCards ? 200 : 201, result);
      return true;
    } catch (error) {
      const formatted = intakeOps.formatIntakeErrorResponse(error, isCards ? '这份材料的核对卡无法读取。' : '拍卷确认未能完成。',
        { syntaxMessage: error instanceof SyntaxError ? error.message : undefined });
      sendHttpJson(response, formatted.status, formatted.body);
      return true;
    }
  }
  if (!intakeOps.parseIntakeRoute(pathname, method)) return false;
  const vision = method === 'GET' && pathname === '/api/intake/options' ? await resolveVisionIntakeConfig() : null;
  const visionHost = vision && URL.canParse(vision.baseUrl) ? new URL(vision.baseUrl).hostname : undefined;
  const connection = new AbortController();
  response.once('close', () => connection.abort());
  const outcome = await intakeOps.dispatchIntakeHttp(pathname, method, {
    signal: connection.signal,
    headers: request.headers,
    readBody: limit => readBody(request, limit),
    fromArrayBuffer: buf => Buffer.from(buf),
    decodeUtf8Bytes: bytes => bytes.toString('utf8'),
    parseWatermark: submittedWatermark,
    readLifecycleError: (error, includeCode) => error instanceof LifecycleError
      ? { status: error.status, message: error.message, ...(includeCode ? { code: error.code } : {}) } : null,
    mineruEnabled: () => Boolean(mineruToken()),
    visionOcrEnabled: () => Boolean(vision),
    ...(visionHost && vision ? { visionRecipient: `${visionHost} · ${vision.model}` } : {}),
    hasPapers: Boolean(papers),
    lifecycleState: () => intake.lifecycle.state(),
    erase: (id, input) => intake.lifecycle.erase(id, input),
    ...intake,
    captureMultipart: input => input.purposePreset === 'learning' && input.extraction === 'vision_llm' &&
      (isBlindDropMedia(typeof input.declaredType === 'string' ? input.declaredType : undefined) ||
        (typeof input.filename === 'string' && /\.(?:pdf|png|jpe?g)$/i.test(input.filename)))
      ? captureBlindDrop(intake, input)
      : intake.capture(input),
    paperReturn: input => intake.paperReturn(input, papers!),
  });
  if (!outcome) return false;
  if (connection.signal.aborted) return true;
  if (outcome.kind === 'bytes') {
    response.writeHead(outcome.status, outcome.headers).end(outcome.bytes);
    return true;
  }
  if (outcome.headers) {
    for (const [name, value] of Object.entries(outcome.headers)) {
      response.setHeader(name, value);
    }
  }
  sendHttpJson(response, outcome.status, outcome.body);
  return true;
}
