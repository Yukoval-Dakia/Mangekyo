import type { IncomingMessage, ServerResponse } from 'node:http';
import { createCredentialVault } from '@mangekyo/executor-connectors';
import { extractLocalDocument, identifyLocalDocument } from '@mangekyo/executor-document-extraction/local';
import {
  mineruSubmissionFailure, mineruSupports, pollMineru, submitMineruChecked,
  type MineruMediaType, type readMineru, type submitMineru,
} from '@mangekyo/executor-document-extraction/mineru';
import type { CrossModuleWrites } from '@mangekyo/kernel/host-api';
import {
  commandId, createSettledDerivation, factId, isFactUnavailable, isKernelErrorKind, isRecord, LifecycleError,
  parseManifest, readLearnerClock,
  type CommandHooks, type CommandId, type Db, type DbTransaction, type FactId, type Json, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import { gradeIntakeView } from '@mangekyo/module-activity/views/captured-paper-grade-view';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { runEffect, type WorkRef } from '@mangekyo/kernel/host-api';
import gradeSlot from '@mangekyo/module-activity/slots/captured-paper-grade';
import type { CapturedPaperGrades, deriveCapturedPaperGrade } from '@mangekyo/module-activity/views/captured-paper-grade';
import * as intakeOps from '@mangekyo/module-capture/views/intake-operations';
import {
  buildWorkbookDraftFromIntakeSelection, projectIntakeQuestionCards, type IntakeWorkbookSelection,
} from '@mangekyo/module-capture/views/intake-question-cards';
import {
  appendIntakePagesCommand, captureIntakeCommand, completeCloudIntakeCommand, completeMineruExtraction,
  completeVisionIntakeCommand, correctIntakeCommand, enableIntakeLearningCommand, failedMineruExtraction,
  intakeDocument, intakeDocumentPages, intakeFileLimit, intakeLearningInput, intakeMultiPageBodyLimit,
  intakePurpose, intakeTextLimit, pendingMineruExtraction, pendingVisionExtraction, retainedWithoutExtraction,
  retryVisionIntakeCommand, setIntakeResearchCommand, type IntakeExtraction, type IntakeOriginal,
} from '@mangekyo/module-capture/views/intake-document';
import type { IntakeMetadata } from '@mangekyo/module-capture/views/intake-view';
import type { paperReturnSelection } from '@mangekyo/module-capture/views/paper';
import { clientRequest, RequestError, submittedWatermark } from '@mangekyo/module-capture/views/request';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import {
  assetType as questionAssetType, classifyConfirmIntakeError, confirmIntakeQuestionsCommand,
  parseBankConfirmRequest, summarizeIntakeQuestionConfirmation,
} from '@mangekyo/module-content/views/intake-question-bank';
import { questionMetaDraftType, questionStateType } from '@mangekyo/module-content/views/question-state';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { createStudioCommandHooks } from './command-hooks.ts';
import type { IntakePaperIngestor } from './context.ts';
import { readHttpBody, sendHttpJson } from './http-kit.ts';
import { loadedDeriver, parseRequest, stableId, studioHost, studioLearner, studioModule, ulidPattern } from './identity.ts';
import {
  completeIntakeWorkCommand, digest, enqueueIntakeWork, intakeCaptureId, intakeIdFor, openIntakeLifecycle,
  openIntakeObjects, readPendingIntakeWork, runPendingIntakeWork, sameIntakeWorkSnapshot, StoppedIntakeWork,
} from './intake-lifecycle.ts';
import {
  completeVisionIntake, enqueueVisionIntake, resolveVisionIntakeConfig,
  type VisionIntakeInput, type VisionOcrCallTelemetry,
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
const identifyIntake: intakeOps.IdentifyIntakeDocument = (bytes, ext, declaredType) =>
  identifyLocalDocument(bytes as Buffer, ext, declaredType);
const hashIntake: intakeOps.HashIntakeBytes = bytes => digest(bytes as Buffer);

export function captureBlindDrop(intake: Pick<ReturnType<typeof openIntake>, 'capture'>, upload: IntakeUpload) {
  if (upload.expiresAt !== undefined || (upload.purposePreset !== undefined && upload.purposePreset !== 'learning'))
    throw new RequestError(400, '盲投会保存原卷并切题，请选择学习使用。');
  if (!intakeOps.isBlindDropMedia(identifyLocalDocument(upload.bytes, '', undefined)?.mediaType))
    throw new RequestError(415, '盲投支持 PDF、PNG 或 JPEG 原件。');
  return intake.capture({
    ...upload, requestId: `blind-drop-${digest(Buffer.from(clientRequest(upload.requestId)))}`,
    extraction: 'vision_llm', purposePreset: 'learning', blindDrop: true,
  });
}

async function extractLocalPages(
  pages: readonly { bytes: Buffer; detected: intakeOps.DetectedDocument }[],
  staged: readonly string[],
): Promise<IntakeExtraction> {
  const results: IntakeExtraction[] = [];
  for (const [i, { bytes, detected }] of pages.entries())
    results.push(await extractLocalDocument(detected.kind as LocalDocumentKind, staged[i]!, bytes, intakeTextLimit));
  return intakeOps.mergeLocalPageExtractions(results, pages.length);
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
  const grades = async (documentId: FactId, rev: number) => {
    const deriver = loadedDeriver<{ documentId: FactId }, Parameters<typeof deriveCapturedPaperGrade>[0], CapturedPaperGrades>(
      await studioModule('activity'), 'activity/captured-paper-grade@1', gradeSlot.type,
    );
    const readGrades = createSettledDerivation(db, { learner: studioLearner, purpose: intakePurpose }, deriver);
    return readGrades(
      documentId,
      { documentId },
      v => v.intake.rev === rev && (v.items.length > 0 || v.references.length > 0 || Boolean(v.process?.length)),
    );
  };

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
        intakeOps.prepareIntakeCapture(input, identifyIntake, hashIntake);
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
        intakeOps.prepareIntakeMultiPageCapture(input, identifyIntake, hashIntake);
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
      const { materialId, requestId, data, pages } = intakeOps.prepareIntakeAppendPages(input, identifyIntake, hashIntake, intakeIdFor);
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
      const { requestId, materialId, deletionWatermark, detected, title, original } = intakeOps.prepareIntakeCapture(input, identifyIntake, hashIntake);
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
    correct: (input: intakeOps.IntakeCorrectInput, companionBasis?: unknown) => {
      const { materialId, requestId, data } = intakeOps.prepareIntakeCorrection(input, intakeIdFor);
      return gradeIntakeView(
        runCommand(
          materialId,
          correctIntakeCommand,
          commandId(stableId('intake-correction', requestId)),
          data,
          intakeOps.translateIntakeCorrectionError,
          companionBasis === undefined ? exec : request => host.lockedTx(async tx => {
            const read = host.read(tx, 'teaching');
            const material = await read.fact(data.materialId, { mode: 'following', requirePurpose: 'storage' });
            const document = await read.fact(data.intakeId, { mode: 'following', requirePurpose: 'storage' });
            if (!companionBasis || typeof companionBasis !== 'object' || !('draftId' in data) ||
                !('materialEpoch' in companionBasis) || material.accessEpoch !== companionBasis.materialEpoch ||
                !('intakeEpoch' in companionBasis) || document.accessEpoch !== companionBasis.intakeEpoch)
              throw new RequestError(409, '原卷授权已变化，请重新核对。');
            return host.boundHandler(runtime.modules, hooks, tx, runtime)(request);
          }),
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
  const route = intakeOps.parseIntakeRoute(pathname, method);
  if (!route) return false;
  const connection = new AbortController();
  response.once('close', () => connection.abort());
  const send = (status: number, body: unknown, headers?: Record<string, string>) => {
    if (connection.signal.aborted) return true;
    for (const [name, value] of Object.entries(headers ?? {})) response.setHeader(name, value);
    sendHttpJson(response, status, body);
    return true;
  };
  const fail = (
    error: unknown, fallback: string, options?: { includeCode?: boolean; syntaxMessage?: string; notFoundAs404?: boolean },
  ) => {
    const { status, body } = intakeOps.formatIntakeErrorResponse(error, fallback, options);
    return send(status, body);
  };
  const runJson = async (
    fallback: string,
    action: () => Promise<unknown>,
    status = 200,
    options?: { includeCode?: boolean; syntaxMessage?: string; notFoundAs404?: boolean },
  ) => {
    try { return send(status, await action()); } catch (error) { return fail(error, fallback, options); }
  };
  const rawContentType = typeof request.headers['content-type'] === 'string' ? request.headers['content-type'] : '';
  const mediaType = rawContentType.split(';')[0]?.toLowerCase() ?? '';
  const readMultipart = async (limit: number, invalidMessage: string) => {
    const bytes = await readBody(request, limit);
    try { return await new Response(new Uint8Array(bytes), { headers: { 'Content-Type': rawContentType } }).formData(); }
    catch { throw new RequestError(400, invalidMessage); }
  };
  const readPages = (files: readonly File[]) => Promise.all(files.map(async file => ({
    filename: file.name, declaredType: file.type, bytes: Buffer.from(await file.arrayBuffer()),
  })));
  const readJson = async (limit: number, requireObject?: string): Promise<Record<string, unknown>> => {
    const value: unknown = JSON.parse((await readBody(request, limit)).toString('utf8'));
    if (requireObject && !isRecord(value)) throw new RequestError(400, requireObject);
    return value as Record<string, unknown>;
  };
  switch (route.kind) {
    case 'method-not-allowed': return send(405, { error: route.error });
    case 'lifecycle': {
      const state = await intake.lifecycle.state();
      return send(200, state, { 'X-Deletion-Watermark': state.watermark });
    }
    case 'options': {
      const vision = await resolveVisionIntakeConfig();
      const visionRecipient = vision && URL.canParse(vision.baseUrl) ? `${new URL(vision.baseUrl).hostname} · ${vision.model}` : undefined;
      return send(200, { mineru: Boolean(mineruToken()), visionOcr: Boolean(vision), ...(visionRecipient ? { visionRecipient } : {}) });
    }
    case 'intake': {
      try {
        const { signal } = connection;
        let result: unknown;
        let watermark: string;
        if (mediaType === 'multipart/form-data') {
          const form = await readMultipart(intakeMultiPageBodyLimit + 512 * 1024, '文件表单无法读取。');
          const parsed = intakeOps.parseMultipartIntakeForm(form, Boolean(papers), submittedWatermark, { allowMultiple: true });
          watermark = parsed.watermark;
          if (parsed.kind === 'capture-pages') {
            result = await intake.capturePages({ ...parsed.fields, signal, pages: await readPages(parsed.files) });
          } else {
            const upload: IntakeUpload = { ...parsed.fields, bytes: Buffer.from(await parsed.file.arrayBuffer()) };
            if (parsed.kind === 'paper-return') result = await intake.paperReturn({ ...upload, ...parsed.paperFields }, papers!);
            else result = intakeOps.isBlindDropUpload(upload)
              ? await captureBlindDrop(intake, { ...upload, signal })
              : await intake.capture({ ...upload, signal });
          }
        } else {
          const reqId = intakeOps.requireHeaderRequestId(request.headers);
          const parsed = intakeOps.buildHeaderIntakeInput(request.headers, reqId, mediaType, submittedWatermark);
          watermark = parsed.watermark;
          result = await intake.capture({ ...parsed.fields, signal, bytes: await readBody(request, intakeFileLimit) });
        }
        return send(intakeOps.isPendingVisionIntakeResult(result) ? 202 : 201, result, {
          'X-Deletion-Watermark': watermark, 'Cache-Control': 'private, no-store',
        });
      } catch (error) { return fail(error, '交入未能完成。', { includeCode: true }); }
    }
    case 'material-read': return runJson('这份材料的交入记录无法读取。', () => intake.metadata(route.id));
    case 'erasure':
      return rawContentType.split(';')[0] !== 'application/json'
        ? send(415, { error: '需要 JSON 请求。' })
        : runJson('删除未能完成。', async () => intake.lifecycle.erase(route.id, await readJson(4096, '删除请求格式无效。')), 200, { notFoundAs404: true });
    case 'original':
    case 'original-page': {
      const isPage = route.kind === 'original-page';
      try {
        const { original, bytes } = isPage
          ? await intake.originalPage(route.id, route.page)
          : await intake.original(route.id).then(res => ({ original: res.metadata.original, bytes: res.bytes }));
        if (!connection.signal.aborted) response.writeHead(200, intakeOps.originalDownloadHeaders(original, bytes.length)).end(bytes);
        return true;
      } catch (error) { return fail(error, isPage ? '分页原件未能读取。' : '原件未能读取。'); }
    }
    case 'append-pages':
      if (mediaType !== 'multipart/form-data') return send(415, { error: '续拍加页需要 multipart/form-data 表单。' });
      return runJson('续拍加页未能完成。', async () => {
        const p = intakeOps.parseMultipartAppendPagesForm(await readMultipart(intakeMultiPageBodyLimit + 512 * 1024, '续拍表单无法读取。'));
        return intake.appendPages({
          materialId: route.id, requestId: p.requestId, expectedRev: p.expectedRev, pages: await readPages(p.files),
          ...(p.expectedMaterialRev === undefined ? {} : { expectedMaterialRev: p.expectedMaterialRev }),
        });
      }, 202);
    case 'correction': return runJson('更正未能保存。', async () => {
      const { requestId, expectedRev, draftId, partId, text, companionBasis } = await readJson(intakeTextLimit * 4 + 4096);
      return intake.correct({ materialId: route.id, requestId, expectedRev, draftId, partId, text }, companionBasis);
    }, 200, { syntaxMessage: '更正请求格式无效。' });
    case 'enable-learning':
      return runJson('原件用途未能更新。', async () => intake.enableLearning(route.id, await readJson(4096)), 200, { syntaxMessage: '用途请求格式无效。' });
    case 'retry-vision':
      return runJson('视觉重识别未能排队。', async () => {
        const { requestId, expectedRev, expectedMaterialRev, pages } = await readJson(4096, '视觉重识别请求格式无效。');
        return intake.retryVision({
          materialId: route.id, requestId, expectedRev,
          ...(expectedMaterialRev === undefined ? {} : { expectedMaterialRev }),
          ...(pages === undefined ? {} : { pages }),
        });
      }, 202, { syntaxMessage: '视觉重识别请求格式无效。' });
    case 'research-permission':
      return runJson('原件用途未能更新。', async () => intake.setResearch(route.id, await readJson(4096)), 200, { syntaxMessage: '用途请求格式无效。' });
  }
}

export const cloudIntakeSlot = 'activity.intakeCloudExtraction';
export const cloudIntakeRoute = { deriver: 'activity.mineruExtraction' };
export type MineruClient = { submit: typeof submitMineru; read: typeof readMineru };

export const mineruToken = () =>
  // connector:mineru 只有 apiKey 有写入方；env 作为同一字段的回退，不再读取无人写入的 token 字段。
  createCredentialVault().resolveSecretSync('connector:mineru', 'apiKey', ['MANGEKYO_MINERU_TOKEN']);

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
