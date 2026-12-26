import * as k from '@mangekyo/kernel/host-api';
import { readBoundedBytes, withBoundedFetch } from '@mangekyo/executor-connectors/http';
import { extractIntakePaperProcess, readPdfProcessVision } from '@mangekyo/executor-document-extraction/paper-process-vision';
import {
  paperImageIsBlurry, resolvePaperCrop, type PaperImage, type PixelBox,
} from '@mangekyo/executor-document-extraction/paper-extraction';
import {
  enclosePdfBoxes, pdfDiagnosticRasters, pdfMarkOwner, pdfStepHasInk, type PdfDiagnosticSlot,
} from '@mangekyo/executor-document-extraction/pdf-return-extractor-process';
import { pdfRasterPng } from '@mangekyo/executor-document-extraction/pdf-return-extractor-raster';
import { readPdfReturnRasters } from '@mangekyo/executor-document-extraction/pdf-return-extractor';
import { appendPaperRevisionCommand, captureSourceType, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { captureObject } from '@mangekyo/module-capture/views/parse';
import { summarizeStrokeHotspots } from '@mangekyo/module-capture/views/anchored-pdf-strokes';
import { pdfDiagnosticRequest, type readPdfDiagnosticPage } from '@mangekyo/module-capture/views/pdf-diagnostic-target';
import { refinePdfSteps } from '@mangekyo/module-capture/views/pdf-process-diagnostic';
import { pdfReturnProtocol as protocol } from '@mangekyo/module-capture/views/pdf-return-protocol';
import {
  paperBox, paperProcessQuestion, paperRedLoss, type PaperPageItem, type PaperProcessPage,
} from '@mangekyo/module-capture/views/paper-process';
import type { rasterizeIntakePdf } from '@mangekyo/executor-document-extraction/local';
import { digest } from '@mangekyo/executor-document-extraction/original';
import {
  collectVisionOcrTelemetry, extractMultiPagePaperWithVisionOrFallback, isWeakVisionModel, mapVisionPageOutcomes,
  prepareVisionPdfPages, visionOcrEffectRecords,
  type LocalExtractionResult, type MultiPageVisionPageOutcome, type VisionLlmConfig, type VisionOcrCallTelemetry,
} from '@mangekyo/executor-document-extraction/vision-ocr';
import { pagePixelBox, type PaperOriginal } from '@mangekyo/executor-document-extraction/paper-extraction';
import { paperPageProcessInstructions, refineIntakePaperProcess } from '@mangekyo/executor-document-extraction/paper-process-vision';
import type { CrossModuleWrites } from '@mangekyo/kernel/host-api';
import {
  recordCompletedEffect, type CommandHooks, type Db, type DbTransaction, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import { deletionWatermark } from '@mangekyo/kernel/host-api';
import { bindBlindDropDiagramCrops, blindDropOcrPrompt, parseBlindDropOcr } from '@mangekyo/module-capture/views/blind-drop';
import { diagramBoxInEncodedPage } from '@mangekyo/module-capture/views/diagram-crop';
import { paperProcessDecoders } from '@mangekyo/module-capture/views/paper-process-decode';
import type { WorkRef } from '@mangekyo/kernel/host-api';
import {
  completeMultiPageVisionExtraction, completeVisionIntakeCommand, fallbackVisionExtraction,
  intakeTextLimit, interruptedVisionExtraction, isSealedIntake, maxIntakePhotoPages, planMultiPageVisionWork, type IntakeExtraction,
} from '@mangekyo/module-capture/views/intake-document';
import {
  buildVisionPaperOcrPrompt, inferSchoolPulseMetadataFromText, normalizeSchoolPulseMeta,
  validateStructuredPaperDrafts, visionIntakeDeriver, visionIntakeRoute, visionIntakeSlot, visionPaperDraftsVersion,
  type StructuredPaperOcr,
} from '@mangekyo/module-capture/views/vision-paper-ocr';
import { proposeBoardLink } from './capture-receipt.ts';
import { authorizedFetchChannel, RequestError } from './endpoint-kit.ts';
import { externalSourceReadScope } from './external-source-host.ts';
import { stableId, storageRead, studioHost } from './identity.ts';
import {
  completeIntakeWorkCommand, enqueueIntakeWork, openIntakeObjects, readPendingIntakeWork, runPendingIntakeWork,
  sameIntakeWorkSnapshot, StoppedIntakeWork,
} from './intake-lifecycle.ts';
import { loadSettings, readWorkspaceAccess, workspaceGrantRevision } from './settings.ts';

export { visionIntakeRoute, visionIntakeSlot };

function attachSchoolPulse(extraction: IntakeExtraction, ocrs: readonly StructuredPaperOcr[], titleHint: string): IntakeExtraction {
  if ((extraction.status !== 'ok' && extraction.status !== 'partial') ||
      (extraction.method !== 'vision_llm' && extraction.method !== 'vision_fallback')) return extraction;
  const mergedRow: Record<string, unknown> = {
    schoolScene: ocrs.find(o => o.schoolScene)?.schoolScene,
    chapterId: ocrs.find(o => o.chapterId)?.chapterId,
    chapterTitle: ocrs.find(o => o.chapterTitle)?.chapterTitle,
    chapterSequence: ocrs.flatMap(o => o.chapterSequence ?? []),
    paperPageRoute: [...new Map(ocrs.flatMap(o => o.paperPageRoute ?? []).map(r => [r.pageNumber, r])).values()]
      .sort((a, b) => a.pageNumber - b.pageNumber),
  };
  const pulse = normalizeSchoolPulseMeta(mergedRow, inferSchoolPulseMetadataFromText(titleHint, extraction.text));
  if (!Object.keys(pulse).length) return extraction;
  const base = extraction.drafts ?? {
    version: visionPaperDraftsVersion, confirmationRequired: true as const,
    paperTitle: titleHint || null, subject: null, questions: [], pendingConfirmationCount: 1,
  };
  return { ...extraction, drafts: validateStructuredPaperDrafts({ ...base, ...pulse }) };
}

type VisionTarget = { config: VisionLlmConfig; route: string; grant: string };
export async function resolveVisionIntakeTarget(): Promise<VisionTarget | null> {
  // MAN-174：视觉 OCR 的 baseUrl/model/key 只经 provider-settings 的 MAN-30 任务路由解析，
  // 发送前须通过学习记录访问授权（consent），不再读取 MANGEKYO_VISION_OCR_* 旁路。
  const access = await readWorkspaceAccess().catch(() => null);
  if (!access) return null;
  for (const task of ['vision', 'preparation', 'companion'] as const) {
    const s = await loadSettings(task).catch(() => null);
    if (!s?.baseUrl || !s.model) continue;
    const profile = s.providers.find(p => p.id === s.activeProviderId);
    const grant = profile && workspaceGrantRevision(access.routes, profile);
    if (!grant) continue;
    const caps = s.capabilities;
    const explicit = caps?.source === 'manual' || caps?.source === 'endpoint' ? caps : undefined;
    if (explicit?.supportsVision === false || (explicit?.supportsVision !== true && isWeakVisionModel(s.model))) continue;
    return {
      route: task, grant: JSON.stringify([profile.id, profile.credentialRevision, grant]),
      config: {
        baseUrl: s.baseUrl, model: s.model, ...(s.apiKey && { apiKey: s.apiKey }),
        ...(s.protocol && { protocol: s.protocol }), ...(explicit && { capabilities: explicit }),
      },
    };
  }
  return null;
}

export const resolveVisionIntakeConfig = async (): Promise<VisionLlmConfig | null> => (await resolveVisionIntakeTarget())?.config ?? null;
export const enqueueVisionIntake = (tx: DbTransaction, tick: Tick, intakeId: string) =>
  enqueueIntakeWork(tx, tick, visionIntakeSlot, visionIntakeDeriver, intakeId);

export async function visionWorkEnded(tx: ReadTransaction, slotKey: string) {
  const [work] = await k.listWorkRows(tx, { slotTypes: [visionIntakeSlot], slotKey });
  return !work || (work.deriver === visionIntakeDeriver && work.slotPending === 'none' &&
    ['cancelled', 'satisfied', 'blocked'].includes(work.state));
}

export async function readPendingVisionIntake(tx: ReadTransaction, ref: WorkRef) {
  const source = await readPendingIntakeWork(tx, ref, visionIntakeSlot, visionIntakeDeriver, 'vision_llm');
  return source && { ...source, watermark: await deletionWatermark(tx) };
}
export type VisionIntakeInput = NonNullable<Awaited<ReturnType<typeof readPendingVisionIntake>>>;

export async function authorizeVisionIntake(tx: ReadTransaction, ref: WorkRef, frozen: VisionIntakeInput) {
  const current = await readPendingVisionIntake(tx, ref);
  if (current?.watermark !== frozen.watermark || !sameIntakeWorkSnapshot(current, frozen, true)) throw new StoppedIntakeWork();
}

export const completeVisionIntake = (
  db: Db, runtime: { modules: LoadedModule[]; crossModuleWrites: CrossModuleWrites }, hooks: CommandHooks,
  ref: WorkRef, input: VisionIntakeInput, extraction: IntakeExtraction,
  verifyTarget?: () => Promise<void>,
) =>
  completeIntakeWorkCommand(db, runtime, hooks, ref, input, extraction, {
    slotType: visionIntakeSlot, commandType: completeVisionIntakeCommand, stableTag: 'intake-vision-result',
    authorize: async tx => {
      await authorizeVisionIntake(tx, ref, input);
      await verifyTarget?.();
    },
    afterChanged: async tx => {
      if (!extraction.requiresVisionConsent && extraction.artifactKind === 'board_or_notes') {
        await proposeBoardLink(tx, input.material.ref.id, studioHost(db).boundHandler(runtime.modules, hooks, tx));
      }
      if (!await k.finishWork(studioHost(db).boundDb(tx), ref)) throw new StoppedIntakeWork();
    },
  });

const routeKey = ({ config, route, grant }: VisionTarget) =>
  k.canonicalJsonString([route, grant, config.baseUrl, config.model, config.protocol ?? null]);

export const visionConsentKey = (target: VisionTarget | null) =>
  stableId('intake-vision-consent', target ? routeKey(target) : 'local-only');

type VisionConfigReader = () => VisionLlmConfig | null | Promise<VisionLlmConfig | null>;

function visionResolver(custom?: VisionConfigReader) {
  if (!custom) return resolveVisionIntakeTarget;
  return async () => {
    const config = await custom();
    return config && { config, route: 'custom', grant: 'custom' };
  };
}

class VisionTargetChanged extends RequestError {}

async function checkTarget(target: VisionTarget, resolve: typeof resolveVisionIntakeTarget) {
  const active = await resolve();
  if (!active || routeKey(active) !== routeKey(target) || active.config.apiKey !== target.config.apiKey)
    throw new VisionTargetChanged(409, '视觉识别授权已变化。');
}

type VisionPage = PaperOriginal & { page: number; name: string; originalSha256?: string };
type ScannedPage = MultiPageVisionPageOutcome<ReturnType<typeof parseBlindDropOcr> & { process: unknown }>;

function visionPlan(value: VisionIntakeInput['value']) {
  const pdf = value.original.mediaType === 'application/pdf';
  const { pagesToRun, preservedPages, totalPages } = planMultiPageVisionWork(value);
  const pending = new Set(pagesToRun.map(p => p.page));
  const process = pdf ? [] : (value.extraction.paperProcess ?? []).filter(p => !pending.has(p.page));
  const titleHint = value.title;
  const failPending = (reason: string) => interruptedVisionExtraction(value, reason);
  return { pdf, pagesToRun, preservedPages, totalPages, process, titleHint, failPending };
}

async function refineScannedPage(
  source: VisionPage, { page, outcome }: ScannedPage, visionConfig: VisionLlmConfig | null, signal: AbortSignal, fetchPage: typeof fetch,
  onQuestionUsage: NonNullable<Parameters<typeof refineIntakePaperProcess>[2]['onQuestionUsage']>,
) {
  const { originalSha256, sha256 } = source;
  const norm = outcome.normalized;
  const dimensions = norm?.originalWidth && norm.originalHeight
    ? { page, width: norm.originalWidth, height: norm.originalHeight } : undefined;
  const provenance = originalSha256 ? { originalSha256 } : {};
  if (outcome.kind === 'vision_fallback') {
    const process = outcome.blurred && dimensions
      ? { ...dimensions, ...provenance, sha256, state: 'blurred' as const, questions: [] } : undefined;
    return { outcome, process };
  }

  const orientation = outcome.normalized.originalOrientation;
  const parsed = bindBlindDropDiagramCrops(
    outcome.parsed, { page, sha256: originalSha256 ?? sha256, ...(originalSha256 ? { rasterSha256: sha256 } : {}) }, orientation,
  );
  const bound = { ...outcome, parsed };
  if (parsed.artifactKind === 'board_or_notes' || !dimensions || !visionConfig) return { outcome: bound };
  const items = paperProcessDecoders.pageItems(outcome.parsed.process, {
    ...dimensions,
    toPixels: box => pagePixelBox(diagramBoxInEncodedPage(box, orientation), [0, 0, dimensions.width, dimensions.height]),
  });
  let writingReceipt = false;
  try {
    const refined = await refineIntakePaperProcess(source, dimensions, {
      items, visionConfig, signal, fetch: fetchPage, question: paperProcessDecoders.question,
      async onQuestionUsage(index, summary) {
        writingReceipt = true;
        await onQuestionUsage(index, summary);
        writingReceipt = false;
      },
    });
    return { outcome: bound, process: { ...refined, ...provenance } };
  } catch (error) {
    signal.throwIfAborted();
    if (writingReceipt || !(error instanceof Error)) throw error;
    return { outcome: bound };
  }
}

export function openVisionIntakeWork(
  db: Db,
  intake: {
    originalPage(materialId: string, page: number): Promise<{ original: { name: string; mediaType: string }; bytes: Buffer }>;
    completeVision(
      ref: WorkRef, input: VisionIntakeInput, extraction: IntakeExtraction,
      verifyTarget?: () => Promise<void>,
    ): Promise<void>;
  },
  deps: {
    resolveVisionConfig?: VisionConfigReader;
    fetch?: typeof fetch; rasterizePdf?: typeof rasterizeIntakePdf;
    fallbackExtractLocal?: (kind: string, path: string, bytes: Buffer, limit: number) => Promise<LocalExtractionResult>;
  } = {},
) {
  const resolveVision = visionResolver(deps.resolveVisionConfig);
  const readPages = async (id: string, plan: ReturnType<typeof visionPlan>, signal: AbortSignal) => {
    const pages: VisionPage[] = [];
    for (const entry of plan.pagesToRun) {
      const result = await intake.originalPage(id, entry.page).catch(() => null);
      if (!result || digest(result.bytes) !== entry.sha256) return plan.failPending(`第 ${entry.page} 页原件无法读取。`);
      if (!plan.pdf) {
        pages.push({ ...entry, bytes: result.bytes });
        continue;
      }
      const prepared = await prepareVisionPdfPages(result.bytes, entry.name, maxIntakePhotoPages, intakeTextLimit, signal, deps);
      if (prepared.kind === 'fallback') return fallbackVisionExtraction(prepared.local, prepared.reason);
      for (const raster of prepared.pages) {
        pages.push({ ...raster, sha256: digest(raster.bytes), mediaType: 'image/png', originalSha256: entry.sha256 });
      }
    }
    return pages;
  };

  return {
    execute: (ref: WorkRef, terminalFailure = false, requestSignal?: AbortSignal) =>
      runPendingIntakeWork(
        db, ref, tx => readPendingVisionIntake(tx, ref), error => error instanceof RequestError,
        async ({ frozen, host }) => {
          let resolved: VisionTarget | null = null;
          const { signal, fetch: fetchPage } = authorizedFetchChannel(host, async tx => {
            await authorizeVisionIntake(tx, ref, frozen);
            if (!resolved) throw new StoppedIntakeWork();
            await checkTarget(resolved, resolveVision);
          }, requestSignal, deps.fetch);
          const plan = visionPlan(frozen.value);
          const { pdf, titleHint, process, preservedPages } = plan;
          const publish = async (extraction: IntakeExtraction) => {
            signal.throwIfAborted();
            const payload = process.length && extraction.artifactKind !== 'board_or_notes'
              ? { ...extraction, paperProcess: process } : extraction;
            await intake.completeVision(ref, frozen, payload, async () => {
              if (resolved) await checkTarget(resolved, resolveVision);
              signal.throwIfAborted();
            });
          };
          if (terminalFailure) return publish(plan.failPending('视觉识别未能在规定时间内完成。'));
          if (!plan.pagesToRun.length) return publish(completeMultiPageVisionExtraction(preservedPages, { titleHint }));
          // 在第一次可能外发前独立提交认领。重复活动不得重跑已开始的整批请求。
          // 若前一进程已退出，交给 Temporal 终态活动收尾，不能假定前次未计费。
          await host.lockedTx(async tx => {
            await authorizeVisionIntake(tx, ref, frozen);
            signal.throwIfAborted();
            const claim = {
              ownerKind: 'session' as const, ownerId: frozen.material.ref.id, label: 'local:intake-vision-attempt',
              stepKey: ref.workId + ':' + ref.generation,
            };
            if ((await k.listEffectRows(tx, claim)).length) throw new Error('本次识别已经开始，不能重复发送。');
            await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, { ...claim, input: null, result: null }));
          });
          const pageInputs = await readPages(frozen.material.ref.id, plan, signal);
          if (!Array.isArray(pageInputs)) return publish(pageInputs);
          resolved = await resolveVision();
          // 排队后更改接收方或重新授权，不能沿用原先确认替换模型。仍可尝试本地识别。
          const { visionConsent, title } = frozen.value;
          const needsConsent = isSealedIntake(title) || frozen.value.extraction.requiresVisionConsent || visionConsent;
          if (needsConsent && visionConsent !== visionConsentKey(resolved)) resolved = null;
          const visionConfig = resolved?.config ?? null;
          const totalPages = pdf ? pageInputs.length : plan.totalPages;
          const prompt = frozen.value.blindDrop ? blindDropOcrPrompt : buildVisionPaperOcrPrompt;
          try {
            const telemetryMeta = { totalPages, route: resolved?.route ?? 'custom', requestedModel: visionConfig?.model ?? '' };
            const recordUsage = async (usage: readonly VisionOcrCallTelemetry[]) => {
              const [record] = visionOcrEffectRecords(frozen.material.ref.id, frozen.document.ref.rev, ref, usage);
              if (!record) return;
              await host.lockedTx(async tx => {
                await authorizeVisionIntake(tx, ref, frozen);
                await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, record));
              });
            };
            const scanned = await extractMultiPagePaperWithVisionOrFallback({
              onPage: page => recordUsage(collectVisionOcrTelemetry([page], telemetryMeta)),
              pages: pageInputs.map(p => {
                const opts = { filename: p.name, titleHint, pageNumber: p.page, totalPages };
                const { systemPrompt, userPrompt } = prompt(opts);
                return { page: p.page, bytes: p.bytes, systemPrompt, userPrompt: `${userPrompt}\n${paperPageProcessInstructions}` };
              }),
              textLimit: intakeTextLimit, visionConfig, signal, fetch: fetchPage, checkPaperBlur: true,
              parseStructuredOutput: raw => {
                const value: unknown = JSON.parse(raw);
                const parsed = parseBlindDropOcr(value, frozen.value.blindDrop === true);
                return { ...parsed, process: value };
              },
              ...(deps.fallbackExtractLocal && { fallbackExtractLocal: deps.fallbackExtractLocal }),
            });
            const sources = new Map(pageInputs.map(input => [input.page, input]));
            const outcomes = [];
            for (const scannedPage of scanned.pages) {
              const source = sources.get(scannedPage.page);
              if (!source) throw new StoppedIntakeWork();
              const refined = await refineScannedPage(source, scannedPage, visionConfig, signal, fetchPage,
                (questionIndex, summary) => recordUsage([{ ...telemetryMeta, page: source.page, questionIndex, ...summary }]),
              );
              outcomes.push({ page: scannedPage.page, outcome: refined.outcome });
              if (refined.process) process.push(refined.process);
            }
            const { pageExtractions, ...rawMerged } = completeMultiPageVisionExtraction(
              [...preservedPages, ...mapVisionPageOutcomes(outcomes)], { titleHint },
            );
            const merged = attachSchoolPulse(
              rawMerged, outcomes.flatMap(o => (o.outcome.kind === 'vision_llm' ? [o.outcome.parsed] : [])), titleHint,
            );
            const payload = pdf
              ? { ...merged, pages: totalPages } : { ...merged, ...(pageExtractions === undefined ? {} : { pageExtractions }) };
            await publish(payload);
          } catch (error) {
            requestSignal?.throwIfAborted();
            if (!(error instanceof VisionTargetChanged)) throw error;
            // 发送通道已封闭。只写本地中止回执，完成命令仍在锁内复验用途、代次、版本和删除水位。
            const interrupted = plan.failPending('识别模型或授权已变化，本次识别已中止。请核对接收方后重试。');
            await intake.completeVision(ref, frozen, interrupted, async () => requestSignal?.throwIfAborted());
          }
        },
      ),
  };
}

