import type { IncomingMessage, ServerResponse } from 'node:http';
import { createCredentialVault } from '@mangekyo/executor-connectors';
import { extractLocalDocument, identifyLocalDocument } from '@mangekyo/executor-document-extraction/local';
import {
  mineruSubmissionFailure,
  mineruSupports,
  pollMineru,
  submitMineruChecked,
  type MineruMediaType,
  type readMineru,
  type submitMineru,
} from '@mangekyo/executor-document-extraction/mineru';
import type { CrossModuleWrites } from '../../../kernel/src/commands/contracts.ts';
import {
  commandId,
  createSettledDerivation,
  factId,
  isFactUnavailable,
  isKernelErrorKind,
  LifecycleError,
  parseManifest,
  readLearnerClock,
  type CommandHooks,
  type CommandId,
  type Db,
  type DbTransaction,
  type FactId,
  type Json,
  type ReadTransaction,
  type Tick,
} from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { runEffect, type WorkRef } from '../../../kernel/src/work/index.ts';
import { gradeIntakeView } from '../../../modules/activity/captured-paper-grade-view.ts';
import capturedPaperGrade from '../../../modules/activity/derivers/captured-paper-grade.ts';
import * as intakeOps from '../../../modules/capture/intake-operations.ts';
import {
  buildWorkbookDraftFromIntakeSelection,
  projectIntakeQuestionCards,
  type IntakeWorkbookSelection,
} from '../../../modules/capture/views/intake-question-cards.ts';
import {
  appendIntakePagesCommand,
  captureIntakeCommand,
  completeCloudIntakeCommand,
  completeMineruExtraction,
  completeVisionIntakeCommand,
  correctIntakeCommand,
  enableIntakeLearningCommand,
  failedMineruExtraction,
  intakeDocument,
  intakeDocumentPages,
  intakeLearningInput,
  intakePurpose,
  intakeTextLimit,
  pendingMineruExtraction,
  pendingVisionExtraction,
  retainedWithoutExtraction,
  retryVisionIntakeCommand,
  setIntakeResearchCommand,
  type IntakeExtraction,
  type IntakeOriginal,
} from '../../../modules/capture/views/intake-document.ts';
import type { IntakeMetadata } from '../../../modules/capture/intake-view.ts';
import type { paperReturnSelection } from '../../../modules/capture/paper.ts';
import { clientRequest, RequestError, submittedWatermark } from '../../../modules/capture/views/request.ts';
import { captureSourceType } from '../../../modules/capture/source.ts';
import {
  assetType as questionAssetType,
  classifyConfirmIntakeError,
  confirmIntakeQuestionsCommand,
  parseBankConfirmRequest,
  summarizeIntakeQuestionConfirmation,
} from '../../../modules/content/views/intake-question-bank.ts';
import { questionMetaDraftType, questionStateType } from '../../../modules/content/views/question-state.ts';
import { materialType } from '../../../modules/content/text-material.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import type { IntakePaperIngestor } from './context.ts';
import { readHttpBody, sendHttpJson } from './http-kit.ts';
import { parseRequest, stableId, studioHost, studioLearner, ulidPattern } from './identity.ts';
import {
  completeIntakeWorkCommand,
  digest,
  enqueueIntakeWork,
  intakeCaptureId,
  intakeIdFor,
  openIntakeLifecycle,
  openIntakeObjects,
  readPendingIntakeWork,
  runPendingIntakeWork,
  sameIntakeWorkSnapshot,
  StoppedIntakeWork,
} from './intake-lifecycle.ts';
import {
  completeVisionIntake,
  enqueueVisionIntake,
  resolveVisionIntakeConfig,
  type VisionIntakeInput,
  type VisionOcrCallTelemetry,
} from './intake-vision.ts';

export { intakeSwiftTimeoutMs } from '@mangekyo/executor-document-extraction/local';
export type { IntakeMetadata };

type LocalDocumentKind = Parameters<typeof extractLocalDocument>[0];
export type IntakeUpload = Omit<intakeOps.IntakeCaptureInput, 'bytes'> & { readonly bytes: Buffer };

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
const isBlindDropMedia = (mediaType: string | undefined) =>
  mediaType === 'application/pdf' || mediaType === 'image/png' || mediaType === 'image/jpeg';
