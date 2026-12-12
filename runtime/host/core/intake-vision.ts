import type { rasterizeIntakePdf } from '@mangekyo/executor-document-extraction/local';
import { digest } from '@mangekyo/executor-document-extraction/original';
import {
  collectVisionOcrTelemetry, extractMultiPagePaperWithVisionOrFallback, isWeakVisionModel, mapVisionPageOutcomes,
  prepareVisionPdfPages, visionOcrEffectRecords,
  type LocalExtractionResult, type VisionLlmConfig, type VisionOcrCallTelemetry,
} from '@mangekyo/executor-document-extraction/vision-ocr';
import { pagePixelBox } from '@mangekyo/executor-document-extraction/paper-extraction';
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
  completeMultiPageVisionExtraction, completeVisionIntakeCommand, failedVisionExtraction, fallbackVisionExtraction,
  intakeTextLimit, maxIntakePhotoPages, planMultiPageVisionWork, type IntakeExtraction,
} from '@mangekyo/module-capture/views/intake-document';
import {
  buildVisionPaperOcrPrompt, inferSchoolPulseMetadataFromText, normalizeSchoolPulseMeta, parseStructuredPaperOcr,
  validateStructuredPaperDrafts, visionIntakeDeriver, visionIntakeRoute, visionIntakeSlot, visionPaperDraftsVersion,
  type StructuredPaperOcr,
} from '@mangekyo/module-capture/views/vision-paper-ocr';
import { RequestError } from './endpoint-kit.ts';
import type { studioHost } from './identity.ts';
import {
  completeIntakeWorkCommand, enqueueIntakeWork, readPendingIntakeWork, runPendingIntakeWork,
  sameIntakeWorkSnapshot, StoppedIntakeWork,
} from './intake-lifecycle.ts';
import { loadSettings, readWorkspaceAccess, workspaceGrantRevision } from './settings.ts';

export { visionIntakeRoute, visionIntakeSlot, type VisionOcrCallTelemetry };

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

export type VisionTarget = { config: VisionLlmConfig; route: string; grant: string };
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
    const explicit = s.capabilities?.source === 'manual' || s.capabilities?.source === 'endpoint';
    if (explicit && s.capabilities?.supportsVision === false) continue;
    if ((explicit && s.capabilities?.supportsVision === true) || !isWeakVisionModel(s.model)) {
      return {
        route: task, grant: JSON.stringify([profile.id, profile.credentialRevision, grant]),
        config: {
          baseUrl: s.baseUrl, model: s.model, ...(s.apiKey && { apiKey: s.apiKey }),
          ...(s.protocol && { protocol: s.protocol }), ...(explicit && s.capabilities && { capabilities: s.capabilities }),
        },
      };
    }
  }
  return null;
}

export const resolveVisionIntakeConfig = async (): Promise<VisionLlmConfig | null> => (await resolveVisionIntakeTarget())?.config ?? null;
export const enqueueVisionIntake = (tx: DbTransaction, tick: Tick, intakeId: string) =>
  enqueueIntakeWork(tx, tick, visionIntakeSlot, visionIntakeDeriver, intakeId);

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
  ref: WorkRef, input: VisionIntakeInput, extraction: IntakeExtraction, telemetry?: readonly VisionOcrCallTelemetry[],
) =>
  completeIntakeWorkCommand(db, runtime, hooks, ref, input, extraction, {
    slotType: visionIntakeSlot, commandType: completeVisionIntakeCommand, stableTag: 'intake-vision-result',
    authorize: tx => authorizeVisionIntake(tx, ref, input),
    afterChanged: async (tx, tick) => {
      for (const record of visionOcrEffectRecords(input.material.ref.id, input.document.ref.rev, ref, telemetry ?? [])) {
        await recordCompletedEffect(tx, tick, record);
      }
    },
  });

