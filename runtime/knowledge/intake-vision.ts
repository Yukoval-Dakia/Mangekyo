import {
  collectVisionOcrTelemetry, extractMultiPagePaperWithVisionOrFallback, mapVisionPageOutcomes, prepareVisionPdfPages,
  type LocalExtractionResult, type VisionLlmConfig, type VisionOcrCallTelemetry,
} from '@mangekyo/executor-document-extraction/vision-ocr';
import type { rasterizeIntakePdf } from '@mangekyo/executor-document-extraction/local';
import { digest } from '@mangekyo/executor-document-extraction/original';
import type { Db } from '../../kernel/src/host-api.ts';
import type { WorkRef } from '../../kernel/src/work/index.ts';
import {
  completeMultiPageVisionExtraction, failedVisionExtraction,
  fallbackVisionExtraction, intakeTextLimit, maxIntakePhotoPages, planMultiPageVisionWork, type IntakeExtraction,
} from '../../modules/capture/intake-values.ts';
import { buildVisionPaperOcrPrompt, parseStructuredPaperOcr } from '../../modules/capture/vision-paper-ocr.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { runPendingIntakeWork, StoppedIntakeWork } from '../host-core/intake-lifecycle.ts';
import { guardedVisionFetch, authorizeVisionIntake, readPendingVisionIntake, resolveVisionIntakeTarget, type VisionIntakeInput } from '../host-core/intake-vision.ts';
import { paperPageProcessInstructions, refineIntakePaperProcess } from '../../executors/document-extraction/paper-process-vision.ts';
import { pagePixelBox } from '../../executors/document-extraction/paper-extraction.ts';
import { paperProcessDecoders } from '../../modules/capture/paper-process-decode.ts';
import { diagramBoxInEncodedPage } from '../../modules/capture/diagram-crop.ts';
import { bindBlindDropDiagramCrops, blindDropOcrPrompt, parseBlindDropOcr } from '../../modules/capture/blind-drop.ts';