export type PaperProcessExtractor = (
  original: Parameters<typeof extractIntakePaperProcess>[0],
  options: {
    readonly page: number;
    readonly allowedIndices?: readonly number[];
    readonly visionConfig: NonNullable<Awaited<ReturnType<typeof resolveVisionIntakeConfig>>>;
    readonly signal?: AbortSignal;
    readonly fetch?: typeof fetch;
    readonly decode: typeof paperProcessDecoders;
  },
) => Promise<PaperProcessPage | undefined>;
export const paperVisionSlot = 'capture.paperReturnProcess';
export const paperVisionDeriver = 'capture.paperReturnVision';
const pdfVisionLabel = 'pdf-process-vision-v2';
const pdfStagePrefix = (scope: unknown) =>
  k.isRecord(scope) && typeof scope.stagePrefix === 'string' ? scope.stagePrefix : '';
export type CapturePaperOptions = {
  readonly readPage?: ReturnType<typeof openIntakeObjects>['readPage'];
  readonly resolveVisionConfig?: typeof resolveVisionIntakeConfig;
  readonly extractPaperProcess?: PaperProcessExtractor;
};

type PrintedBasis = {
  readonly allowed: readonly number[];
  readonly witness: string;
  readonly facts: readonly k.FactSnapshot[];
};

