import { pagePixelBox, type PixelBox } from '../../executors/document-extraction/paper-extraction.ts';
import { enclosePdfBoxes, pdfMarkOwner, pdfStepHasInk, type pdfDiagnosticRasters, type PdfDiagnosticSlot } from '../../executors/document-extraction/pdf-return-extractor-process.ts';
import { paperProcessDecoders } from '../../modules/capture/paper-process-decode.ts';
import { paperBox, paperProcessQuestion, paperRedLoss, type PaperPageItem, type PaperProcessPage } from '../../modules/capture/paper-process.ts';
import { captureObject } from '../../modules/capture/parse.ts';

type Raster = ReturnType<typeof pdfDiagnosticRasters>;
type Stage = { readonly bbox: PixelBox; readonly slots: readonly PdfDiagnosticSlot[]; readonly verifyMarks: boolean };

export function pdfModelSlots({ bbox: [left, top, right, bottom], slots }: Stage) {
  return slots.map(({ slot, position, bbox: [l, t, r, b] }) => ({
    slot: position, number: slot.number,
    bbox: [Math.floor((l - left) * 1000 / (right - left)), Math.floor((t - top) * 1000 / (bottom - top)),
      Math.ceil((r - left) * 1000 / (right - left)), Math.ceil((b - top) * 1000 / (bottom - top))] as const,
  }));
}

function emptySlot({ slot: { index, number }, blackPixels }: PdfDiagnosticSlot) {
  return { result: blackPixels <= 8 ? 'blank' as const : 'unknown' as const, question: { index, number, steps: [], audits: [] } };
}

function decodeSteps(row: Record<string, unknown>, page: PaperProcessPage, slot: PdfDiagnosticSlot, bbox: PixelBox) {
  const { index, number } = slot.slot;
  try {
    const question = paperProcessDecoders.question(row, page, {
      index, number, toPixels: box => pagePixelBox(box, bbox), redOnlyAt: () => false,
    });
    const indices = new Map<number, number>();
    const steps = question.steps.filter((step, i) => {
      if (!step.text || step.ink === 'red' || !pdfStepHasInk(slot, step.evidenceCropRef.bbox)) return false;
      indices.set(i, indices.size);
      return true;
    });
    const audits = question.audits.flatMap(audit => {
      const step = indices.get(audit.step);
      return step === undefined ? [] : [{ ...audit, step }];
    });
    return { ...question, steps, audits };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return emptySlot(slot).question;
  }
}

function originalMarkBox(value: unknown, bbox: PixelBox) {
  try { return pagePixelBox(paperBox(value, 1000, 1000), bbox); }
  catch (error) { if (!(error instanceof Error)) throw error; return undefined; }
}

export function decodePdfStage(value: unknown, page: PaperProcessPage, raster: Raster, stage: Stage) {
  const { slots: rows } = captureObject(value);
  if (!Array.isArray(rows) || rows.length > stage.slots.length) throw new Error('PDF 视觉题位响应无效。');
  const keyed = rows.map(captureObject);
  return stage.slots.map(slot => {
    const matches = keyed.filter(row => row.slot === slot.position);
    const [row] = matches;
    if (slot.blackPixels <= 8 || matches.length !== 1 || !row) return emptySlot(slot);
    const question = decodeSteps(row, page, slot, stage.bbox);
    const loss = stage.verifyMarks ? paperRedLoss(row.observedLoss, 1000, 1000) : undefined;
    const lossBox = loss && pagePixelBox(loss.bbox, stage.bbox);
    const markBox = stage.verifyMarks ? originalMarkBox(row.annotationBox, stage.bbox) : undefined;
    const verdict = markBox && pdfMarkOwner(raster, markBox) === slot.position ? row.result : undefined;
    const observedLoss = loss && lossBox && verdict !== 'correct' && pdfMarkOwner(raster, lossBox) === slot.position
      ? { ...loss, bbox: lossBox } : undefined;
    return { question,
      result: observedLoss || verdict === 'incorrect' ? 'incorrect' as const : verdict === 'correct' ? 'correct' as const : 'unknown' as const,
      ...(observedLoss ? { observedLoss } : {}) };
  });
}

function slotResult(result: unknown): PaperPageItem['result'] {
  return result === 'correct' || result === 'incorrect' || result === 'blank' ? result : 'unknown';
}

export function readPdfStageReceipt(value: unknown, page: PaperProcessPage) {
  if (!Array.isArray(value)) throw new Error('PDF 视觉回执无效。');
  return value.map(value => {
    const row = captureObject(value);
    const observedLoss = paperRedLoss(row.observedLoss, page.width, page.height);
    return { result: slotResult(row.result), question: paperProcessQuestion(row.question, page),
      ...(observedLoss ? { observedLoss } : {}) };
  });
}

export function pdfClassifiedItems(raster: Raster, results: ReturnType<typeof readPdfStageReceipt>) {
  const groups = new Map<number, { bbox: PixelBox; results: PaperPageItem['result'][] }>();
  for (const [i, { slot, bbox }] of raster.slots.entries()) {
    const result = results[i]?.result ?? 'unknown';
    const prior = groups.get(slot.index);
    groups.set(slot.index, { bbox: prior ? enclosePdfBoxes(prior.bbox, bbox) : bbox, results: [...(prior?.results ?? []), result] });
  }
  return [...groups].map(([index, { bbox, results }]): PaperPageItem => ({
    index, bbox, number: String(index),
    result: results.includes('incorrect') ? 'incorrect' : results.every(result => result === 'blank') ? 'blank'
      : results.every(result => result === 'correct') ? 'correct' : 'unknown',
  }));
}