export function guardedVisionFetch(
  host: Pick<ReturnType<typeof studioHost>, 'startLockedEffect'>, authorize: (tx: DbTransaction) => Promise<void>,
  signal: AbortSignal, stopped: AbortController, send: typeof fetch = fetch,
): typeof fetch {
  return (input, init) =>
    host.startLockedEffect(async tx => {
      try {
        await authorize(tx);
      } catch (error) {
        stopped.abort(error);
        throw error;
      }
      signal.throwIfAborted();
      init?.signal?.throwIfAborted();
      const started = send(input, init);
      void started.catch(() => undefined);
      return { started };
    }, ({ started }) => started);
}

export function openVisionIntakeWork(
  db: Db,
  intake: {
    originalPage(materialId: string, page: number): Promise<{ original: { name: string; mediaType: string }; bytes: Buffer }>;
    completeVision(
      ref: WorkRef, input: VisionIntakeInput, extraction: IntakeExtraction, telemetry?: readonly VisionOcrCallTelemetry[],
    ): Promise<void>;
  },
  deps: {
    resolveVisionConfig?: () => VisionLlmConfig | null | Promise<VisionLlmConfig | null>;
    fetch?: typeof fetch; rasterizePdf?: typeof rasterizeIntakePdf;
    fallbackExtractLocal?: (kind: string, path: string, bytes: Buffer, limit: number) => Promise<LocalExtractionResult>;
  } = {},
) {
  return {
    execute: (ref: WorkRef, terminalFailure = false, requestSignal?: AbortSignal) =>
      runPendingIntakeWork(
        db, ref, tx => readPendingVisionIntake(tx, ref), error => error instanceof RequestError,
        async ({ frozen, host, finish }) => {
          const stopped = new AbortController();
          const signal = requestSignal ? AbortSignal.any([requestSignal, stopped.signal]) : stopped.signal;
          const fetchPage = guardedVisionFetch(host, tx => authorizeVisionIntake(tx, ref, frozen), signal, stopped, deps.fetch);
          const publish = async (extraction: IntakeExtraction, telemetry?: readonly VisionOcrCallTelemetry[]) => {
            signal.throwIfAborted();
            await intake.completeVision(ref, frozen, extraction, telemetry);
            await finish();
          };
          const pdf = frozen.value.original.mediaType === 'application/pdf';
          const plan = planMultiPageVisionWork(frozen.value);
          const rawProcess = frozen.value.extraction.paperProcess ?? [];
          const process = pdf ? [] : rawProcess.filter(p => !plan.pagesToRun.some(r => r.page === p.page));
          const withProcess = (value: IntakeExtraction): IntakeExtraction => (process.length ? { ...value, paperProcess: process } : value);
          const failPending = (reason: string) =>
            pdf || !plan.preservedPages.length
              ? failedVisionExtraction(reason, 'vision_llm', plan.totalPages > 1 ? plan.totalPages : undefined)
              : completeMultiPageVisionExtraction(
                  [
                    ...plan.preservedPages,
                    ...plan.pagesToRun.map(({ page }) => ({
                      page, kind: 'vision_fallback' as const, fallbackReason: reason,
                      local: { status: 'failed' as const, text: '', error: reason, warnings: [], pages: 1, truncated: false },
                    })),
                  ],
                  { titleHint: frozen.value.title },
                );
          if (terminalFailure) return publish(withProcess(failPending('视觉识别未能在规定时间内完成。')));
          if (!plan.pagesToRun.length) {
            return publish(withProcess(completeMultiPageVisionExtraction(plan.preservedPages, { titleHint: frozen.value.title })));
          }
          const pageInputs: {
            page: number; bytes: Buffer; name: string; sha256: string; mediaType: string; originalSha256?: string;
          }[] = [];
          for (const entry of plan.pagesToRun) {
            const result = await intake.originalPage(frozen.material.ref.id, entry.page).catch(() => null);
            if (!result || digest(result.bytes) !== entry.sha256) return publish(withProcess(failPending(`第 ${entry.page} 页原件无法读取。`)));
            if (pdf) {
              const prepared = await prepareVisionPdfPages(result.bytes, entry.name, maxIntakePhotoPages, intakeTextLimit, signal, deps);
              if (prepared.kind === 'fallback') return publish(fallbackVisionExtraction(prepared.local, prepared.reason));
              pageInputs.push(
                ...prepared.pages.map(r => ({ ...r, sha256: digest(r.bytes), mediaType: 'image/png', originalSha256: entry.sha256 })),
              );
            } else pageInputs.push({ ...entry, bytes: result.bytes });
          }
          const resolved = deps.resolveVisionConfig
            ? { config: await deps.resolveVisionConfig(), route: 'custom' } : await resolveVisionIntakeTarget();
          const [visionConfig, totalPages] = [resolved?.config ?? null, pdf ? pageInputs.length : plan.totalPages];
          const prompt = frozen.value.blindDrop ? blindDropOcrPrompt : buildVisionPaperOcrPrompt;
          const scanned = await extractMultiPagePaperWithVisionOrFallback({
            pages: pageInputs.map(p => {
              const opts = { filename: p.name, titleHint: frozen.value.title, pageNumber: p.page, totalPages };
              const { systemPrompt, userPrompt } = prompt(opts);
              return { page: p.page, bytes: p.bytes, systemPrompt, userPrompt: `${userPrompt}\n${paperPageProcessInstructions}` };
            }),
            textLimit: intakeTextLimit, visionConfig, signal, fetch: fetchPage, checkPaperBlur: true,
            parseStructuredOutput: raw => {
              const value: unknown = JSON.parse(raw);
              const parsed = frozen.value.blindDrop ? parseBlindDropOcr(value) : { ocr: parseStructuredPaperOcr(value), regions: [] };
              return { ...parsed, process: value };
            },
            ...(deps.fallbackExtractLocal && { fallbackExtractLocal: deps.fallbackExtractLocal }),
          });
          const outcomes = [];
          for (const { page, outcome } of scanned.pages) {
            const source = pageInputs.find(entry => entry.page === page);
            if (!source) throw new StoppedIntakeWork();
            const { originalSha256, sha256 } = source;
            const norm = outcome.normalized;
            const dimensions = norm?.originalWidth && norm.originalHeight
              ? { page, width: norm.originalWidth, height: norm.originalHeight } : undefined;
            const provenance = originalSha256 ? { originalSha256 } : {};
            if (outcome.kind === 'vision_fallback') {
              if (outcome.blurred && dimensions) process.push({ ...dimensions, ...provenance, sha256, state: 'blurred', questions: [] });
              outcomes.push({ page, outcome });
              continue;
            }
            const parsed = bindBlindDropDiagramCrops(
              outcome.parsed, { page, sha256: originalSha256 ?? sha256, ...(originalSha256 ? { rasterSha256: sha256 } : {}) },
              outcome.normalized.originalOrientation,
            );
            outcomes.push({ page, outcome: { ...outcome, parsed } });
            if (!dimensions || !visionConfig) continue;
            const items = paperProcessDecoders.pageItems(outcome.parsed.process, {
              ...dimensions,
              toPixels: box => {
                const encoded = diagramBoxInEncodedPage(box, outcome.normalized.originalOrientation);
                return pagePixelBox(encoded, [0, 0, dimensions.width, dimensions.height]);
              },
            });
            try {
              const refined = await refineIntakePaperProcess(source, dimensions, {
                items, visionConfig, signal, fetch: fetchPage, question: paperProcessDecoders.question,
              });
              process.push({ ...refined, ...provenance });
            } catch (error) {
              signal.throwIfAborted();
              if (!(error instanceof Error)) throw error;
            }
          }
          const { pageExtractions, ...rawMerged } = completeMultiPageVisionExtraction(
            [...plan.preservedPages, ...mapVisionPageOutcomes(outcomes)], { titleHint: frozen.value.title },
          );
          const merged = attachSchoolPulse(
            rawMerged, outcomes.flatMap(o => (o.outcome.kind === 'vision_llm' ? [o.outcome.parsed] : [])), frozen.value.title,
          );
          const payload = pdf
            ? { ...merged, pages: totalPages } : { ...merged, ...(pageExtractions === undefined ? {} : { pageExtractions }) };
          const telemetryMeta = { totalPages, route: resolved?.route ?? 'custom', requestedModel: visionConfig?.model ?? '' };
          await publish(withProcess(payload), collectVisionOcrTelemetry(outcomes, telemetryMeta));
        },
      ),
  };
}