// 每次远端核验用独立的收集范围，后续锁内重读只认该次确认过的见证。
function paperVisionRead<T>(
  db: Db, learner: k.LearnerId, project: (tx: ReadTransaction, check: k.ExternalSourceCheck) => Promise<T>, signal?: AbortSignal,
) {
  let confirmed: ReturnType<typeof externalSourceReadScope> | undefined;
  return {
    async confirm() {
      const scope = externalSourceReadScope(db, learner, { readOnly: true, ...(signal && { signal }) });
      await scope.read(project);
      confirmed = scope;
    },
    read: (tx: ReadTransaction) => {
      if (!confirmed) throw new k.ExternalSourceUncheckedError();
      return project(tx, confirmed.check(tx));
    },
  };
}

const pdfUnknown = 'pdf_diagnostic_outcome_unknown';
const photoUnknown = 'effect_outcome_unknown';
const unknownAttempt = (providerEffectId: string | null, code: string) => ({
  status: 'unknown' as const, code, reason: '卷面识别发送结果尚未确定。',
  ...(providerEffectId && { attempt: stableId('paper-attempt', providerEffectId) }),
});

// 终结活动可能先关闭这一代。只有持有者封闭了发送通道且内核已释放该次认领，才可更正它留下的未知状态。
async function reconcileUnsent(
  db: Db, ref: WorkRef, id: string, label: string, providerEffectId: string,
) {
  await studioHost(db).lockedTx(async tx => {
    const [job] = await k.listWorkRows(tx, { slotTypes: [paperVisionSlot], slotKey: id, deriver: paperVisionDeriver });
    if (!job || job.id !== ref.workId || job.generation !== ref.generation || job.executionRef !== ref.executionRef ||
        !['blocked', 'cancelled'].includes(job.state)) return;
    const [slot] = await k.listSlotStates(tx, { slotTypes: [paperVisionSlot], slotKey: id });
    const error = slot?.lastError;
    if (!k.isRecord(error) || error.status !== 'unknown' || error.code !== (label === pdfVisionLabel ? pdfUnknown : photoUnknown) ||
        error.attempt !== stableId('paper-attempt', providerEffectId) || await k.hasUnsettledSessionEffect(tx, id, label)) return;
    await tx.withLearnerWrite(tick => k.markSlotFailed(tx, paperVisionSlot, id, {
      status: 'failed', code: 'paper_vision_unsent', reason: '本次识别未发出，请核对后重试。',
    }, tick));
  });
}

