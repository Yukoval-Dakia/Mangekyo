import {
  collectVisionOcrTelemetry, extractMultiPagePaperWithVisionOrFallback, isWeakVisionModel, mapVisionPageOutcomes, prepareVisionPdfPages,
  readVisionLlmConfigFromEnv, visionOcrEffectRecords, type LocalExtractionResult, type VisionLlmConfig, type VisionOcrCallTelemetry,
} from '@mangekyo/executor-document-extraction/vision-ocr';
import type { rasterizeIntakePdf } from '@mangekyo/executor-document-extraction/local';
import type { CrossModuleWrites } from '../../kernel/src/commands/contracts.ts';
import type { CommandHooks, Db, DbTransaction, ReadTransaction, Tick } from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { recordCompletedEffect, type WorkRef } from '../../kernel/src/work/index.ts';
import {
  completeMultiPageVisionExtraction, completeVisionIntakeCommand, failedVisionExtraction,
  fallbackVisionExtraction, intakeDocumentPages, intakeTextLimit, maxIntakePhotoPages, planMultiPageVisionWork, type IntakeExtraction,
} from '../../modules/capture/intake-values.ts';
import { buildVisionPaperOcrPrompt, parseStructuredPaperOcr, visionIntakeDeriver, visionIntakeRoute, visionIntakeSlot } from '../../modules/capture/vision-paper-ocr.ts';
import { RequestError } from './endpoint-kit.ts';
import {
  completeIntakeWorkCommand, enqueueIntakeWork, readPendingIntakeWork,
  runPendingIntakeWork, sameIntakeWorkSnapshot, StoppedIntakeWork,
} from './intake-lifecycle.ts';
import { loadSettings } from './settings.ts';

export { visionIntakeRoute, visionIntakeSlot, type VisionOcrCallTelemetry };

export async function resolveVisionIntakeTarget(): Promise<{ config: VisionLlmConfig; route: string } | null> {
  const fromEnv = readVisionLlmConfigFromEnv();
  if (fromEnv) return { config: fromEnv, route: 'env' };
  for (const task of ['vision', 'preparation', 'companion'] as const) {
    const s = await loadSettings(task).catch(() => null);
    const explicitVision = s?.capabilities?.source === 'manual' || s?.capabilities?.source === 'endpoint';
    if (s?.baseUrl && s.model && ((explicitVision && s.capabilities?.supportsVision === true) || !isWeakVisionModel(s.model))) {
      return {
        config: {
          baseUrl: s.baseUrl,
          ...(s.apiKey && { apiKey: s.apiKey }),
          ...(s.protocol && { protocol: s.protocol }),
          model: s.model,
        },
        route: task,
      };
    }
  }
  return null;
}

export const resolveVisionIntakeConfig = async (): Promise<VisionLlmConfig | null> => (await resolveVisionIntakeTarget())?.config ?? null;
export const enqueueVisionIntake = (tx: DbTransaction, tick: Tick, intakeId: string) =>
  enqueueIntakeWork(tx, tick, visionIntakeSlot, visionIntakeDeriver, intakeId);
const visionInput = (tx: ReadTransaction, ref: WorkRef) => readPendingIntakeWork(tx, ref, visionIntakeSlot, visionIntakeDeriver, 'vision_llm');
export type VisionIntakeInput = NonNullable<Awaited<ReturnType<typeof visionInput>>>;

export const completeVisionIntake = (
  db: Db, runtime: { modules: LoadedModule[]; crossModuleWrites: CrossModuleWrites }, hooks: CommandHooks,
  ref: WorkRef, input: VisionIntakeInput, extraction: IntakeExtraction, telemetry?: readonly VisionOcrCallTelemetry[],
) => completeIntakeWorkCommand(db, runtime, hooks, ref, input, extraction, {
  slotType: visionIntakeSlot, commandType: completeVisionIntakeCommand, stableTag: 'intake-vision-result',
  afterChanged: async (tx, tick) => {
    for (const record of visionOcrEffectRecords(input.material.ref.id, input.document.ref.rev, ref, telemetry ?? []))
      await recordCompletedEffect(tx, tick, record);
  },
});