export function openVisionIntakeWork(db: Db, intake: {
  originalPage(materialId: string, page: number): Promise<{ original: { name: string; mediaType: string }; bytes: Buffer }>;
  completeVision(ref: WorkRef, input: VisionIntakeInput, extraction: IntakeExtraction, telemetry?: readonly VisionOcrCallTelemetry[]): Promise<void>;
}, deps: {
  resolveVisionConfig?: () => VisionLlmConfig | null | Promise<VisionLlmConfig | null>; fetch?: typeof fetch;
  rasterizePdf?: typeof rasterizeIntakePdf;
  fallbackExtractLocal?: (kind: string, path: string, bytes: Buffer, limit: number) => Promise<LocalExtractionResult>;
} = {}) {
  return {
    execute: (ref: WorkRef, terminalFailure = false, requestSignal?: AbortSignal) =>
      runPendingIntakeWork(db, ref, tx => readPendingVisionIntake(tx, ref), error => error instanceof RequestError, async ({ frozen, host, finish }) => {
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
        const process = pdf ? [] : (frozen.value.extraction.paperProcess ?? []).filter(page => !plan.pagesToRun.some(run => run.page === page.page));
        const withProcess = (value: IntakeExtraction): IntakeExtraction =>
          process.length ? { ...value, paperProcess: process } : value;
        const failPending = (reason: string) => pdf || !plan.preservedPages.length
          ? failedVisionExtraction(reason, 'vision_llm', plan.totalPages > 1 ? plan.totalPages : undefined)
          : completeMultiPageVisionExtraction([...plan.preservedPages, ...plan.pagesToRun.map(({ page }) => ({
              page, kind: 'vision_fallback' as const, fallbackReason: reason,
              local: { status: 'failed' as const, text: '', error: reason, warnings: [], pages: 1, truncated: false },
            }))], { titleHint: frozen.value.title });
        if (terminalFailure) return publish(withProcess(failPending('视觉识别未能在规定时间内完成。')));
        if (!plan.pagesToRun.length) return publish(withProcess(completeMultiPageVisionExtraction(plan.preservedPages, { titleHint: frozen.value.title })));
        const pageInputs: { page: number; bytes: Buffer; name: string; sha256: string; mediaType: string; originalSha256?: string }[] = [];
        for (const entry of plan.pagesToRun) {
          const { page } = entry;
          const result = await intake.originalPage(frozen.material.ref.id, page).catch(() => null);
          if (!result || digest(result.bytes) !== entry.sha256) return publish(withProcess(failPending(`第 ${page} 页原件无法读取。`)));
          if (pdf) {
            const prepared = await prepareVisionPdfPages(result.bytes, entry.name, maxIntakePhotoPages, intakeTextLimit, signal, deps);
            if (prepared.kind === 'fallback') return publish(fallbackVisionExtraction(prepared.local, prepared.reason));
            pageInputs.push(...prepared.pages.map(raster => ({ ...raster, sha256: digest(raster.bytes),
              mediaType: 'image/png', originalSha256: entry.sha256 })));
          } else pageInputs.push({ ...entry, bytes: result.bytes });
        }
        const resolved = deps.resolveVisionConfig ? { config: await deps.resolveVisionConfig(), route: 'custom' } : await resolveVisionIntakeTarget();
        const visionConfig = resolved?.config ?? null;
        const totalPages = pdf ? pageInputs.length : plan.totalPages;
        const prompt = frozen.value.blindDrop ? blindDropOcrPrompt : buildVisionPaperOcrPrompt;
        const scanned = await extractMultiPagePaperWithVisionOrFallback({
          pages: pageInputs.map(p => {
            const { systemPrompt, userPrompt } = prompt({ filename: p.name, titleHint: frozen.value.title, pageNumber: p.page, totalPages });
            return { page: p.page, bytes: p.bytes, systemPrompt, userPrompt: `${userPrompt}\n${paperPageProcessInstructions}` };
          }),
          textLimit: intakeTextLimit, visionConfig, signal, fetch: fetchPage, checkPaperBlur: true,
          parseStructuredOutput: raw => {
            const value: unknown = JSON.parse(raw);
            const recognized = frozen.value.blindDrop ? parseBlindDropOcr(value) : { ocr: parseStructuredPaperOcr(value), regions: [] };
            return { ...recognized, process: value };
          },
          ...(deps.fallbackExtractLocal && { fallbackExtractLocal: deps.fallbackExtractLocal }),
        });
        const outcomes = [];
        for (const { page, outcome } of scanned.pages) {
          const source = pageInputs.find(entry => entry.page === page);
          if (!source) throw new StoppedIntakeWork();
          const { originalSha256, sha256 } = source;
          const normalized = outcome.normalized;
          const dimensions = normalized?.originalWidth && normalized.originalHeight
            ? { page, width: normalized.originalWidth, height: normalized.originalHeight } : undefined;
          const provenance = originalSha256 ? { originalSha256 } : {};
          if (outcome.kind === 'vision_fallback') {
            if (outcome.blurred && dimensions) process.push({ ...dimensions, ...provenance, sha256, state: 'blurred', questions: [] });
            outcomes.push({ page, outcome });
            continue;
          }
          const parsed = bindBlindDropDiagramCrops(outcome.parsed, {
            page, sha256: originalSha256 ?? sha256, ...(originalSha256 ? { rasterSha256: sha256 } : {}),
          }, outcome.normalized.originalOrientation);
          outcomes.push({ page, outcome: { ...outcome, parsed } });
          if (!dimensions || !visionConfig) continue;
          const { width, height } = dimensions;
          const items = paperProcessDecoders.pageItems(outcome.parsed.process, {
            ...dimensions, toPixels: box => pagePixelBox(diagramBoxInEncodedPage(box, outcome.normalized.originalOrientation), [0, 0, width, height]),
          });
          try {
            const extracted = await refineIntakePaperProcess(source, dimensions, {
              items, visionConfig, signal, fetch: fetchPage, question: paperProcessDecoders.question,
            });
            process.push({ ...extracted, ...provenance });
          } catch (error) {
            signal.throwIfAborted();
            if (!(error instanceof Error)) throw error;
            // Keep the recognized question cards when optional process refinement fails.
          }
        }
        const { pageExtractions, ...merged } = completeMultiPageVisionExtraction([...plan.preservedPages, ...mapVisionPageOutcomes(outcomes)],
          { titleHint: frozen.value.title });
        await publish(withProcess(pdf ? { ...merged, pages: totalPages } : { ...merged, ...(pageExtractions === undefined ? {} : { pageExtractions }) }),
          collectVisionOcrTelemetry(outcomes, { totalPages, route: resolved?.route ?? 'custom', requestedModel: visionConfig?.model ?? '' }));
      }),
  };
}