// 整页和细读共用凭据时，首次进入传输后即不得因后续失败而释放。
function paperVisionAttempt(transport: typeof fetch) {
  let sent = false;
  const stopped = new AbortController();
  const send: typeof fetch = (input, init) => {
    stopped.signal.throwIfAborted();
    sent = true;
    return transport(input, init);
  };
  const cancelUnsent = () => {
    stopped.abort();
    return !sent;
  };
  type Effect = Parameters<typeof k.runEffect>;
  async function run(db: Db, ref: WorkRef, request: Effect[1], invoke: Effect[2], authorize: Effect[3], basis?: Effect[4]) {
    let failed: { id: string; error: unknown } | undefined;
    try {
      return await k.runEffect(db, { ...request, cancelUnsent }, async (id, check) => {
        try { return await invoke(id, check); }
        catch (error) {
          failed = { id, error };
          throw error;
        }
      }, authorize, basis);
    } catch (error) {
      // 释放事务失败会抛出另一个错误。观察者、已发送或未完成释放均不能据此解锁。
      if (failed && failed.error === error && stopped.signal.aborted && !sent)
        await reconcileUnsent(db, ref, request.ownerId, request.label, failed.id);
      throw error;
    }
  }
  return { send, wasSent: () => sent, run };
}

export function runPdfVisionStage(
  db: Db, ref: WorkRef, ownerId: string, stepKey: string, input: k.Json,
  authorize: (tx: ReadTransaction) => Promise<void>,
  invoke: (send: typeof fetch, checkDispatch: (tx: DbTransaction) => Promise<void>) => Promise<k.Json>,
) {
  const host = studioHost(db);
  const identity = { ownerKind: 'session' as const, ownerId, label: pdfVisionLabel, stepKey };
  const attempt = paperVisionAttempt(boundedVisionFetch);
  let claimed = false;
  return attempt.run(db, ref, { ...identity, learner: host.learner, input }, async (_, checkDispatch) => {
    claimed = true;
    return invoke(attempt.send, checkDispatch);
  }, async tx => {
    await authorize(tx);
    if (claimed) return;
    // 在认领锁内绑定观察到的未决凭据，避免持有者已释放后才落下迟到的 unknown。
    const [prior] = await k.listEffectRows(tx, { ...identity, state: 'started' });
    if (prior) await k.failWork(host.boundDb(tx), ref, (bound, tick) =>
      k.markSlotFailed(bound, paperVisionSlot, ownerId, unknownAttempt(prior.providerEffectId, pdfUnknown), tick));
  });
}