export function openVisionIntakeWork(db: Db, intake: {
  cloudOriginal(materialId: string, sha256: string): Promise<Buffer>;
  originalPage(materialId: string, page: number): Promise<{ original: { name: string; mediaType: string }; bytes: Buffer }>;
  completeVision(ref: WorkRef, input: VisionIntakeInput, extraction: IntakeExtraction, telemetry?: readonly VisionOcrCallTelemetry[]): Promise<void>;
}, deps: {
  resolveVisionConfig?: () => VisionLlmConfig | null | Promise<VisionLlmConfig | null>; fetch?: typeof fetch;
  rasterizePdf?: typeof rasterizeIntakePdf;
  fallbackExtractLocal?: (kind: string, path: string, bytes: Buffer, limit: number) => Promise<LocalExtractionResult>;
} = {}) {
  return {
    execute: (ref: WorkRef, terminalFailure = false, signal?: AbortSignal) =>
      runPendingIntakeWork(db, ref, tx => visionInput(tx, ref), error => error instanceof RequestError, async ({ frozen, host, finish }) => {
        const unchanged = async (tx: ReadTransaction) => { if (!sameIntakeWorkSnapshot(await visionInput(tx, ref), frozen, true)) throw new StoppedIntakeWork(); };
        const publish = async (extraction: IntakeExtraction, telemetry?: readonly VisionOcrCallTelemetry[]) => {
          await intake.completeVision(ref, frozen, extraction, telemetry);
          await finish();
        };
        const pdf = frozen.value.original.mediaType === 'application/pdf';
        const plan = planMultiPageVisionWork(frozen.value);
        const failPending = (reason: string) => pdf || !plan.preservedPages.length
          ? failedVisionExtraction(reason, 'vision_llm', plan.totalPages > 1 ? plan.totalPages : undefined)
          : completeMultiPageVisionExtraction([...plan.preservedPages, ...plan.pagesToRun.map(({ page }) => ({
              page, kind: 'vision_fallback' as const, fallbackReason: reason,
              local: { status: 'failed' as const, text: '', error: reason, warnings: [], pages: 1, truncated: false },
            }))], { titleHint: frozen.value.title });
        if (terminalFailure) return publish(failPending('视觉识别未能在规定时间内完成。'));
        if (!plan.pagesToRun.length) return publish(completeMultiPageVisionExtraction(plan.preservedPages, { titleHint: frozen.value.title }));
        const allPages = intakeDocumentPages(frozen.value);
        const pageInputs: { page: number; bytes: Buffer; name: string }[] = [];
        for (const { page } of plan.pagesToRun) {
          const entry = allPages.find(item => item.page === page);
          if (!entry) return publish(failPending(`第 ${page} 页原件缺少元数据。`));
          const result = await intake.originalPage(frozen.material.ref.id, page).catch(() => null);
          if (!result || result.bytes === null) return publish(failPending(`第 ${page} 页原件无法读取。`));
          if (pdf) {
            const prepared = await prepareVisionPdfPages(result.bytes, entry.name, maxIntakePhotoPages, intakeTextLimit, signal, deps);
            if (prepared.kind === 'fallback') return publish(fallbackVisionExtraction(prepared.local, prepared.reason));
            pageInputs.push(...prepared.pages);
          } else pageInputs.push({ page, bytes: result.bytes, name: entry.name });
        }
        await host.snapshot(unchanged);
        const resolved = deps.resolveVisionConfig ? { config: await deps.resolveVisionConfig(), route: 'custom' } : await resolveVisionIntakeTarget();
        const visionConfig = resolved?.config ?? null;
        const totalPages = pdf ? pageInputs.length : plan.totalPages;
        const outcomes = await extractMultiPagePaperWithVisionOrFallback({
          pages: pageInputs.map(p => ({
            page: p.page, bytes: p.bytes,
            ...buildVisionPaperOcrPrompt({ filename: p.name, titleHint: frozen.value.title, pageNumber: p.page, totalPages }),
          })),
          textLimit: intakeTextLimit, visionConfig, signal, parseStructuredOutput: parseStructuredPaperOcr,
          ...(deps.fetch && { fetch: deps.fetch }), ...(deps.fallbackExtractLocal && { fallbackExtractLocal: deps.fallbackExtractLocal }),
        });
        await host.snapshot(unchanged);
        const { pageExtractions, ...merged } = completeMultiPageVisionExtraction([...plan.preservedPages, ...mapVisionPageOutcomes(outcomes.pages)],
          { titleHint: frozen.value.title });
        await publish(pdf ? merged : { ...merged, ...(pageExtractions === undefined ? {} : { pageExtractions }) },
          collectVisionOcrTelemetry(outcomes.pages, { totalPages, route: resolved?.route ?? 'custom', requestedModel: visionConfig?.model ?? '' }));
      }),
  };
}
