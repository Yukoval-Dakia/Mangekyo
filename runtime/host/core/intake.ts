import { markdownHeading } from '../../../surfaces/shared/presentation/intake-title.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createCredentialVault, isLiteralIp, isPrivateIp, isRestrictedHost, normalizeHost } from '@mangekyo/executor-connectors';
import { MAX_VOICE_BODY_BYTES } from '@mangekyo/executor-llm-transport/speech';
import { extractLocalDocument, identifyLocalDocument, readOriginalText } from '@mangekyo/executor-document-extraction/local';
import {
  mineruSubmissionFailure, mineruSupports, pollMineru, submitMineruChecked,
  type MineruMediaType, type readMineru, type submitMineru,
} from '@mangekyo/executor-document-extraction/mineru';
import type { CrossModuleWrites } from '@mangekyo/kernel/host-api';
import {
  classifyKernelError, commandId, createSettledDerivation, factId, isFactUnavailable, isKernelErrorKind, isRecord, LifecycleError,
  listLiveFactRows, listWorkRows, parseManifest, readLearnerClock, readRecordedCommand, requestWork,
  type CommandHooks, type CommandId, type Db, type DbTransaction, type FactId, type Json, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import { cardsWithCapturedGrades } from '@mangekyo/module-activity/views/captured-paper-grade-view';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { runEffect, type WorkRef } from '@mangekyo/kernel/host-api';
import gradeSlot from '@mangekyo/module-activity/slots/captured-paper-grade';
import type { CapturedPaperGradeInput, CapturedPaperGrades } from '@mangekyo/module-activity/views/captured-paper-grade';
import * as intakeOps from '@mangekyo/module-capture/views/intake-operations';
import {
  buildWorkbookDraftFromIntakeSelection, type IntakeWorkbookSelection,
} from '@mangekyo/module-capture/views/intake-question-cards';
import {
  appendIntakePagesCommand, captureIntakeCommand, completeCloudIntakeCommand, completeMineruExtraction,
  completeVisionIntakeCommand, correctIntakeCommand, enableIntakeLearningCommand, failedMineruExtraction, fallbackVisionExtraction,
  IntakeAppendPagesConflict, IntakeCorrectionConflict, intakeDocument, intakeDocumentPages, IntakeLearningConflict,
  intakeLearningInput, isSealedIntake, IntakeResearchConflict, IntakeVisionRetryConflict, interruptedVisionExtraction,
  intakePurpose, intakeTextLimit, pendingMineruExtraction, pendingVisionExtraction, retainedWithoutExtraction,
  retryVisionIntakeCommand, setIntakeResearchCommand, type IntakeExtraction, type IntakeOriginal,
} from '@mangekyo/module-capture/views/intake-document';
import type { IntakeMetadata } from '@mangekyo/module-capture/views/intake-view';
import type { paperReturnSelection } from '@mangekyo/module-capture/views/paper';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import {
  assetType as questionAssetType, confirmIntakeQuestionsCommand, IntakeQuestionConfirmConflict,
  parseConfirmIntakeQuestions, summarizeIntakeQuestionConfirmation, type ConfirmIntakeQuestionsInput,
} from '@mangekyo/module-content/views/intake-question-bank';
import { compact, ContentDomainError } from '@mangekyo/module-content/views/parse';
import { questionMetaDraftType, questionStateType } from '@mangekyo/module-content/views/question-state';
import { materialType } from '@mangekyo/module-content/views/text-material';
import { localBoardArtifact } from '@mangekyo/module-capture/views/vision-paper-ocr';
import { linkReceiptConcept, projectReceipt, proposeBoardLink } from './capture-receipt.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { recordSilentCompletion, silentFactRef } from './silent-action-effects.ts';
import type { IntakePaperIngestor } from './context.ts';
import { alignIntakeConcepts, IntakeConceptConflict, prepareIntakeReference } from './intake-concepts.ts';
import { sendHttpJson } from './http-kit.ts';
import {
  clientRequest, loadedDeriver, parseRequest, RequestError, stableId, studioHost,
  studioLearner, studioModule, submittedWatermark, ulidPattern,
} from './identity.ts';
import {
  formatIntakeErrorResponse, intakeContentType, isPendingVisionIntakeResult, originalDownloadHeaders, parseIntakeRoute,
  readBody, readIntakeAppendPages, readIntakeUpload, readIntakeValue, type IntakeErrorOptions,
} from './intake-http.ts';
import {
  completeIntakeWorkCommand, digest, enqueueIntakeWork, intakeCaptureId, intakeIdFor, openIntakeLifecycle,
  openIntakeObjects, readPendingIntakeWork, runPendingIntakeWork, sameIntakeWorkSnapshot, StoppedIntakeWork,
} from './intake-lifecycle.ts';
import {
  completeVisionIntake, enqueueVisionIntake, resolveVisionIntakeTarget, visionConsentKey, visionWorkEnded,
  type VisionIntakeInput,
} from './intake-vision.ts';
import { openIntakeLink } from './intake-link.ts';
import { openIntakeVoice } from './intake-voice.ts';

export { intakeSwiftTimeoutMs } from '@mangekyo/executor-document-extraction/local';
export { readBody };
export type { IntakeMetadata };

type LocalDocumentKind = Parameters<typeof extractLocalDocument>[0];
type IntakeConnection = { readonly signal?: AbortSignal | undefined; readonly deletionWatermark?: unknown };
export type IntakeUpload = Omit<intakeOps.IntakeCaptureInput, 'bytes'> & IntakeConnection & { readonly bytes: Buffer };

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

const identifyIntake: intakeOps.IdentifyIntakeDocument = (bytes, ext, declaredType) =>
  identifyLocalDocument(bytes as Buffer, ext, declaredType);
const hashIntake: intakeOps.HashIntakeBytes = bytes => digest(bytes as Buffer);
const prepareCapture = (input: IntakeUpload) => readIntakeValue(() => {
  const prepared = intakeOps.prepareIntakeCapture(input, identifyIntake, hashIntake);
  if (prepared.detected.kind !== 'text' || (typeof input.title === 'string' && input.title.trim())) return prepared;
  const heading = markdownHeading(input.bytes.toString('utf8'));
  return heading ? { ...prepared, title: heading } : prepared;
});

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

type PdfBatchFailure = { readonly batchIndex: number; readonly startPage: number; readonly endPage: number; readonly error: string };
export async function processPdfPageBatches<T>(
  totalPages: number, runBatch: (batch: intakeOps.PdfPageBatch) => Promise<readonly T[]>,
  options?: NonNullable<Parameters<typeof intakeOps.planPdfPageBatches>[1]> & { readonly signal?: AbortSignal },
) {
  const { processedPages, truncated, batches } = intakeOps.planPdfPageBatches(totalPages, options);
  const items: T[] = [];
  const failedBatches: PdfBatchFailure[] = [];
  for (const batch of batches) {
    options?.signal?.throwIfAborted();
    try { items.push(...(await runBatch(batch))); } catch (err) {
      if (options?.signal?.aborted) throw err;
      const error = err instanceof Error ? err.message : String(err);
      failedBatches.push({ batchIndex: batch.batchIndex, startPage: batch.startPage, endPage: batch.endPage, error });
    }
    await Promise.resolve();
  }
  return { items, totalPages, processedPages, truncated, batchCount: batches.length, failedBatches };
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

type PreparedCapture = (ReturnType<typeof intakeOps.prepareIntakeCapture> & { bytes: Buffer })
  | ReturnType<typeof intakeOps.prepareIntakeMultiPageCapture<intakeOps.DetectedDocument, Buffer>>;

function capturePlan(prepared: PreparedCapture, extraction: IntakeUpload['extraction']) {
  const { original, purposePreset, title, learnerNote } = prepared;
  const originals = 'originals' in prepared ? prepared.originals : undefined;
  const method = purposePreset === 'learning' ? extraction : 'local';
  if (originals && method === 'mineru') throw new RequestError(400, '多页合并拍卷请使用本地或视觉模型识别。');
  const plan = readIntakeValue(() => intakeOps.resolveCaptureExtraction(
    originals ? method ?? 'vision_llm' : method, original.mediaType, mineruSupports, { asyncPhotoDefault: true },
  ));
  if (plan.cloud && !mineruToken()) throw new RequestError(503, 'MinerU 云识别尚未配置。');
  const matches = (prior: IntakeMetadata) => prior.examReturn === prepared.examReturn &&
    (prior.purposePreset ?? 'save_only') === purposePreset && (
      originals
        ? intakeOps.matchesMultiPageCaptureReplay(prior, originals, title, plan.requested, learnerNote)
        : intakeOps.matchesCaptureReplay(prior, original, title, original.mediaType, plan.requested, learnerNote)
    );
  return { ...plan, originals, matches };
}

function parseBankConfirmRequest(materialId: string, value: Record<string, unknown>): ConfirmIntakeQuestionsInput {
  if (value.confirmedByLearner !== true) throw new Error('加入题库需要学习者显式确认。');
  return parseConfirmIntakeQuestions({
    confirmedByLearner: true, materialId, expectedMaterialRev: value.expectedMaterialRev, items: value.items,
    ...compact({ expectedIntakeRev: value.expectedIntakeRev, purpose: value.purpose, linkConcepts: value.linkConcepts }),
  });
}

export function classifyConfirmIntakeError(error: unknown) {
  if (error instanceof IntakeConceptConflict) return error;
  const { kind } = classifyKernelError(error);
  if (isFactUnavailable(error)) return new RequestError(404, '找不到这份拍卷材料。', 'not_found');
  if (error instanceof IntakeQuestionConfirmConflict) return new RequestError(409, error.message, 'confirm_conflict');
  if (kind === 'revision_conflict' || kind === 'duplicate_command') {
    return new RequestError(409, '拍卷题目或材料版本已变化，请重新核对。', kind);
  }
  if (error instanceof ContentDomainError) {
    if (error.reason === 'revision_conflict' || error.reason === 'state_conflict') {
      return new RequestError(409, error.message, error.code ?? error.reason);
    }
    if (error.reason === 'invalid_input') return new RequestError(400, error.message, error.code ?? 'invalid_request');
    if (error.reason === 'access_denied') return new RequestError(403, error.message, error.code ?? 'access_denied');
    return new RequestError(404, error.message, error.code ?? 'not_found');
  }
  return error;
}

const translateWith = (
  opts: {
    readonly conflict?: (error: unknown) => { message: string; code?: string } | null;
    readonly revConflict?: string;
    readonly duplicateCommand?: string;
  },
) => (error: unknown): unknown => {
  const custom = opts.conflict?.(error);
  if (custom) return new RequestError(409, custom.message, custom.code ?? 'intake_conflict');
  const { kind } = classifyKernelError(error);
  if (opts.revConflict && kind === 'revision_conflict') {
    return new RequestError(409, opts.revConflict, 'revision_conflict');
  }
  if (kind === 'not_found' || kind === 'denied') return new RequestError(404, '找不到这份原件。', kind);
  if (opts.duplicateCommand && kind === 'duplicate_command') {
    return new RequestError(409, opts.duplicateCommand, 'duplicate_command');
  }
  return error;
};
const translateIntakeAppendPagesError = translateWith({
  conflict: err => (err instanceof IntakeAppendPagesConflict
    ? { message: err.message, code: 'intake_append_conflict' } : null),
  revConflict: '原文版本已经变更，请刷新后再续拍加页。', duplicateCommand: '同一个续拍标识已经用于不同照片。',
});
export const translateIntakeCorrectionError = translateWith({
  conflict: err => (err instanceof IntakeCorrectionConflict
    ? { message: '这份文字已有新版本，请打开原文核对后再保存。', code: err.code } : null),
  revConflict: '这份文字已有新版本，请打开原文核对后再保存。', duplicateCommand: '同一个更正标识已经用于不同文字。',
});
const translateIntakeVisionRetryError = translateWith({
  conflict: err => (err instanceof IntakeVisionRetryConflict
    ? { message: err.message, code: 'intake_vision_retry_conflict' } : null),
  revConflict: '原文版本已经变更，请刷新后再重试视觉识别。', duplicateCommand: '同一个重试标识已经用于不同请求。',
});
const translateIntakeResearchError = translateWith({
  duplicateCommand: '这份材料已提交了不同的用途选择，请刷新后核对。',
  revConflict: '材料或文档已更新，请刷新后核对。',
  conflict: err => (err instanceof IntakeLearningConflict ? { message: err.message, code: err.code }
    : err instanceof IntakeResearchConflict ? { message: err.message, code: 'intake_research_conflict' } : null),
});

export type IntakePaperDraft = ReturnType<typeof buildWorkbookDraftFromIntakeSelection> & {
  expectedIntakeRev: number; expectedMaterialRev: number;
};
type IntakeWorkbook = { save(input: unknown, options: { intake: IntakePaperDraft }): Promise<{ id: string }> };

export function openIntake(
  db: Db,
  captureModule: LoadedModule,
  content: LoadedModule,
  hooks: CommandHooks = createStudioCommandHooks(),
  workbook?: IntakeWorkbook,
) {
  const host = studioHost(db);
  const runtime = { modules: [captureModule, content], crossModuleWrites: intakeWriteTargets };
  const exec = host.boundHandler(runtime.modules, hooks, undefined, runtime);
  const objects = openIntakeObjects(db);
  const lifecycle = openIntakeLifecycle(db, objects.erase);
  const voice = openIntakeVoice(db, captureModule, hooks);
  const link = openIntakeLink(db, captureModule, hooks, lifecycle);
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
  async function gradeIntakeView<T extends Parameters<typeof cardsWithCapturedGrades>[0]>(
    load: Promise<T>, grade: (view: T) => Promise<CapturedPaperGrades | undefined>,
  ) {
    const view = await load;
    if (!view.questionCards?.length) return view;
    try { return cardsWithCapturedGrades(view, await grade(view)); }
    catch {
      console.error('拍卷判分暂不可用，请重新打开题卡。');
      return view;
    }
  }

  const grades = async (documentId: FactId, rev: number) => {
    const deriver = loadedDeriver<{ documentId: FactId }, CapturedPaperGradeInput, CapturedPaperGrades>(
      await studioModule('activity'), 'activity/captured-paper-grade@1', gradeSlot.type,
    );
    const readGrades = createSettledDerivation(db, { learner: studioLearner, purpose: intakePurpose }, deriver);
    return readGrades(
      documentId,
      { documentId },
      v => v.intake.rev === rev && (v.items.length > 0 || v.references.length > 0 || Boolean(v.process?.length)),
    );
  };

  const factsFor = (materialId: string, watermark?: string, includeReceipt = false) => {
    const id = factId(materialId);
    const intakeId = intakeIdFor(id);
    return host.snapshot(async tx => {
      if (watermark !== undefined) await lifecycle.checkCapture(tx, id, watermark);
      const read = host.read(tx, intakePurpose);
      const material = await read.fact(id, { mode: 'following' });
      if (watermark !== undefined && material.type === captureSourceType) throw new RequestError(409, '上次提交的是纸卷照片，请重新交入。');
      const document = await read.fact(intakeId, { mode: 'following' });
      const teaching = (await listLiveFactRows(tx, { ids: [id, intakeId], purpose: 'teaching' })).length === 2;
      const value = includeReceipt && intakeDocument(document.value);
      // 存量待办只读投影，以工作状态为准，长时间运行也不触发恢复。
      const view = value && teaching && value.requestedExtraction === 'vision_llm' &&
        value.extraction.status === 'pending' && await visionWorkEnded(tx, intakeId)
        ? { ...value, extraction: interruptedVisionExtraction(value, '上次识别已停止，未保存完整结果。请核对接收方后重试。') }
        : value;
      const captureReceipt = view ? (await projectReceipt(tx, view, teaching)).receipt : undefined;
      return { id, material, document, intakeId, teaching, captureReceipt, view };
    });
  };
  const readFacts = (materialId: string, watermark?: string, includeReceipt = false) =>
    factsFor(materialId, watermark, includeReceipt).catch(e => {
      if (e instanceof LifecycleError || e instanceof RequestError) throw e;
      if (isFactUnavailable(e)) throw new RequestError(404, '这份材料或它的交入记录不存在。');
      throw new RequestError(500, '这份材料的交入记录无法读取。');
    });
  const projectFacts = (f: Awaited<ReturnType<typeof readFacts>>) => readIntakeValue(() =>
    intakeOps.projectIntakeFacts(f.id, f.material.value, f.view || f.document.value, f.document.ref.rev, f.document.purpose),
  );
  const metadataFor = async (materialId: string, watermark?: string) => {
    const f = await readFacts(materialId, watermark, true);
    return { ...projectFacts(f), materialRev: f.material.ref.rev, teaching: f.teaching, captureReceipt: f.captureReceipt! };
  };
  const metadataOrNull = (materialId: string, watermark: string) =>
    metadataFor(materialId, watermark).catch(e => (e instanceof RequestError && e.status === 404 ? null : Promise.reject(e)));
  const runCommand = async (
    materialId: string,
    type: string,
    id: CommandId,
    input: Json,
    translate: (e: unknown) => unknown,
    runner = exec,
  ) => {
    try {
      await runner({ purpose: intakePurpose, type, id, input });
    } catch (error) {
      throw translate(error);
    }
    return metadataFor(materialId);
  };

  async function capturePrepared(
    prepared: PreparedCapture,
    input: Pick<IntakeUpload, 'signal' | 'extraction' | 'deletionWatermark'>,
    blindDrop?: true,
  ) {
    const { requestId, materialId, title, learnerNote, original, purposePreset, expiresAt } = prepared;
    const deletionWatermark = submittedWatermark(input);
    if (isSealedIntake(title) && purposePreset !== 'save_only') {
      throw new RequestError(400, '考后封存件请先选择仅保存，再从原件详情核对用途。');
    }
    const pages = 'pages' in prepared ? prepared.pages : [prepared];
    if (purposePreset === 'ephemeral_24h') return useEphemeral(materialId, deletionWatermark, expiresAt, input.signal, pages);
    const intakeId = intakeIdFor(materialId);
    const { requested, cloud, asyncVision, originals, matches } = capturePlan(prepared, input.extraction);
    const replay = async (conflict: string) => {
      const prior = await metadataOrNull(materialId, deletionWatermark);
      if (!prior) return null;
      if (!matches(prior)) throw new RequestError(409, conflict);
      return { ...prior, created: false };
    };
    const prior = await replay('文件或标题和上次不同，请重新交入。');
    if (prior) return prior;
    const extract = async (staged: readonly string[]) => {
      if (cloud) return pendingMineruExtraction();
      if (asyncVision) return pendingVisionExtraction('queued', { pageCount: pages.length });
      const first = pages[0]!;
      if (purposePreset === 'save_only') {
        return !originals && first.detected.kind === 'text' ? readOriginalText(first.bytes, intakeTextLimit) : retainedWithoutExtraction;
      }
      return originals
        ? extractLocalPages(pages, staged)
        : extractLocalDocument(first.detected.kind as LocalDocumentKind, staged[0]!, first.bytes, intakeTextLimit);
    };
    let installed = false;
    try {
      await objects.withOriginals(materialId, pages, async (staged, install) => {
        const result = await extract(staged);
        const localPhoto = requested === 'local' && original.mediaType.startsWith('image/');
        const extraction: IntakeExtraction = purposePreset === 'learning' && localPhoto
          ? { ...result, ...localBoardArtifact(title, result.text) } : result;
        const savedAt = new Date().toISOString();
        const event = prepared.examReturnedAt;
        const examReturnedAt = event === undefined ? savedAt
          : Number.isFinite(Date.parse(event)) && new Date(event).toISOString() === event && event <= savedAt ? event : null;
        await saveWith(async (tx, tick) => {
          await install();
          installed = true;
          if (extraction.artifactKind === 'board_or_notes') {
            await proposeBoardLink(tx, materialId, host.boundHandler([content], hooks, tx));
          }
          if (cloud) await enqueueCloudIntake(tx, tick, intakeId);
          else if (asyncVision) await enqueueVisionIntake(tx, tick, intakeId);
        })({
          purpose: intakePurpose,
          type: captureIntakeCommand,
          id: intakeCaptureId(requestId),
          deletionWatermark,
          input: {
            materialId, intakeId, title, original, purposePreset, extraction,
            ...(prepared.examReturn && { examReturn: true, examReturnedAt }),
            savedAt,
            ...(originals ? { originals } : {}),
            ...(learnerNote === undefined ? {} : { learnerNote }),
            ...(blindDrop ? { blindDrop } : {}),
            ...(requested === 'local' ? {} : { requestedExtraction: requested }),
          },
        });
      });
    } catch (error) {
      if (error instanceof LifecycleError) throw error;
      const conflict = '内容和上次不同，请重新交入。';
      const raced = await replay(conflict);
      if (raced) return raced;
      if (isKernelErrorKind(error, 'duplicate_command')) throw new RequestError(409, conflict);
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

  return {
    lifecycle,
    link,
    voice,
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
      const facts = await readFacts(materialId);
      const entry = intakeDocumentPages(intakeDocument(facts.document.value)).find(item => item.page === page);
      if (!entry) throw new RequestError(404, '找不到该页原件。');
      return { original: entry, bytes: await objects.readPage(facts.id, page, entry) };
    },
    capture: async (input: IntakeUpload & { readonly blindDrop?: true }) => {
      const prepared = prepareCapture(input);
      return capturePrepared({ ...prepared, bytes: input.bytes }, input, input.blindDrop);
    },
    capturePages: async (input: intakeOps.IntakeMultiPageCaptureInput<Buffer> & IntakeConnection) => {
      const prepared = readIntakeValue(() => intakeOps.prepareIntakeMultiPageCapture(input, identifyIntake, hashIntake));
      return capturePrepared(prepared, input);
    },
    appendPages: async (input: intakeOps.IntakeAppendPagesInput<Buffer>) => {
      const { materialId, requestId, data, pages } = readIntakeValue(() =>
        intakeOps.prepareIntakeAppendPages(input, identifyIntake, hashIntake, intakeIdFor),
      );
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
          pages,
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
        throw translateIntakeAppendPagesError(error);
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
        if ((value.expectedIntakeRev !== undefined && value.expectedIntakeRev !== facts.document.ref.rev) ||
            (value.expectedMaterialRev !== undefined && value.expectedMaterialRev !== facts.material.ref.rev))
          throw new RequestError(409, '题卡已更新，请重新核对再生成练习。');
        const draft = parseRequest(() => {
          try {
            return buildWorkbookDraftFromIntakeSelection(
              facts.document.value,
              value as IntakeWorkbookSelection,
              { rev: facts.material.ref.rev, accessEpoch: facts.material.accessEpoch },
              { id: facts.intakeId, rev: facts.document.ref.rev, epoch: facts.document.accessEpoch },
            );
          } catch (error) {
            throw classifyConfirmIntakeError(error);
          }
        }, '微卷选题格式无效。');
        const saved = await target.save({
          requestId: value.requestId,
          title: draft.title,
          materialId: draft.materialId,
          questions: draft.questions,
          expectedIntakeRev: facts.document.ref.rev,
        }, { intake: { ...draft, expectedIntakeRev: facts.document.ref.rev, expectedMaterialRev: facts.material.ref.rev } });
        return {
          kind: 'workbook' as const,
          paperId: saved.id,
          href: '/papers/' + saved.id,
          title: draft.title,
          questionCount: draft.questions.length,
        };
      }
      if (value.mode !== 'bank') throw new RequestError(400, '拍卷确认方式无效。');
      const parsed = parseRequest(() => parseBankConfirmRequest(materialId, value), '拍卷题目确认无效。');
      const id = commandId(stableId('intake-question-confirmation', clientRequest(value.requestId)));
      return host.lockedTx(async tx => {
        if (!await readRecordedCommand(tx, id)) {
          await prepareIntakeReference(tx, parsed, id, host.boundHandler(runtime.modules, hooks, tx, runtime));
        }
        const { data, matches: conceptMatches } = await alignIntakeConcepts(tx, parsed, id);
        const confirm = host.boundHandler(runtime.modules, hooks, tx, {
          ...runtime, bindCommandRead: (_tx, _request, base) => ({ ...base, conceptMatches }),
        });
        const receipt = await confirm({ purpose: intakePurpose, type: confirmIntakeQuestionsCommand, id, input: data });
        const read = { ...host.read(tx, intakePurpose), conceptMatches };
        return { kind: 'bank' as const, ...await summarizeIntakeQuestionConfirmation(read, data, receipt.wrote) };
      }).catch(error => {
        throw classifyConfirmIntakeError(error);
      });
    },
    paperReturn: <R>(input: IntakeUpload & Parameters<typeof paperReturnSelection>[0], papers: IntakePaperIngestor<R>) => {
      const { requestId, materialId, detected, title, original } = prepareCapture(input);
      const deletionWatermark = submittedWatermark(input);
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
        const selection = readIntakeValue(() => intakeOps.resolvePaperReturnSelection(input, materialId, detected.kind));
        return papers.upload(selection, upload);
      });
    },
    correct: (input: intakeOps.IntakeCorrectInput, companionBasis?: unknown) => {
      const { materialId, requestId, data } = readIntakeValue(() => intakeOps.prepareIntakeCorrection(input, intakeIdFor));
      return gradeIntakeView(
        runCommand(
          materialId,
          correctIntakeCommand,
          commandId(stableId('intake-correction', requestId)),
          data,
          translateIntakeCorrectionError,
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
      const { materialId, requestId, data } = readIntakeValue(() => intakeOps.prepareIntakeVisionRetry(input, intakeIdFor));
      return runCommand(
        materialId,
        retryVisionIntakeCommand,
        commandId(stableId('intake-vision-retry', requestId)),
        data,
        translateIntakeVisionRetryError,
        saveWith(async (tx, tick) => {
          if (data.visionConsent && data.visionConsent !== visionConsentKey(await resolveVisionIntakeTarget())) {
            throw new IntakeVisionRetryConflict('识别接收方或授权已变化，请重新核对。');
          }
          if (!await visionWorkEnded(tx, data.intakeId)) throw new IntakeVisionRetryConflict('当前识别尚未结束。');
          await enqueueVisionIntake(tx, tick, data.intakeId);
        }),
      );
    },
    linkConcept: async (materialId: string, input: Record<string, unknown>) => {
      const id = factId(materialId);
      await host.lockedTx(tx => linkReceiptConcept(tx, id, input, (command, receiptConcept) =>
        host.boundHandler([content], hooks, tx, {
          bindCommandRead: (_tx, _request, base) => ({ ...base, receiptConcept }),
        })(command)));
      return await voice.metadata(id) ?? metadataFor(id);
    },
    enableLearning: async (materialId: string, input: unknown) => {
      const id = factId(materialId);
      const data = parseRequest(
        () => intakeLearningInput({ ...(input as object), materialId: id, intakeId: intakeIdFor(id) }),
        '原件版本无效。',
      );
      try {
        if (await link.metadata(id)) {
          await exec({
            purpose: intakePurpose, type: enableIntakeLearningCommand,
            id: commandId(stableId(enableIntakeLearningCommand, id, String(data.expectedRev), 'link')),
            input: { ...data, intakeId: id, phase: 'authorize' },
          });
          const saved = await link.metadata(id);
          if (!saved) throw new RequestError(404, '找不到这份公开链接。');
          return saved;
        }
        await host.lockedTx(async tx => {
          if (data.visionConsent && data.visionConsent !== visionConsentKey(await resolveVisionIntakeTarget())) {
            throw new IntakeLearningConflict('识别接收方或授权已变化，请重新核对。');
          }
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
        throw translateIntakeResearchError(error);
      }
      return metadataFor(id);
    },
    setResearch: (materialId: string, input: unknown) => {
      const { id, data } = readIntakeValue(() => intakeOps.prepareIntakeResearchPermission(materialId, input, intakeIdFor));
      return runCommand(
        id,
        setIntakeResearchCommand,
        commandId(stableId('intake-research', id, String(data.expectedRev), String(data.enabled))),
        data,
        translateIntakeResearchError,
      );
    },
    questionCards: (id: string) =>
      gradeIntakeView(
        readFacts(id).then(f => {
          const { title, questionCards, revision } = projectFacts(f);
          return { materialId: f.id, materialRev: f.material.ref.rev, intakeRev: revision, title, questionCards };
        }),
        view => grades(intakeIdFor(factId(id)), view.intakeRev),
      ),
    completeCloud: (ref: WorkRef, input: CloudIntakeInput, extraction: IntakeExtraction) =>
      completeIntakeWorkCommand(db, runtime, hooks, ref, input, extraction, {
        slotType: cloudIntakeSlot,
        commandType: completeCloudIntakeCommand,
        stableTag: 'intake-mineru-result',
        authorize: tx => authorizeCloudIntake(tx, ref, input),
        async afterChanged(tx, tick) {
          if ((extraction.status !== 'ok' && extraction.status !== 'partial') || !extraction.text.trim()) return;
          const owner = stableId('intake-mineru-result', ref.workId, ref.generation);
          await recordSilentCompletion(tx, tick, 'intake', owner, input.document.ref.id,
            [silentFactRef(input.document), silentFactRef(input.material)],
            { status: extraction.status, characters: extraction.text.trim().length },
          );
        },
      }),
    completeVision: (
      ref: WorkRef, input: VisionIntakeInput, extraction: IntakeExtraction,
      verifyTarget?: () => Promise<void>,
    ) => completeVisionIntake(db, runtime, hooks, ref, input, extraction, verifyTarget),
  };
}

const cardRouteRegex = new RegExp(`^/api/materials/(${ulidPattern})/(question-cards|confirm-drafts)$`);

export async function intakeOptions() {
  const target = await resolveVisionIntakeTarget();
  const vision = target?.config;
  const options = { mineru: Boolean(mineruToken()), visionOcr: Boolean(vision), visionConsent: visionConsentKey(target) };
  if (!vision || !URL.canParse(vision.baseUrl)) return options;
  const { hostname } = new URL(vision.baseUrl);
  const host = normalizeHost(hostname);
  const internal = isLiteralIp(host) ? isPrivateIp(host) : isRestrictedHost(host) || !host.includes('.');
  const model = vision.model.split('/').at(-1)?.trim() || '图片识别模型';
  // 内网地址可能只是转发入口，不能据此承诺图片只在本机处理。
  const visionRecipient = internal ? `当前设置的图片识别模型（${model}）` : `${hostname} · ${model}`;
  return { ...options, visionRecipient };
}

export async function handleIntakeRequest(
  intake: ReturnType<typeof openIntake>,
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  method: string | undefined,
  papers?: IntakePaperIngestor,
  workbook?: IntakeWorkbook,
): Promise<boolean> {
  const handleCards = async (id: string, isCards: boolean) => {
    const action = isCards
      ? { method: 'GET', status: 200, fallback: '这份材料的核对卡无法读取。' }
      : { method: 'POST', status: 201, fallback: '拍卷确认未能完成。' };
    if (method !== action.method) {
      sendHttpJson(response, 405, { error: '这个入口只接受指定操作。' });
      return true;
    }
    try {
      const result = isCards
        ? await intake.questionCards(id)
        : await intake.confirmDrafts(id, JSON.parse((await readBody(request, 1_048_576)).toString('utf8')), workbook);
      sendHttpJson(response, action.status, result);
    } catch (error) {
      const { status, body } = formatIntakeErrorResponse(error, action.fallback, {
        includeCode: error instanceof IntakeConceptConflict,
        syntaxMessage: error instanceof SyntaxError ? error.message : undefined,
      });
      sendHttpJson(response, status, error instanceof IntakeConceptConflict ? { ...body, conflicts: error.conflicts } : body);
    }
    return true;
  };
  const card = cardRouteRegex.exec(pathname);
  if (card?.[1]) return handleCards(card[1], card[2] === 'question-cards');
  const route = parseIntakeRoute(pathname, method);
  if (!route) return false;
  const connection = new AbortController();
  response.once('close', () => connection.abort());
  const send = (status: number, body: unknown, headers?: Record<string, string>) => {
    if (connection.signal.aborted) return true;
    for (const [name, value] of Object.entries(headers ?? {})) response.setHeader(name, value);
    sendHttpJson(response, status, body);
    return true;
  };
  const fail = (error: unknown, fallback: string, options?: IntakeErrorOptions) => {
    const { status, body } = formatIntakeErrorResponse(error, fallback, options);
    return send(status, body);
  };
  const runJson = async (
    fallback: string,
    action: () => Promise<unknown>,
    status = 200,
    options?: IntakeErrorOptions,
  ) => {
    try { return send(status, await action()); } catch (error) { return fail(error, fallback, options); }
  };
  const contentType = intakeContentType(request);
  const readJson = async (limit: number, requireObject?: string): Promise<Record<string, unknown>> => {
    const value: unknown = JSON.parse((await readBody(request, limit)).toString('utf8'));
    if (requireObject && !isRecord(value)) throw new RequestError(400, requireObject, 'invalid_body');
    return value as Record<string, unknown>;
  };
  const receiveUpload = async () => {
    const { signal } = connection;
    try {
      const upload = await readIntakeUpload(request, papers ? 'with-papers' : 'intake');
      const created = (result: unknown) =>
        send(isPendingVisionIntakeResult(result) ? 202 : 201, result, {
          'X-Deletion-Watermark': upload.input.deletionWatermark, 'Cache-Control': 'private, no-store',
        });
      if (upload.kind === 'capture-pages') return created(await intake.capturePages({ ...upload.input, signal }));
      if (upload.kind === 'paper-return') return created(await intake.paperReturn(upload.input, papers!));
      const input = { ...upload.input, signal };
      if (input.declaredType === 'text/uri-list') return created(await intake.link.save(input));
      const blindDrop = upload.multipart && intakeOps.isBlindDropUpload(input);
      return created(blindDrop ? await captureBlindDrop(intake, input) : await intake.capture(input));
    } catch (error) {
      return fail(error, '交入未能完成。', { includeCode: true });
    }
  };
  const downloadOriginal = async (id: string, page?: number) => {
    try {
      const readOriginal = async () => {
        const voice = await intake.voice.original(factId(id));
        if (voice) return voice;
        const { metadata, bytes } = await intake.original(id);
        return { original: metadata.original, bytes };
      };
      const { original, bytes } = await (page === undefined ? readOriginal() : intake.originalPage(id, page));
      if (!connection.signal.aborted) response.writeHead(200, originalDownloadHeaders(original, bytes.length)).end(bytes);
      return true;
    } catch (error) {
      return fail(error, page === undefined ? '原件未能读取。' : '分页原件未能读取。');
    }
  };
  switch (route.kind) {
    case 'method-not-allowed': return send(405, { error: route.error });
    case 'lifecycle': {
      const state = await intake.lifecycle.state();
      return send(200, state, { 'X-Deletion-Watermark': state.watermark });
    }
    case 'options': return send(200, await intakeOptions());
    case 'intake': return receiveUpload();
    case 'voice':
    case 'voice-confirm': {
      if (contentType !== 'application/json') return send(415, { error: '这段口述的提交格式有误，请重试。' });
      try {
        const confirming = route.kind === 'voice-confirm';
        const input = await readJson(confirming ? 24_576 : MAX_VOICE_BODY_BYTES, '口述请求格式无效。');
        const { signal } = connection;
        const result = confirming ? await intake.voice.confirm(input, signal) : await intake.voice.transcribe(input, signal);
        return send(confirming ? 201 : 200, result, {
          'Cache-Control': 'private, no-store', 'X-Deletion-Watermark': submittedWatermark(input),
        });
      } catch (error) {
        return fail(error, '口述交入未能完成。', { includeCode: true, syntaxMessage: '口述请求格式无效。' });
      }
    }
    case 'material-read':
      return runJson('这份材料的交入记录无法读取。', async () =>
        await intake.voice.metadata(factId(route.id)) ?? await intake.link.metadata(route.id) ?? intake.metadata(route.id));
    case 'erasure':
      return contentType !== 'application/json'
        ? send(415, { error: '暂不支持这种提交格式，请刷新后重试。' })
        : runJson('删除未能完成。', async () => intake.lifecycle.erase(route.id, await readJson(4096, '删除请求格式无效。')), 200, { notFoundAs404: true });
    case 'original': return downloadOriginal(route.id);
    case 'original-page': return downloadOriginal(route.id, route.page);
    case 'append-pages':
      if (contentType.toLowerCase() !== 'multipart/form-data') return send(415, { error: '续拍加页需要 multipart/form-data 表单。' });
      return runJson('续拍加页未能完成。', async () => {
        return intake.appendPages({ materialId: route.id, ...await readIntakeAppendPages(request) });
      }, 202);
    case 'correction': return runJson('更正未能保存。', async () => {
      const { requestId, expectedRev, draftId, partId, text, companionBasis } = await readJson(intakeTextLimit * 4 + 4096);
      return intake.correct({ materialId: route.id, requestId, expectedRev, draftId, partId, text }, companionBasis);
    }, 200, { syntaxMessage: '更正请求格式无效。' });
    case 'receipt-concept':
      return runJson('未能收进概念包。', async () => intake.linkConcept(route.id, await readJson(4096)));
    case 'enable-learning':
    case 'research-permission':
      return runJson('原件用途未能更新。', async () => {
        const input = await readJson(4096);
        return route.kind === 'enable-learning' ? intake.enableLearning(route.id, input) : intake.setResearch(route.id, input);
      }, 200, { syntaxMessage: '用途请求格式无效。' });
    case 'retry-vision':
      return runJson('视觉重识别未能排队。', async () => {
        const { requestId, expectedRev, expectedMaterialRev, pages, visionConsent } = await readJson(4096, '视觉重识别请求格式无效。');
        return intake.retryVision({
          materialId: route.id, requestId, expectedRev, visionConsent,
          ...(expectedMaterialRev === undefined ? {} : { expectedMaterialRev }),
          ...(pages === undefined ? {} : { pages }),
        });
      }, 202, { syntaxMessage: '视觉重识别请求格式无效。' });
  }
}

export const cloudIntakeSlot = 'activity.intakeCloudExtraction';
export const cloudIntakeRoute = { deriver: 'activity.mineruExtraction' };
export type MineruClient = { submit: typeof submitMineru; read: typeof readMineru };

const mineruToken = () =>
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
      sealed: isSealedIntake(pending.value.title),
      mediaType: pending.value.original.mediaType as MineruMediaType,
      sha256: pending.value.original.sha256,
    }
  );
}

export type CloudIntakeInput = NonNullable<Awaited<ReturnType<typeof cloudInput>>>;
async function authorizeCloudIntake(tx: ReadTransaction, ref: WorkRef, original: CloudIntakeInput) {
  const current = await cloudInput(tx, ref);
  if (current?.sealed !== original.sealed || !sameIntakeWorkSnapshot(current, original, true)) throw new StoppedIntakeWork();
}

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
    async prepareMineruLane() {
      if (mineruToken()) return true;
      // 无凭据时保留普通任务和上传回执的原代次。仅将封存件交给已有的默认队列，
      // 以新代次隔离此前已投递的执行引用。重复启动不会再选中默认队列中的任务。
      await studioHost(db).lockedTx(async tx => {
        for (const outboxState of ['routed_pending', 'routed_delivered']) {
          const rows = await listWorkRows(tx, {
            slotTypes: [cloudIntakeSlot], deriver: cloudIntakeRoute.deriver, states: ['ready'], outboxState,
          });
          for (const { id, generation, slotKey } of rows) {
            const ref = { learner: tx.learner, workId: id, generation };
            const input = await cloudInput(tx, ref).catch(error => {
              if (!cloudIntakeStopped(error)) throw error;
              return null;
            });
            if (input?.sealed) await tx.withLearnerWrite(tick =>
              requestWork(tx, tick, { slotType: cloudIntakeSlot, slotKey, deriver: cloudIntakeRoute.deriver }));
          }
        }
      });
      return false;
    },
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
          const publish = async (extraction: IntakeExtraction) => {
            await intake.completeCloud(ref, original, extraction);
            await finish();
          };
          const readBytes = () => intake.cloudOriginal(original.material.ref.id, original.sha256).catch(() => null);
          // 旧封存请求没有 MinerU 接收方确认。即使有上传回执或视觉模型授权，也不再访问远端。
          if (original.sealed) {
            const bytes = terminalFailure ? null : await readBytes();
            if (!bytes) return publish(failedMineruExtraction('缺少云识别确认，本地未能完成识别。可手动更正或重新选择识别方式。'));
            const kind = original.mediaType === 'application/pdf' ? 'pdf' : 'image';
            const local = await extractLocalDocument(kind, '-', bytes, intakeTextLimit);
            const result = fallbackVisionExtraction(local, '缺少云识别确认，本次仅尝试本地识别');
            return publish({ ...result, method: local.method });
          }
          const token = mineruToken();
          const dataId = original.document.ref.id;
          const authorize = (tx: ReadTransaction) => authorizeCloudIntake(tx, ref, original);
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
                readBytes,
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