export function openPaperReturnVision(
  db: k.Db, capture: k.LoadedModule, hooks: k.CommandHooks, options: CapturePaperOptions,
  openPdf: (tx: ReadTransaction, request: DiagnosticRequest, check: k.ExternalSourceCheck) => Promise<DiagnosticPage>,
  publishPdf: (ref: WorkRef, request: DiagnosticRequest, result: DiagnosticResult) => Promise<void>,
  printedBasis: (tx: k.ReadTransaction, issuanceId: k.FactId, page: number, check: k.ExternalSourceCheck) => Promise<PrintedBasis>,
) {
  const host = studioHost(db);
  const stale = () => new RequestError(409, '原件、发放依据或识别授权已变化。');
  const resolveVision = visionResolver(options.resolveVisionConfig);
  const extractProcess = options.extractPaperProcess ?? extractIntakePaperProcess;
  const visionWork = async (tx: k.ReadTransaction, slotKey: string) =>
    (await k.listWorkRows(tx, { slotTypes: [paperVisionSlot], slotKey, deriver: paperVisionDeriver }))[0];
  const visionStatus = async (tx: k.ReadTransaction, id: k.FactId) => {
    const live = await storageRead(tx).fact(id, { mode: 'following' });
    if (sourceEnvelope(live.value).paperProcess?.length) return 'ready' as const;
    const work = await visionWork(tx, id);
    if (!work) return 'skipped' as const;
    return work.state === 'ready' ? 'pending' as const : 'failed' as const;
  };

  async function extract(
    original: Parameters<PaperProcessExtractor>[0], target: VisionTarget, page: number, allowedIndices: readonly number[],
    authorize: (tx: k.DbTransaction) => Promise<void>, confirm: () => Promise<void>, signal?: AbortSignal, send?: typeof fetch,
  ) {
    if (digest(original.bytes) !== original.sha256) throw stale();
    const channel = authorizedFetchChannel(host, async tx => {
      await authorize(tx);
      await checkTarget(target, resolveVision);
    }, signal, send, confirm);
    return extractProcess(original, {
      page, allowedIndices, visionConfig: target.config, ...channel, decode: paperProcessDecoders,
    });
  }

  async function pageBasis(tx: k.ReadTransaction, id: k.FactId, target: VisionTarget, check: k.ExternalSourceCheck) {
    const read = storageRead(tx);
    const live = await read.fact(id, { mode: 'following' });
    if (live.type !== captureSourceType) throw new RequestError(404, '找不到拍回原件。');
    const env = sourceEnvelope(live.value);
    const assignment = env.paperReturn;
    const original = assignment ? env.originals[assignment.original] : undefined;
    if (env.kind !== 'paper-return' || !assignment || !original) throw new RequestError(404, '原件不是有效纸卷拍回。');
    const use = live.purpose.includes('learning') ? 'learning' : 'teaching';
    const [authorized] = await k.readFactsWithRevs(tx, { ids: [id], purpose: use });
    if (!authorized) throw new RequestError(403, '原件未授权视觉识别用途。');
    if (authorized.sticky || !live.purpose.every(p => authorized.purpose.includes(p))) throw stale();
    const printed = await printedBasis(tx, assignment.issuanceId, assignment.page, check);
    const fingerprint = digest(Buffer.from(k.canonicalJsonString([
      live.ref, live.accessEpoch, original.sha256, printed.witness, printed.allowed, routeKey(target),
    ])));
    return { live, env, original, assignment, printed, fingerprint };
  }

  const enqueue = (tx: DbTransaction, slotKey: string, scope: object) =>
    tx.withLearnerWrite(tick => k.requestCatalogedWork(tx, tick, {
      slotType: paperVisionSlot, slotKey, deriver: paperVisionDeriver,
    }, JSON.stringify(scope), { reuseSlot: 'renewScope', pendingState: 'routed_pending' }));

  const pendingVerification = 'paper_verification_pending';
  async function resumeVerification(
    tx: DbTransaction, job: Awaited<ReturnType<typeof visionWork>>, fingerprint: string,
  ) {
    if (job?.state !== 'blocked') return false;
    const [slot] = await k.listSlotStates(tx, { slotTypes: [paperVisionSlot], slotKey: job.slotKey });
    if (!k.isRecord(slot?.lastError) || slot.lastError.code !== pendingVerification) return false;
    if (!job.executionRef || !k.isRecord(job.slotScopeKeys) || typeof job.slotScopeKeys.fingerprint !== 'string') throw stale();
    if (job.slotScopeKeys.fingerprint !== fingerprint) return false;
    const ref = { learner: tx.learner, workId: job.id, generation: job.generation, executionRef: job.executionRef };
    if (!await k.resumeBlockedWork(tx, ref, pendingVerification)) throw stale();
    return true;
  }

  async function queuePdf(tx: DbTransaction, request: DiagnosticRequest, generation: unknown, check: k.ExternalSourceCheck) {
    const basis = await openPdf(tx, request, check);
    if (basis.pdfReturn.diagnostic) return;
    const id = request.sourceId;
    const existing = await visionWork(tx, id);
    if (generation !== undefined && generation !== existing?.generation) throw stale();
    if (existing?.state === 'ready') {
      if (!k.isRecord(existing.slotScopeKeys) || !existing.slotScopeKeys.pdf) throw stale();
      return { state: 'pending' as const, generation: existing.generation };
    }
    if (existing) {
      const [slot] = await k.listSlotStates(tx, { slotTypes: [paperVisionSlot], slotKey: id });
      const failure = slot?.lastError;
      if (k.isRecord(failure) && (generation !== undefined || failure.status === 'unknown')) {
        const code = typeof failure.code === 'string' ? failure.code : undefined;
        const reason = typeof failure.reason === 'string' ? failure.reason : '卷面识别未完成。';
        throw new RequestError(code === 'pdf_diagnostic_blurred' ? 422 : 409, reason, code);
      }
    }
    if (generation !== undefined) throw stale();
    const target = await resolveVision();
    const fingerprint = await pdfFingerprint(tx, basis, target);
    if (!await resumeVerification(tx, existing, fingerprint)) {
      if (existing && await k.hasUnsettledSessionEffect(tx, id, pdfVisionLabel))
        throw new RequestError(409, '这次视觉请求的结果尚未确认。', 'pdf_diagnostic_outcome_unknown');
      // Keep completed stages across retries only while their authorization and source still match.
      const stagePrefix = existing && k.isRecord(existing.slotScopeKeys) && existing.slotScopeKeys.fingerprint !== fingerprint
        ? existing.generation + ':' : pdfStagePrefix(existing?.slotScopeKeys);
      await enqueue(tx, id, { pdf: request, fingerprint, stagePrefix });
    }
    return { state: 'pending' as const, generation: (await visionWork(tx, id))!.generation };
  }

  async function executePdf(
    ref: WorkRef, id: k.FactId, scope: Record<string, unknown>, tick: Tick, replayOnly: boolean, signal?: AbortSignal,
  ) {
    try {
      const request = pdfDiagnosticRequest(scope.pdf);
      if (request.sourceId !== id) throw stale();
      const target = await resolveVision();
      const page = paperVisionRead(db, host.learner, async (tx, check) => {
        if ((await k.readReadyWork(tx, ref))?.slotKey !== id) throw stale();
        const basis = await openPdf(tx, request, check);
        if (basis.pdfReturn.diagnostic || await pdfFingerprint(tx, basis, target) !== scope.fingerprint) throw stale();
        if (target) await checkTarget(target, resolveVision);
        return basis;
      }, signal);
      await page.confirm();
      const result = await diagnosePdfReturnPage(
        db, ref, page.read, page.confirm, target, tick, signal ?? new AbortController().signal, replayOnly, pdfStagePrefix(scope),
      );
      await publishPdf(ref, request, result);
    } catch (error) {
      signal?.throwIfAborted();
      // Leave the generation ready on execution failures so Temporal can replay the saved stage receipts.
      const permanent = error instanceof RequestError && error.status < 500 && ![408, 429].includes(error.status);
      if (!permanent && !k.isFactUnavailable(error) && !(error instanceof k.LifecycleError)) throw error;
      const failure = error instanceof RequestError ? error : stale();
      const code = failure.responseCode;
      await k.failWork(db, ref, (tx, tick) => k.markSlotFailed(tx, paperVisionSlot, id, {
        status: code === 'pdf_diagnostic_outcome_unknown' ? 'unknown' : 'failed',
        ...(code && { code }), reason: failure.message,
      }, tick));
    }
  }

  async function queuePage(tx: k.DbTransaction, id: k.FactId, config: VisionTarget, check: k.ExternalSourceCheck) {
    const basis = await pageBasis(tx, id, config, check);
    const existing = await visionWork(tx, id);
    if (existing?.state === 'ready' && (!k.isRecord(existing.slotScopeKeys) || existing.slotScopeKeys.fingerprint !== basis.fingerprint))
      throw stale();
    if (basis.printed.allowed.length && !basis.env.paperProcess?.length && existing?.state !== 'ready') {
      if (existing && ((await k.readSlotStatus(tx, paperVisionSlot, id))?.lastError?.status === 'unknown'
        || await k.hasUnsettledSessionEffect(tx, id, paperVisionDeriver)))
        throw new RequestError(409, '上次卷面识别发送结果尚未确定，请先核对服务回执。');
      if (!await resumeVerification(tx, existing, basis.fingerprint)) await enqueue(tx, id, { fingerprint: basis.fingerprint });
    }
    return basis.assignment;
  }

  async function executePageVision(
    workRef: k.WorkRef, terminal: boolean, signal?: AbortSignal, delivery?: { executionRef: string; attempt: number },
  ) {
    const delivered = delivery ? { ...workRef, executionRef: delivery.executionRef } : workRef;
    if (delivered.learner !== host.learner) return;
    const work = await k.readWork(db, delivered);
    if (!work || work.slotType !== paperVisionSlot || work.deriver !== paperVisionDeriver) return;
    const id = k.factId(work.slotKey);
    const job = await host.snapshot(tx => visionWork(tx, id));
    if (!job?.executionRef || job.id !== delivered.workId || job.generation !== delivered.generation ||
        (delivered.executionRef && delivered.executionRef !== job.executionRef)) return;
    const ref = { ...delivered, executionRef: job.executionRef };
    const deferVerification = async (error: RequestError) => {
      // Only the existing Temporal failure activity retries. Never start a workflow on each outage.
      if ((delivery?.attempt ?? 3) < 3) throw error;
      await k.blockRoutedWork(db, ref, pendingVerification, '已保存识别结果，暂时无法核对卷面依据，请稍后重试。');
    };
    if (k.isRecord(job.slotScopeKeys) && job.slotScopeKeys.pdf) {
      if (terminal) {
        const receipts = await host.snapshot(tx => k.listEffectRows(tx, {
          ownerKind: 'session', ownerId: id, label: pdfVisionLabel, state: 'done',
        }));
        const prefix = pdfStagePrefix(job.slotScopeKeys);
        if (!receipts.some(r => r.stepKey.startsWith(prefix) && k.isRecord(r.result) && r.result.kind === 'read'))
          return void await k.failWork(db, ref);
      }
      try {
        await executePdf(ref, id, job.slotScopeKeys, job.requestedTick, terminal, signal);
      } catch (error) {
        if (!terminal || signal?.aborted) throw error;
        if (error instanceof RequestError && error.status === 503) return deferVerification(error);
        await k.failWork(db, ref);
      }
      return;
    }
    const identity = { ownerKind: 'session' as const, ownerId: id, stepKey: ref.generation, label: paperVisionDeriver };
    const attempt = paperVisionAttempt(fetch);
    const close = (cancel = false) => (cancel ? k.cancelWork : k.failWork)(db, ref, async (tx, tick) => {
      const [receipt] = await k.listEffectRows(tx, identity);
      if (receipt && receipt.state !== 'done') {
        await k.markSlotFailed(tx, paperVisionSlot, id, unknownAttempt(receipt.providerEffectId, photoUnknown), tick);
      }
    });
    const config = await resolveVision();
    if (!config) return void await close();
    const verified = paperVisionRead(db, host.learner, async (tx, check) => {
      const row = await visionWork(tx, id);
      if (row?.id !== ref.workId || row.generation !== ref.generation || row.state !== 'ready'
        || (delivery && row.executionRef !== delivery.executionRef)) throw stale();
      const page = await pageBasis(tx, id, config, check);
      if (!k.isRecord(row.slotScopeKeys) || page.fingerprint !== row.slotScopeKeys.fingerprint || page.env.paperProcess?.length) {
        throw stale();
      }
      return page;
    }, signal);
    const current = verified.read;
    const authorize = async (tx: k.ReadTransaction) => {
      await current(tx);
      await checkTarget(config, resolveVision);
    };
    const prior = () => host.snapshot(tx => k.readEffectReceipt(tx, identity));
    try {
      if (terminal) {
        const receipt = await prior();
        if (receipt?.state !== 'done' || !receipt.result) return void await close();
      }
      await verified.confirm();
      const basis = await host.snapshot(async tx => ({ ...await current(tx), gatherTick: await k.readLearnerClock(tx) }));
      const { original, live, assignment, printed, fingerprint } = basis;
      const manifest = k.parseManifest({
        version: 1, learner: host.learner, purpose: 'storage', gatherTick: basis.gatherTick,
        inputs: [live, ...printed.facts].map(f => ({
          kind: 'fact', id: f.ref.id, rev: f.ref.rev, accessEpoch: f.accessEpoch, mode: 'following',
        })),
      });
      const effect = await attempt.run(db, ref, {
        ...identity, learner: ref.learner, input: { fingerprint },
      }, async (_, checkDispatch) => {
        const bytes = await (options.readPage ?? openIntakeObjects(db).readPage)(id, 1, original);
        const result = await extract({ ...original, bytes }, config, assignment.page, printed.allowed, async tx => {
          await current(tx);
          await checkDispatch(tx);
        }, verified.confirm, signal, attempt.send);
        // The extractor can return no page even when the network reply was lost.
        if (!result) {
          if (attempt.wasSent()) throw new Error('卷面识别未收到可验证的结果。');
          throw new RequestError(422, '未能读取卷面，请核对原图后重试。');
        }
        return result as k.Json;
      }, authorize, { manifest, work: { ...ref, ownerSlot: work } });
      if (effect.kind === 'unknown') {
        const attempt = await prior();
        if (attempt?.state === 'done' || attempt?.state === 'started') throw new Error('卷面识别发送结果尚未确定。');
      }
      if (effect.kind !== 'done' || !effect.result) return void await close();
      // 先保存可复用的视觉回执。远端暂不可用时仅重试核验和发布。
      await verified.confirm();
      await host.lockedCommand([capture], hooks, async (tx, handle) => {
        await checkTarget(config, resolveVision);
        const page = await current(tx);
        const data = sourceEnvelope({ ...page.env, paperProcess: [effect.result] });
        const receipt = await host.runCommand(handle, {
          actor: 'companion', purpose: 'storage', type: appendPaperRevisionCommand,
          id: k.commandId(stableId(paperVisionDeriver, ref.workId, ref.generation)),
          input: { id, expectedRev: live.ref.rev, data: data as unknown as k.Json, purpose: live.purpose, sticky: false },
        });
        if (receipt.state !== 'done' || !receipt.wrote.some(r => r.id === id) || !await k.finishWork(host.boundDb(tx), ref)) throw stale();
      });
    } catch (error) {
      if (error instanceof RequestError && error.status === 503) {
        if (!terminal) throw error;
        return deferVerification(error);
      }
      if (error instanceof RequestError || k.isFactUnavailable(error) || error instanceof k.LifecycleError)
        return void await close(true);
      if (terminal) return void await close();
      throw error;
    }
  }

  return {
    resolveVision, queuePdf, queuePage, visionStatus, executePageVision,
    retryPageVision: async (sourceId: k.FactId) => {
      const id = k.factId(sourceId);
      const config = await resolveVision();
      if (!config) throw new RequestError(503, '尚未配置已获授权的视觉识别服务。');
      const assignment = await externalSourceReadScope(db, host.learner).read(
        (tx, check) => pageBasis(tx, id, config, check),
        (tx, check) => queuePage(tx, id, config, check),
      );
      const retryId = assignment.retryId ?? k.factId(stableId('paper-return-retry', assignment.issuanceId, String(assignment.page), id));
      return { sourceId: id, page: assignment.page, retryId, visionStatus: await host.snapshot(tx => visionStatus(tx, id)) };
    },
  };
}