const prepareDeps: Parameters<typeof intakeOps.prepareIntakeCapture>[1] = {
  isBuffer: Buffer.isBuffer,
  parseWatermark: submittedWatermark,
  materialIdFor: requestId => factId(stableId('intake-material', requestId)),
  identify: (bytes, ext, declaredType) => identifyLocalDocument(bytes as Buffer, ext, declaredType),
  sha256: bytes => digest(bytes as Buffer),
};

export function captureBlindDrop(intake: Pick<ReturnType<typeof openIntake>, 'capture'>, upload: IntakeUpload) {
  if (upload.expiresAt !== undefined || (upload.purposePreset !== undefined && upload.purposePreset !== 'learning'))
    throw new RequestError(400, '盲投会保存原卷并切题，请选择学习使用。');
  if (!isBlindDropMedia(identifyLocalDocument(upload.bytes, '', undefined)?.mediaType))
    throw new RequestError(415, '盲投支持 PDF、PNG 或 JPEG 原件。');
  return intake.capture({
    ...upload,
    requestId: `blind-drop-${digest(Buffer.from(clientRequest(upload.requestId)))}`,
    extraction: 'vision_llm',
    purposePreset: 'learning',
    blindDrop: true,
  });
}

async function extractLocalPages(
  pages: readonly { bytes: Buffer; detected: intakeOps.DetectedDocument }[],
  staged: readonly string[],
): Promise<IntakeExtraction> {
  const results: IntakeExtraction[] = [];
  for (const [i, { bytes, detected }] of pages.entries())
    results.push(await extractLocalDocument(detected.kind as LocalDocumentKind, staged[i]!, bytes, intakeTextLimit));
  const readable = results.filter(r => r.text.trim());
  const first = readable[0];
  if (!first) {
    const failure = results.find(r => r.error);
    return {
      ...retainedWithoutExtraction,
      method: failure?.method ?? results[0]!.method,
      pages: pages.length,
      error: failure?.error ?? '多页原件已保存，本地识别未得到可读文字。',
    };
  }
  const merged = readable.map(r => r.text.trim()).join('\n\n');
  const text = merged.slice(0, intakeTextLimit).toWellFormed();
  const truncated = merged.length > intakeTextLimit || readable.some(r => r.truncated);
  const warnings = [
    ...(results.length > readable.length ? ['部分页面未识别到文字，原件已保存。'] : []),
    ...(merged.length > intakeTextLimit ? ['合并正文超过保存上限，已保留前 200 万字。'] : []),
    ...readable.flatMap(r => r.warnings),
  ].slice(0, 8);
  return {
    status: truncated || warnings.length > 0 || results.some(r => r.status !== 'ok') ? 'partial' : 'ok',
    method: first.method,
    text,
    error: null,
    warnings,
    pages: pages.length,
    truncated,
    characterCount: text.length,
  };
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
  const exec = host.boundHandler(runtime.modules, hooks, undefined, runtime);
  const objects = openIntakeObjects(db);
  const lifecycle = openIntakeLifecycle(db, objects.erase);
  const saveWith = (before: (tx: DbTransaction, tick: Tick) => Promise<void>, bound?: DbTransaction) =>
    host.boundHandler(
      runtime.modules,
      {
        async onFactsChanged(tx, tick, changes) {
          await before(tx, tick);
          await hooks.onFactsChanged(tx, tick, changes);
        },
      },
      bound,
      runtime,
    );
  const readGrades = createSettledDerivation(db, { learner: studioLearner, purpose: intakePurpose }, capturedPaperGrade);
  const grades = (documentId: ReturnType<typeof intakeIdFor>, rev: number) =>
    readGrades(
      documentId,
      { documentId },
      v => v.intake.rev === rev && (v.items.length > 0 || v.references.length > 0 || Boolean(v.process?.length)),
    );

  const factsFor = (materialId: string, watermark?: string) => {
    const id = factId(materialId);
    const intakeId = intakeIdFor(id);
    return host.snapshot(async tx => {
      if (watermark !== undefined) await lifecycle.checkCapture(tx, id, watermark);
      const read = host.read(tx, intakePurpose);
      const material = await read.fact(id, { mode: 'following' });
      if (watermark !== undefined && material.type === captureSourceType) throw new RequestError(409, '同一个请求标识已用于纸卷拍回。');
      return { id, material, document: await read.fact(intakeId, { mode: 'following' }), intakeId };
    });
  };
  const readFacts = (materialId: string, watermark?: string) =>
    factsFor(materialId, watermark).catch(e => {
      throw intakeOps.translateIntakeReadError(e, e instanceof LifecycleError, isFactUnavailable(e));
    });
  const metadataFor = async (
    materialId: string,
    watermark?: string,
  ): Promise<IntakeMetadata & { teaching: boolean; questionCards: ReturnType<typeof projectIntakeQuestionCards> }> => {
    const f = await readFacts(materialId, watermark);
    return {
      ...intakeOps.projectIntakeFacts(f.id, f.material.value, f.document.value, f.document.ref.rev, f.document.purpose),
      teaching: [f.material, f.document].every(row => row.purpose.includes('teaching') || row.purpose.includes('all')),
      questionCards: projectIntakeQuestionCards(f.document.value),
    };
  };
  const metadataOrNull = (materialId: string, watermark: string) =>
    metadataFor(materialId, watermark).catch(e => (e instanceof RequestError && e.status === 404 ? null : Promise.reject(e)));
  const runCommand = async (
    materialId: string,
    type: string,
    id: CommandId,
    input: Json,
    translate: (e: unknown, unavailable: boolean) => unknown,
    runner = exec,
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
    stage: (
      commit: (
        install: () => Promise<void>,
        commandInput: Json,
        enqueue?: (tx: DbTransaction, tick: Tick) => Promise<void>,
      ) => Promise<void>,
    ) => Promise<void>,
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
      if (raced || isKernelErrorKind(error, 'duplicate_command')) throw new RequestError(409, '同一个请求标识已经用于不同内容。');
      throw error;
    }
    return { ...(await metadataFor(materialId)), created: installed };
  }

  async function useEphemeral(
    materialId: FactId,
    watermark: string,
    expiresAt: string,
    signal: AbortSignal | undefined,
    entries: readonly { bytes: Buffer; original: IntakeOriginal; detected: intakeOps.DetectedDocument }[],
  ) {
    signal?.throwIfAborted();
    const expiry = Date.parse(expiresAt);
    const check = () => host.snapshot(tx => lifecycle.checkCapture(tx, materialId, watermark));
    await check();
    return objects.withEphemeralOriginals(
      materialId,
      entries,
      expiry,
      async read => {
        const pages: string[] = [];
        for (const [index, entry] of entries.entries()) {
          signal?.throwIfAborted();
          const bytes = await read(index + 1, entry.original);
          try {
            const extracted = await extractLocalDocument(entry.detected.kind as LocalDocumentKind, '-', bytes, intakeTextLimit);
            if (extracted.text) pages.push(extracted.text);
          } finally {
            bytes.fill(0);
          }
        }
        signal?.throwIfAborted();
        if (Date.now() >= expiry) throw new RequestError(410, '临时原件已到期。');
        await check();
        return { purposePreset: 'ephemeral_24h' as const, expiresAt, shredded: true, text: pages.join('\n\n').slice(0, 2_000_000) };
      },
      signal,
    );
  }

  const enqueueFor = (cloud: boolean, asyncVision: boolean, intakeId: FactId) =>
    cloud
      ? (tx: DbTransaction, tick: Tick) => enqueueCloudIntake(tx, tick, intakeId)
      : asyncVision
        ? (tx: DbTransaction, tick: Tick) => enqueueVisionIntake(tx, tick, intakeId)
        : undefined;

  return {
    lifecycle,
    metadata: metadataFor,
    cloudOriginal: (materialId: string, sha256: string) => objects.read(materialId, { sha256 }),
    original: async (materialId: string) => {
      const id = factId(materialId);
      const paper = await host.snapshot(async tx => {
        const fact = await host.readOrNull(tx, intakePurpose, id, { mode: 'following' });
        return fact ? intakeOps.extractPaperReturnOriginal(fact, id) : null;
      });
      const metadata = paper ? { original: paper } : await metadataFor(id);
      return { metadata, stored: metadata.original, bytes: await objects.read(id, metadata.original) };
    },
    originalPage: async (materialId: string, page: number) => {
      const facts = await factsFor(materialId);
      const entry = intakeDocumentPages(intakeDocument(facts.document.value)).find(item => item.page === page);
      if (!entry) throw new RequestError(404, '找不到该页原件。');
      return { original: entry, bytes: await objects.readPage(facts.id, page, entry) };
    },
    capture: async (input: IntakeUpload & { readonly blindDrop?: true }) => {
      const { requestId, materialId, deletionWatermark, detected, title, learnerNote, original, purposePreset, expiresAt } =
        intakeOps.prepareIntakeCapture(input, prepareDeps);
      if (purposePreset === 'ephemeral_24h')
        return useEphemeral(materialId, deletionWatermark, expiresAt, input.signal, [{ ...input, original, detected }]);
      const intakeId = intakeIdFor(materialId);
      const { requested, cloud, asyncVision } = intakeOps.resolveCaptureExtraction(
        purposePreset === 'learning' ? input.extraction : 'local',
        detected.mediaType,
        mineruSupports,
        { asyncPhotoDefault: true },
      );
      if (cloud && !mineruToken()) throw new RequestError(503, 'MinerU 云识别尚未配置。');
      return commitCapture(
        materialId,
        requestId,
        deletionWatermark,
        prior =>
          (prior.purposePreset ?? 'save_only') === purposePreset &&
          intakeOps.matchesCaptureReplay(prior, original, title, detected.mediaType, requested, learnerNote),
        commit =>
          objects.withOriginal(materialId, input.bytes, original, async (staged, install) => {
            const extraction =
              purposePreset === 'save_only' && detected.kind !== 'text'
                ? retainedWithoutExtraction
                : cloud
                  ? pendingMineruExtraction()
                  : asyncVision
                    ? pendingVisionExtraction('queued')
                    : await extractLocalDocument(detected.kind as LocalDocumentKind, staged, input.bytes, intakeTextLimit);
            await commit(
              install,
              {
                materialId,
                intakeId,
                title,
                original,
                purposePreset,
                extraction,
                savedAt: new Date().toISOString(),
                ...(learnerNote === undefined ? {} : { learnerNote }),
                ...(input.blindDrop ? { blindDrop: true } : {}),
                ...(cloud ? { requestedExtraction: 'mineru' } : asyncVision ? { requestedExtraction: 'vision_llm' } : {}),
              },
              enqueueFor(cloud, asyncVision, intakeId),
            );
          }),
      );
    },
    capturePages: async (
      input: Omit<intakeOps.IntakeMultiPageCaptureInput<Buffer>, 'pages'> & {
        readonly pages: readonly { filename?: unknown; declaredType?: unknown; bytes: Buffer }[];
      },
    ) => {
      const { requestId, materialId, deletionWatermark, title, learnerNote, original, originals, pages, purposePreset, expiresAt } =
        intakeOps.prepareIntakeMultiPageCapture(input, prepareDeps);
      if (purposePreset === 'ephemeral_24h') return useEphemeral(materialId, deletionWatermark, expiresAt, input.signal, pages);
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
        prior =>
          (prior.purposePreset ?? 'save_only') === purposePreset &&
          intakeOps.matchesMultiPageCaptureReplay(prior, originals, title, requested, learnerNote),
        commit =>
          objects.withOriginals(
            materialId,
            pages.map(({ bytes, original: o }) => ({ bytes, original: o })),
            async (staged, install) => {
              const extraction = asyncVision
                ? pendingVisionExtraction('queued', { pageCount: originals.length })
                : learning || purposePreset === 'turn_only'
                  ? await extractLocalPages(pages, staged)
                  : retainedWithoutExtraction;
              await commit(
                install,
                {
                  materialId,
                  intakeId,
                  title,
                  original,
                  originals,
                  purposePreset,
                  extraction,
                  savedAt: new Date().toISOString(),
                  ...(learnerNote === undefined ? {} : { learnerNote }),
                  ...(asyncVision ? { requestedExtraction: 'vision_llm' } : {}),
                },
                enqueueFor(false, asyncVision, intakeId),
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
          pages.map(({ bytes, original }) => ({ bytes, original })),
          (_staged, install) =>
            saveWith(async (tx, tick) => {
              await install();
              installed = true;
              await enqueueVisionIntake(tx, tick, data.intakeId);
            })({ purpose: intakePurpose, type: appendIntakePagesCommand, id: appendId, input: data }),
          {
            whenUncommitted: async undo => {
              const now = await factsFor(materialId).catch(() => null);
              if (!(now ? intakeDocumentPages(intakeDocument(now.document.value)) : []).some(p => p.page >= startPage)) await undo();
            },
          },
        );
      } catch (error) {
        throw intakeOps.translateIntakeAppendPagesError(error, isFactUnavailable(error));
      }
      return { ...(await metadataFor(materialId)), created: installed };
    },
    confirmDrafts: async (materialId: string, input: unknown, workbookOverride = workbook) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RequestError(400, '拍卷确认请求格式无效。');
      const value = input as Record<string, unknown>;
      if (value.mode === 'workbook') {
        const target = workbookOverride ?? workbook;
        if (!target) throw new RequestError(500, '练习模块未启用。');
        const facts = await readFacts(materialId);
        if (value.expectedIntakeRev !== undefined && value.expectedIntakeRev !== facts.document.ref.rev)
          throw new RequestError(409, '题卡已更新，请重新核对再生成练习。');
        const draft = parseRequest(
          () =>
            buildWorkbookDraftFromIntakeSelection(
              facts.document.value,
              value as IntakeWorkbookSelection,
              { rev: facts.material.ref.rev, accessEpoch: facts.material.accessEpoch },
              { id: facts.intakeId, rev: facts.document.ref.rev, epoch: facts.document.accessEpoch },
            ),
          '微卷选题格式无效。',
        );
        const saved = await target.save({
          requestId: value.requestId,
          title: draft.title,
          materialId: draft.materialId,
          questions: draft.questions,
          expectedIntakeRev: facts.document.ref.rev,
        });
        return {
          kind: 'workbook' as const,
          paperId: saved.id,
          href: '/papers/' + saved.id,
          title: draft.title,
          questionCount: draft.questions.length,
        };
      }
      if (value.mode !== 'bank') throw new RequestError(400, '拍卷确认方式无效。');
      const data = parseRequest(() => parseBankConfirmRequest(materialId, value), '拍卷题目确认无效。');
      const receipt = await exec({
        purpose: intakePurpose,
        type: confirmIntakeQuestionsCommand,
        id: commandId(stableId('intake-question-confirmation', clientRequest(value.requestId))),
        input: data,
      }).catch(error => {
        const mapped = classifyConfirmIntakeError(error, isFactUnavailable(error));
        throw mapped ? new RequestError(mapped.status, mapped.message) : error;
      });
      return {
        kind: 'bank' as const,
        ...(await host.snapshot(tx => summarizeIntakeQuestionConfirmation(host.read(tx, intakePurpose), data, receipt.wrote))),
      };
    },
    paperReturn: <R>(input: IntakeUpload & Parameters<typeof paperReturnSelection>[0], papers: IntakePaperIngestor<R>) => {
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
    correct: (input: intakeOps.IntakeCorrectInput) => {
      const { materialId, requestId, data } = intakeOps.prepareIntakeCorrection(input, intakeIdFor);
      return gradeIntakeView(
        runCommand(
          materialId,
          correctIntakeCommand,
          commandId(stableId('intake-correction', requestId)),
          data,
          intakeOps.translateIntakeCorrectionError,
        ),
        view => grades(intakeIdFor(factId(view.id)), view.revision),
      );
    },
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
      const data = parseRequest(
        () => intakeLearningInput({ ...(input as object), materialId: id, intakeId: intakeIdFor(id) }),
        '原件版本无效。',
      );
      try {
        await host.lockedTx(async tx => {
          const cmd = (phase: 'authorize' | 'activate', expectedRev: number) => ({
            purpose: intakePurpose,
            type: enableIntakeLearningCommand,
            id: commandId(stableId(enableIntakeLearningCommand, id, String(data.expectedRev), phase)),
            input: { ...data, phase, expectedRev },
          });
          await host.boundHandler(runtime.modules, hooks, tx, runtime)(cmd('authorize', data.expectedRev));
          await saveWith(async (inner, tick) => {
            const doc = intakeDocument((await host.read(inner, intakePurpose).fact(data.intakeId, { mode: 'following' })).value);
            if (doc.extraction.status === 'pending' && doc.requestedExtraction === 'vision_llm')
              await enqueueVisionIntake(inner, tick, data.intakeId);
          }, tx)(cmd('activate', data.expectedRev + 1));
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
      gradeIntakeView(
        readFacts(id).then(f => ({
          materialId: f.id,
          materialRev: f.material.ref.rev,
          intakeRev: f.document.ref.rev,
          title: intakeOps.projectIntakeFacts(f.id, f.material.value, f.document.value, f.document.ref.rev, f.document.purpose).title,
          questionCards: projectIntakeQuestionCards(f.document.value),
        })),
        view => grades(intakeIdFor(factId(id)), view.intakeRev),
      ),
    completeCloud: (ref: WorkRef, input: CloudIntakeInput, extraction: IntakeExtraction) =>
      completeIntakeWorkCommand(db, runtime, hooks, ref, input, extraction, {
        slotType: cloudIntakeSlot,
        commandType: completeCloudIntakeCommand,
        stableTag: 'intake-mineru-result',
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
    } catch (error) {
      const { status, body } = intakeOps.formatIntakeErrorResponse(error, isCards ? '这份材料的核对卡无法读取。' : '拍卷确认未能完成。', {
        syntaxMessage: error instanceof SyntaxError ? error.message : undefined,
      });
      sendHttpJson(response, status, body);
    }
    return true;
  }
  if (!intakeOps.parseIntakeRoute(pathname, method)) return false;
  const vision = method === 'GET' && pathname === '/api/intake/options' ? await resolveVisionIntakeConfig() : null;
  const connection = new AbortController();
  response.once('close', () => connection.abort());
  const outcome = await intakeOps.dispatchIntakeHttp(pathname, method, {
    signal: connection.signal,
    headers: request.headers,
    readBody: limit => readBody(request, limit),
    fromArrayBuffer: buf => Buffer.from(buf),
    decodeUtf8Bytes: bytes => bytes.toString('utf8'),
    parseWatermark: submittedWatermark,
    readLifecycleError: (error, includeCode) =>
      error instanceof LifecycleError
        ? { status: error.status, message: error.message, ...(includeCode ? { code: error.code } : {}) }
        : null,
    mineruEnabled: () => Boolean(mineruToken()),
    visionOcrEnabled: () => Boolean(vision),
    ...(vision && URL.canParse(vision.baseUrl) ? { visionRecipient: `${new URL(vision.baseUrl).hostname} · ${vision.model}` } : {}),
    hasPapers: Boolean(papers),
    lifecycleState: () => intake.lifecycle.state(),
    erase: (id, input) => intake.lifecycle.erase(id, input),
    ...intake,
    captureMultipart: input =>
      input.purposePreset === 'learning' &&
      input.extraction === 'vision_llm' &&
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
  for (const [name, value] of Object.entries(outcome.headers ?? {})) response.setHeader(name, value);
  sendHttpJson(response, outcome.status, outcome.body);
  return true;
}

export const cloudIntakeSlot = 'activity.intakeCloudExtraction';
export const cloudIntakeRoute = { deriver: 'activity.mineruExtraction' };
export type MineruClient = { submit: typeof submitMineru; read: typeof readMineru };

export const mineruToken = () => {
  const vault = createCredentialVault();
  return (
    vault.resolveSecretSync('connector:mineru', 'apiKey', []) ??
    vault.resolveSecretSync('connector:mineru', 'token', ['MANGEKYO_MINERU_TOKEN'])
  );
};

export const enqueueCloudIntake = (tx: DbTransaction, tick: Tick, intakeId: string) =>
  enqueueIntakeWork(tx, tick, cloudIntakeSlot, cloudIntakeRoute.deriver, intakeId);

async function cloudInput(tx: ReadTransaction, ref: WorkRef) {
  const pending = await readPendingIntakeWork(tx, ref, cloudIntakeSlot, cloudIntakeRoute.deriver, 'mineru', mineruSupports);
  return (
    pending && {
      document: pending.document,
      material: pending.material,
      mediaType: pending.value.original.mediaType as MineruMediaType,
      sha256: pending.value.original.sha256,
    }
  );
}

export type CloudIntakeInput = NonNullable<Awaited<ReturnType<typeof cloudInput>>>;
const cloudIntakeStopped = (error: unknown) =>
  (error instanceof LifecycleError && error.status === 410) || error instanceof StoppedIntakeWork || isFactUnavailable(error);

export function openCloudIntakeWork(
  db: Db,
  intake: {
    cloudOriginal(materialId: string, sha256: string): Promise<Buffer>;
    completeCloud(ref: WorkRef, input: CloudIntakeInput, extraction: IntakeExtraction): Promise<void>;
  },
  client: MineruClient,
  pollIntervalMs = 2500,
) {
  return {
    execute: (ref: WorkRef, terminalFailure = false) =>
      runPendingIntakeWork(
        db,
        ref,
        async tx => {
          const original = await cloudInput(tx, ref);
          return (
            original && {
              original,
              manifest: parseManifest({
                version: 1,
                learner: tx.learner,
                purpose: intakePurpose,
                gatherTick: await readLearnerClock(tx),
                inputs: [original.document, original.material].map(({ ref: r, accessEpoch }) => ({
                  kind: 'fact',
                  id: r.id,
                  rev: r.rev,
                  accessEpoch,
                  mode: 'following',
                })),
              }),
            }
          );
        },
        cloudIntakeStopped,
        async ({ frozen: { original, manifest }, host, finish }) => {
          const token = mineruToken();
          const dataId = original.document.ref.id;
          const authorize = async (tx: ReadTransaction) => {
            if (!sameIntakeWorkSnapshot(await cloudInput(tx, ref), original, true)) throw new StoppedIntakeWork();
          };
          const publish = async (extraction: IntakeExtraction) => {
            await intake.completeCloud(ref, original, extraction);
            await finish();
          };
          if (terminalFailure || !token)
            return publish(
              failedMineruExtraction(
                terminalFailure ? 'MinerU 未能在规定时间内完成识别。原件可继续查看或手动更正。' : 'MinerU 服务尚未配置，原件已保留。',
              ),
            );
          const configChanged = () => mineruToken() !== token;
          const failConfig = () => publish(failedMineruExtraction('MinerU 服务配置已变更，原件已保留。'));
          const submission = await runEffect(
            db,
            {
              learner: ref.learner,
              ownerKind: 'session',
              ownerId: dataId,
              stepKey: ref.generation,
              label: 'intake-mineru',
              input: { mediaType: original.mediaType, sha256: original.sha256, revision: original.document.ref.rev },
            },
            () =>
              submitMineruChecked(client.submit, {
                token,
                dataId,
                mediaType: original.mediaType,
                isStopped: cloudIntakeStopped,
                readBytes: () => intake.cloudOriginal(original.material.ref.id, original.sha256).catch(() => null),
                checkCurrent: async () => {
                  await host.snapshot(authorize);
                  if (configChanged()) throw new StoppedIntakeWork();
                },
              }),
            authorize,
            { manifest, work: { ...ref, ownerSlot: { slotType: cloudIntakeSlot, slotKey: dataId, deriver: cloudIntakeRoute.deriver } } },
          ).catch((error: unknown) =>
            error instanceof LifecycleError && error.code === 'legacy_effect_basis_missing'
              ? { kind: 'unverified' as const }
              : Promise.reject(error),
          );
          await host.snapshot(authorize);
          if (configChanged()) return failConfig();
          const failure = mineruSubmissionFailure(submission);
          if (failure) return publish(failedMineruExtraction(failure));
          if (submission.kind !== 'done' || typeof submission.result !== 'string') throw new Error('Invalid OCR submission receipt');
          const result = await pollMineru(
            input => client.read(input),
            { token, dataId, batchId: submission.result, beforeDownload: () => host.snapshot(authorize) },
            async () => {
              await host.snapshot(authorize);
              return !configChanged();
            },
            pollIntervalMs,
          );
          await (result
            ? publish(
                result.state === 'done' ? completeMineruExtraction(result.text, result.pages) : failedMineruExtraction(result.message),
              )
            : failConfig());
        },
      ),
  };
}