export type PdfCorrectionPass = {
  readonly slotPage: number; readonly name: string; readonly mediaType: 'image/png';
  readonly size: number; readonly sha256: string; readonly recordedAt: string;
  readonly warped: boolean; readonly blackPassSha256: string;
};

export function readPdfCorrectionPasses(source: ReturnType<typeof sourceEnvelope>): readonly PdfCorrectionPass[] {
  return source.unit.blocks.flatMap(block => {
    if (!block.id.startsWith('pdf-correction-pass-') || block.body.layer !== 'correction' || block.body.status !== 'known') return [];
    try {
      const row = JSON.parse(block.body.text) as Partial<PdfCorrectionPass>;
      if (typeof row.slotPage !== 'number' || typeof row.sha256 !== 'string' || typeof row.name !== 'string'
          || typeof row.size !== 'number' || typeof row.recordedAt !== 'string') return [];
      return [{
        slotPage: row.slotPage, name: row.name, mediaType: 'image/png', size: row.size,
        sha256: row.sha256, recordedAt: row.recordedAt, warped: row.warped === true,
        blackPassSha256: row.blackPassSha256 ?? source.originals[0]?.sha256 ?? '',
      }];
    } catch { return []; }
  });
}

type DiagnosticPage = Awaited<ReturnType<typeof readPdfDiagnosticPage>>;
type DiagnosticRaster = ReturnType<typeof pdfDiagnosticRasters>;
type DiagnosticStage = { readonly bbox: PixelBox; readonly slots: readonly PdfDiagnosticSlot[]; readonly verifyMarks: boolean };
const pageSideLimit = 1800;

const emptySlot = ({ slot: { index, number }, blackPixels }: PdfDiagnosticSlot) => ({
  result: blackPixels <= 8 ? ('blank' as const) : ('unknown' as const),
  question: { index, number, steps: [], audits: [] },
});

function decodeSteps(row: Record<string, unknown>, page: PaperProcessPage, slot: PdfDiagnosticSlot, bbox: PixelBox, hasRedInk: boolean) {
  const { index, number } = slot.slot;
  try {
    const question = paperProcessDecoders.question(row, page, {
      index,
      number,
      hasRedInk,
      toPixels: box => pagePixelBox(box, bbox),
      redOnlyAt: () => false,
    });
    const indices = new Map<number, number>();
    const steps = question.steps.filter(
      (s, i) => s.text && s.ink !== 'red' && pdfStepHasInk(slot, s.evidenceCropRef.bbox) && Boolean(indices.set(i, indices.size)),
    );
    const audits = question.audits.flatMap(a => (indices.has(a.step) ? [{ ...a, step: indices.get(a.step)! }] : []));
    return { ...question, steps, audits };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return emptySlot(slot).question;
  }
}

function decodePdfStage(value: unknown, page: PaperProcessPage, raster: DiagnosticRaster, stage: DiagnosticStage) {
  const { slots: rows } = captureObject(value);
  if (!Array.isArray(rows) || rows.length > stage.slots.length) throw new Error('PDF 视觉题位响应无效。');
  const keyed = Map.groupBy(rows.map(captureObject), row => row.slot);
  const parseMark = (raw: unknown) => {
    try {
      return pagePixelBox(paperBox(raw, 1000, 1000), stage.bbox);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return undefined;
    }
  };
  return stage.slots.map(slot => {
    const matches = keyed.get(slot.position) ?? [];
    const [row] = matches;
    if (slot.blackPixels <= 8 || matches.length !== 1 || !row) return emptySlot(slot);
    const hasRedInk = stage.verifyMarks && raster.redPixels > 0 && pdfMarkOwner(raster, slot.bbox) === slot.position;
    const question = decodeSteps(row, page, slot, stage.bbox, hasRedInk);
    const loss = stage.verifyMarks ? paperRedLoss(row.observedLoss, 1000, 1000) : undefined;
    const lossBox = loss && pagePixelBox(loss.bbox, stage.bbox);
    const markBox = stage.verifyMarks ? parseMark(row.annotationBox) : undefined;
    const verdict = markBox && pdfMarkOwner(raster, markBox) === slot.position ? row.result : undefined;
    const observedLoss =
      loss && lossBox && verdict !== 'correct' && pdfMarkOwner(raster, lossBox) === slot.position ? { ...loss, bbox: lossBox } : undefined;
    return {
      question,
      result:
        observedLoss || verdict === 'incorrect'
          ? ('incorrect' as const)
          : verdict === 'correct'
            ? ('correct' as const)
            : ('unknown' as const),
      ...(observedLoss ? { observedLoss } : {}),
    };
  });
}

function readPdfStageReceipt(value: unknown, page: PaperProcessPage) {
  if (!Array.isArray(value)) throw new Error('PDF 视觉回执无效。');
  return value.map(item => {
    const row = captureObject(item);
    const observedLoss = paperRedLoss(row.observedLoss, page.width, page.height);
    const result: PaperPageItem['result'] =
      row.result === 'correct' || row.result === 'incorrect' || row.result === 'blank' ? row.result : 'unknown';
    return { result, question: paperProcessQuestion(row.question, page), ...(observedLoss ? { observedLoss } : {}) };
  });
}

function pdfClassifiedItems(raster: DiagnosticRaster, results: ReturnType<typeof readPdfStageReceipt>) {
  const groups = new Map<number, { bbox: PixelBox; results: PaperPageItem['result'][] }>();
  for (const [i, { slot, bbox }] of raster.slots.entries()) {
    const group = groups.get(slot.index);
    const result = results[i]?.result ?? 'unknown';
    if (group) {
      group.bbox = enclosePdfBoxes(group.bbox, bbox);
      group.results.push(result);
    } else groups.set(slot.index, { bbox, results: [result] });
  }
  return [...groups].map(([index, { bbox, results }]): PaperPageItem => ({
    index, bbox, number: String(index),
    result: results.includes('incorrect') ? 'incorrect'
      : results.every(r => r === 'blank') ? 'blank'
      : results.every(r => r === 'correct') ? 'correct' : 'unknown',
  }));
}

const diagnosticSnapshotKey = ({ fact, issuingSource, issuance, run, original, process, issue }: DiagnosticPage) =>
  k.canonicalJsonString({
    run: [run.ref.id, run.accessEpoch], receipt: [fact.ref.id, fact.ref.rev, fact.accessEpoch],
    issuance: [issuance.ref.id, issuance.ref.rev, issuance.accessEpoch],
    issuingSource: [issuingSource.ref.id, issuingSource.ref.rev, issuingSource.accessEpoch],
    page: process.page, sha256: original.sha256, layoutHash: issue.pdfSnapshot?.layoutHash ?? null,
  });

type DiagnosticRequest = ReturnType<typeof pdfDiagnosticRequest>;
type DiagnosticResult = Awaited<ReturnType<typeof diagnosePdfReturnPage>>;

async function pdfFingerprint(tx: ReadTransaction, basis: DiagnosticPage, target: VisionTarget | null) {
  return stableId('pdf-diagnostic', diagnosticSnapshotKey(basis), await deletionWatermark(tx), target ? routeKey(target) : '');
}

const boundedVisionFetch: typeof fetch = (input, init) => {
  const href = input instanceof Request ? input.url : input;
  const { signal: outer, ...requestInit } = init ?? {};
  return withBoundedFetch(href, {
    ...requestInit, redirect: 'error', timeoutMs: 90_000, ...(outer ? { signal: outer } : {}),
  }, async (response, signal) => {
    const bytes = response.body
      ? await readBoundedBytes(response, 16 * 1024 * 1024, () => new Error('Vision response too large'), signal)
      : undefined;
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    return new Response(bytes, { status: response.status, statusText: response.statusText, headers });
  });
};

async function diagnosePdfReturnPage(
  db: Db, ref: WorkRef, open: (tx: ReadTransaction) => Promise<DiagnosticPage>, confirm: () => Promise<void>,
  target: VisionTarget | null, requested: Tick, signal: AbortSignal, replayOnly: boolean, stagePrefix: string,
) {
  const host = studioHost(db);
  const { basis, watermark } = await host.snapshot(async tx => {
    const basis = await open(tx);
    if (!basis.pdfReturn.diagnostic && (await k.listEffectLabels(tx, 'session', basis.fact.ref.id)).has('pdf-process-vision-v1')) {
      throw new RequestError(409, '这页有旧版诊断发送记录，无法确认是否可以安全重试。', 'pdf_diagnostic_outcome_unknown');
    }
    return { basis, watermark: await deletionWatermark(tx) };
  });
  const { fact, issuance, issue, run, original, process, pdfReturn } = basis;
  const [manifest, clean] = [issue.pdfSnapshot, issue.cleanPdf];
  if (!manifest || !clean) throw new RequestError(409, '缺少冻结的原版 PDF。');
  const cleanBytes = Buffer.from(clean.data, 'base64');
  if (digest(cleanBytes) !== clean.sha256) throw new RequestError(409, '冻结的原版 PDF 摘要不匹配。');
  const frozen = diagnosticSnapshotKey(basis);
  const authorize = async (tx: ReadTransaction) => {
    await open(tx);
  };
  const objects = openIntakeObjects(db);
  const originalBytes = await objects.read(fact.ref.id, original);
  if (pdfReturn.warped && (await paperImageIsBlurry(originalBytes, process)))
    throw new RequestError(422, '原页过于模糊，请重新拍摄。', 'pdf_diagnostic_blurred');
  const template = { bytes: cleanBytes, attemptId: run.ref.id, pageLayoutManifest: manifest };
  const anchor = {
    issuanceId: issuance.ref.id, page: process.page, attemptId: run.ref.id,
    paperRev: manifest.paperRev, layoutHash: manifest.layoutHash,
  };
  const rasters = await readPdfReturnRasters({ template, anchor, original: originalBytes, signal });
  let raster = pdfDiagnosticRasters({ ...rasters, photo: pdfReturn.warped, protocol });
  const corr = readPdfCorrectionPasses(basis.source).at(-1);
  if (corr) {
    const corrBytes = await objects.readPage(fact.ref.id, corr.slotPage, corr);
    const corrRasters = await readPdfReturnRasters({ template, anchor, original: corrBytes, signal });
    const { red, redPixels } = protocol.subtract({
      clean: corrRasters.clean, returned: corrRasters.returned, bbox: raster.bbox, slotKind: 'answer', photo: corr.warped,
    });
    raster = { ...raster, annotation: { width: raster.annotation.width, height: raster.annotation.height, data: red }, redPixels };
  }
  const hotspots = summarizeStrokeHotspots(pdfReturn.strokeTrace, basis.sheet.slots, basis.sheet);
  const fullStage: DiagnosticStage = { bbox: raster.bbox, slots: raster.slots, verifyMarks: true };
  let coarse: ReturnType<typeof readPdfStageReceipt>;
  let items: PaperPageItem[];
  const refined = new Map<number, DiagnosticPage['process']['questions'][number]>();

  if (raster.slots.some(slot => slot.blackPixels > 8)) {
    if (!target) throw new RequestError(409, '请先在设置中配置视觉模型。');
    // Only explicit new generations may advance past a previously recorded empty reply.
    const receipts = await host.snapshot(tx => k.listEffectRows(tx, {
      ownerKind: 'session', ownerId: fact.ref.id, label: pdfVisionLabel, state: 'done',
    }));
    const empty = new Set(receipts.filter(row => row.endedTick && BigInt(row.endedTick) < BigInt(requested)
      && k.isRecord(row.result) && row.result.kind === 'empty').map(row => row.stepKey));
    const recognize = async (image: PaperImage, stage: DiagnosticStage, red?: Buffer) => {
      const [left, top, right, bottom] = stage.bbox;
      const slots = stage.slots.map(({ slot, position, bbox: [l, t, r, b] }) => ({
        slot: position, number: slot.number,
        bbox: [
          Math.floor(((l - left) * 1000) / (right - left)), Math.floor(((t - top) * 1000) / (bottom - top)),
          Math.ceil(((r - left) * 1000) / (right - left)), Math.ceil(((b - top) * 1000) / (bottom - top)),
        ] as const,
      }));
      const stageHotspots = hotspots.filter(h =>
        stage.slots.some(s => s.slot.slotId === h.slotId && (!h.itemId || h.itemId === s.slot.itemId)),
      );
      const baseStep = stableId('pdf-process-stage', issuance.ref.id, stage.verifyMarks ? 'page' : String(stage.slots[0]?.slot.index));
      const input = {
        frozen, bbox: stage.bbox, slots, imageSha256: digest(Buffer.from(image.data, 'base64')),
        redSha256: red ? digest(red) : null, ...(stageHotspots.length ? { strokeHotspots: stageHotspots } : {}),
      } as unknown as k.Json;
      signal.throwIfAborted();
      let stepKey = stagePrefix + baseStep;
      for (let i = 1; i <= empty.size && empty.has(stepKey); i++) {
        stepKey = stagePrefix + stableId('pdf-process-empty-retry', baseStep, String(i));
      }
      // Terminal failure handling may publish a saved result, never start another vision stage.
      if (replayOnly && !receipts.some(r => r.stepKey === stepKey)) {
        throw new RequestError(409, '本页还有未完成的识别步骤，请重试。');
      }
      const effect = await runPdfVisionStage(
        db, ref, fact.ref.id, stepKey, input, authorize,
        async (send, checkDispatch) => {
          const output = await readPdfProcessVision(image, {
            slots, stage: stage.verifyMarks ? 'page' : 'question', visionConfig: target.config,
            ...(red ? { annotationUrl: `data:image/png;base64,${red.toString('base64')}` } : {}),
            ...(stageHotspots.length ? { strokeHotspots: stageHotspots } : {}),
            parse: value => decodePdfStage(value, process, raster, stage) as unknown as k.Json,
            ...authorizedFetchChannel(host, async tx => {
              await checkDispatch(tx);
              await authorize(tx);
            }, signal, send, confirm),
          });
          if (output.kind === 'empty') return { kind: 'empty' };
          const { output: rows, usage } = output.result;
          return {
            kind: 'read', rows,
            trace: {
              route: target.route, model: target.config.model, durationMs: usage.durationMs,
              inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null,
            },
          };
        },
      );
      if (effect.kind === 'done' && k.isRecord(effect.result)) {
        if (effect.result.kind === 'read' && 'rows' in effect.result) {
          await confirm();
          return readPdfStageReceipt(effect.result.rows, process);
        }
        if (effect.result.kind === 'empty')
          throw new RequestError(409, '视觉模型返回了空响应。请再次点击「分析本页笔迹」重试。', 'pdf_diagnostic_empty');
      }
      throw new RequestError(409, '这次视觉请求的结果尚未确认。', 'pdf_diagnostic_outcome_unknown');
    };
    const [preview, red] = await Promise.all([
      pdfRasterPng(raster.answer, pageSideLimit),
      raster.redPixels > 0 ? pdfRasterPng(raster.annotation, pageSideLimit) : undefined,
    ]);
    coarse = await recognize({ mediaType: 'image/png', data: preview.toString('base64') }, fullStage, red);
    items = pdfClassifiedItems(raster, coarse);
    const wrong = items.filter(item => item.result === 'incorrect').slice(0, 3);
    if (wrong.length) {
      const pageBytes = await pdfRasterPng(raster.answer);
      const maskedPage = { mediaType: 'image/png', bytes: pageBytes, sha256: digest(pageBytes) };
      for (const item of wrong) {
        const slots = raster.slots.filter(slot => slot.slot.index === item.index);
        const image = await resolvePaperCrop(maskedPage, { bbox: item.bbox, sha256: maskedPage.sha256 });
        if (!image) continue;
        const rows = await recognize(image, { bbox: item.bbox, slots, verifyMarks: false });
        for (const [i, slot] of slots.entries()) {
          const fine = rows[i]?.question;
          const initial = coarse[slot.position - 1]?.question;
          if (fine?.steps.length && initial) refined.set(slot.position, refinePdfSteps(initial, fine));
        }
      }
    }
  } else {
    coarse = raster.slots.map(emptySlot);
    items = pdfClassifiedItems(raster, coarse);
  }
  const diagnostic = raster.slots.map(({ slot: { itemId, slotId, index, number }, position }, i) => ({
    itemId, slotId, question: refined.get(position) ?? coarse[i]?.question ?? { index, number, steps: [], audits: [] },
    ...(coarse[i]?.observedLoss ? { observedLoss: coarse[i]!.observedLoss } : {}),
  }));
  return { basis, watermark, diagnostic, items, authorize };
}
