import { pagePixelBox, paperImageIsBlurry, resolvePaperCrop, type PaperImage, type PixelBox } from '../../../executors/document-extraction/paper-extraction.ts';
import { readPdfProcessVision } from '../../../executors/document-extraction/paper-process-vision.ts';
import { enclosePdfBoxes, pdfDiagnosticRasters, pdfMarkOwner, pdfStepHasInk, type PdfDiagnosticSlot } from '../../../executors/document-extraction/pdf-return-extractor-process.ts';
import { pdfRasterPng } from '../../../executors/document-extraction/pdf-return-extractor-raster.ts';
import { readPdfReturnRasters } from '../../../executors/document-extraction/pdf-return-extractor.ts';
import { canonicalJsonString } from '../../../kernel/src/commands/canonical.ts';
import { listEffectLabels } from '../../../kernel/src/commands/fact-queries.ts';
import type { Db, Json, ReadTransaction } from '../../../kernel/src/host-api.ts';
import { assertDeletionWatermark, deletionWatermark } from '../../../kernel/src/lifecycle.ts';
import { runEffect } from '../../../kernel/src/work/index.ts';
import { paperProcessDecoders } from '../../../modules/capture/paper-process-decode.ts';
import { paperBox, paperProcessQuestion, paperRedLoss, type PaperPageItem, type PaperProcessPage } from '../../../modules/capture/paper-process.ts';
import { captureObject } from '../../../modules/capture/parse.ts';
import type { readPdfDiagnosticPage } from '../../../modules/capture/pdf-diagnostic-target.ts';
import { pdfReturnProtocol } from '../../../modules/capture/pdf-return-protocol.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { dispatchLockedEffect } from '../core/http-kit.ts';
import { stableId, studioHost } from '../core/identity.ts';
import { digest, openIntakeObjects } from '../core/intake-objects.ts';
import { resolveVisionIntakeTarget } from '../core/intake-vision.ts';

type Page = Awaited<ReturnType<typeof readPdfDiagnosticPage>>;
type Raster = ReturnType<typeof pdfDiagnosticRasters>;
type Stage = { readonly bbox: PixelBox; readonly slots: readonly PdfDiagnosticSlot[]; readonly verifyMarks: boolean };
const pageSideLimit = 1800;

const emptySlot = ({ slot: { index, number }, blackPixels }: PdfDiagnosticSlot) =>
  ({ result: blackPixels <= 8 ? 'blank' as const : 'unknown' as const, question: { index, number, steps: [], audits: [] } });

function decodeSteps(row: Record<string, unknown>, page: PaperProcessPage, slot: PdfDiagnosticSlot, bbox: PixelBox) {
  const { index, number } = slot.slot;
  try {
    const question = paperProcessDecoders.question(row, page, { index, number, toPixels: box => pagePixelBox(box, bbox), redOnlyAt: () => false });
    const indices = new Map<number, number>();
    const steps = question.steps.filter((s, i) => s.text && s.ink !== 'red' && pdfStepHasInk(slot, s.evidenceCropRef.bbox) && Boolean(indices.set(i, indices.size)));
    const audits = question.audits.flatMap(a => (indices.has(a.step) ? [{ ...a, step: indices.get(a.step)! }] : []));
    return { ...question, steps, audits };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return emptySlot(slot).question;
  }
}

function decodePdfStage(value: unknown, page: PaperProcessPage, raster: Raster, stage: Stage) {
  const { slots: rows } = captureObject(value);
  if (!Array.isArray(rows) || rows.length > stage.slots.length) throw new Error('PDF 视觉题位响应无效。');
  const keyed = rows.map(captureObject);
  const parseMark = (raw: unknown) => {
    try {
      return pagePixelBox(paperBox(raw, 1000, 1000), stage.bbox);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return undefined;
    }
  };
  return stage.slots.map(slot => {
    const matches = keyed.filter(row => row.slot === slot.position);
    const [row] = matches;
    if (slot.blackPixels <= 8 || matches.length !== 1 || !row) return emptySlot(slot);
    const question = decodeSteps(row, page, slot, stage.bbox);
    const loss = stage.verifyMarks ? paperRedLoss(row.observedLoss, 1000, 1000) : undefined;
    const lossBox = loss && pagePixelBox(loss.bbox, stage.bbox);
    const markBox = stage.verifyMarks ? parseMark(row.annotationBox) : undefined;
    const verdict = markBox && pdfMarkOwner(raster, markBox) === slot.position ? row.result : undefined;
    const observedLoss = loss && lossBox && verdict !== 'correct' && pdfMarkOwner(raster, lossBox) === slot.position ? { ...loss, bbox: lossBox } : undefined;
    return { question, result: observedLoss || verdict === 'incorrect' ? 'incorrect' as const : verdict === 'correct' ? 'correct' as const : 'unknown' as const, ...(observedLoss ? { observedLoss } : {}) };
  });
}

function readPdfStageReceipt(value: unknown, page: PaperProcessPage) {
  if (!Array.isArray(value)) throw new Error('PDF 视觉回执无效。');
  return value.map(item => {
    const row = captureObject(item);
    const observedLoss = paperRedLoss(row.observedLoss, page.width, page.height);
    const result: PaperPageItem['result'] = row.result === 'correct' || row.result === 'incorrect' || row.result === 'blank' ? row.result : 'unknown';
    return { result, question: paperProcessQuestion(row.question, page), ...(observedLoss ? { observedLoss } : {}) };
  });
}

function pdfClassifiedItems(raster: Raster, results: ReturnType<typeof readPdfStageReceipt>) {
  const groups = new Map<number, { bbox: PixelBox; results: PaperPageItem['result'][] }>();
  for (const [i, { slot, bbox }] of raster.slots.entries()) {
    const prior = groups.get(slot.index);
    groups.set(slot.index, { bbox: prior ? enclosePdfBoxes(prior.bbox, bbox) : bbox, results: [...(prior?.results ?? []), results[i]?.result ?? 'unknown'] });
  }
  return [...groups].map(([index, { bbox, results }]): PaperPageItem => ({
    index, bbox, number: String(index),
    result: results.includes('incorrect') ? 'incorrect' : results.every(r => r === 'blank') ? 'blank' : results.every(r => r === 'correct') ? 'correct' : 'unknown',
  }));
}

const snapshotKey = ({ fact, issuingSource, issuance, run, original, process, issue }: Page) => canonicalJsonString({
  run: [run.ref.id, run.accessEpoch], receipt: [fact.ref.id, fact.ref.rev, fact.accessEpoch],
  issuance: [issuance.ref.id, issuance.ref.rev, issuance.accessEpoch], issuingSource: [issuingSource.ref.id, issuingSource.ref.rev, issuingSource.accessEpoch],
  page: process.page, sha256: original.sha256, layoutHash: issue.pdfSnapshot?.layoutHash ?? null,
});

export async function diagnosePdfReturnPage(db: Db, open: (tx: ReadTransaction) => Promise<Page>, signal: AbortSignal) {
  const host = studioHost(db);
  const { basis, watermark } = await host.snapshot(async tx => {
    const basis = await open(tx);
    if (!basis.pdfReturn.diagnostic && (await listEffectLabels(tx, 'session', basis.fact.ref.id)).has('pdf-process-vision-v1')) {
      throw new RequestError(409, '这页有旧版诊断发送记录，无法确认是否可以安全重试。', 'pdf_diagnostic_outcome_unknown');
    }
    return { basis, watermark: await deletionWatermark(tx) };
  });
  if (basis.pdfReturn.diagnostic) return undefined;
  const { fact, issuance, issue, run, original, process, pdfReturn } = basis;
  const [manifest, clean] = [issue.pdfSnapshot, issue.cleanPdf];
  if (!manifest || !clean) throw new RequestError(409, '缺少冻结的原版 PDF。');
  const cleanBytes = Buffer.from(clean.data, 'base64');
  if (digest(cleanBytes) !== clean.sha256) throw new RequestError(409, '冻结的原版 PDF 摘要不匹配。');
  const frozen = snapshotKey(basis);
  const authorize = async (tx: ReadTransaction) => {
    await assertDeletionWatermark(tx, watermark);
    if (snapshotKey(await open(tx)) !== frozen) throw new RequestError(409, '回收原件或发卷授权已变更，请重新打开复盘。');
  };
  const originalBytes = await openIntakeObjects(db).read(fact.ref.id, original);
  if (pdfReturn.warped && await paperImageIsBlurry(originalBytes, process)) throw new RequestError(422, '原页过于模糊，请重新拍摄。', 'pdf_diagnostic_blurred');
  const rasters = await readPdfReturnRasters({
    template: { bytes: cleanBytes, attemptId: run.ref.id, pageLayoutManifest: manifest },
    anchor: { issuanceId: issuance.ref.id, page: process.page, attemptId: run.ref.id, paperRev: manifest.paperRev, layoutHash: manifest.layoutHash },
    original: originalBytes, signal,
  });
  const raster = pdfDiagnosticRasters({ ...rasters, photo: pdfReturn.warped, protocol: pdfReturnProtocol });
  const fullStage: Stage = { bbox: raster.bbox, slots: raster.slots, verifyMarks: true };
  let coarse: ReturnType<typeof readPdfStageReceipt> = decodePdfStage({ slots: [] }, process, raster, fullStage);
  const refined = new Map<number, Page['process']['questions'][number]>();

  if (raster.slots.some(slot => slot.blackPixels > 8)) {
    const target = await resolveVisionIntakeTarget();
    if (!target) throw new RequestError(409, '请先在设置中配置视觉模型。');
    const recognize = async (image: PaperImage, stage: Stage, red?: Buffer) => {
      const [left, top, right, bottom] = stage.bbox;
      const slots = stage.slots.map(({ slot, position, bbox: [l, t, r, b] }) => ({
        slot: position, number: slot.number,
        bbox: [Math.floor((l - left) * 1000 / (right - left)), Math.floor((t - top) * 1000 / (bottom - top)), Math.ceil((r - left) * 1000 / (right - left)), Math.ceil((b - top) * 1000 / (bottom - top))] as const,
      }));
      const baseStep = stableId('pdf-process-stage', issuance.ref.id, stage.verifyMarks ? 'page' : String(stage.slots[0]?.slot.index));
      const input = { frozen, bbox: stage.bbox, slots, imageSha256: digest(Buffer.from(image.data, 'base64')), redSha256: red ? digest(red) : null } as unknown as Json;
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        let sentHere = false;
        const effect = await runEffect(db, {
          learner: host.learner, ownerKind: 'session', ownerId: fact.ref.id, label: 'pdf-process-vision-v2', input,
          stepKey: attempt === 0 ? baseStep : stableId('pdf-process-empty-retry', baseStep, String(attempt)),
        }, async (_id, checkDispatch) => {
          sentHere = true;
          const output = await readPdfProcessVision(image, {
            slots, stage: stage.verifyMarks ? 'page' : 'question', signal, visionConfig: target.config,
            ...(red ? { annotationUrl: `data:image/png;base64,${red.toString('base64')}` } : {}),
            parse: value => decodePdfStage(value, process, raster, stage) as unknown as Json,
            fetch: (url, init) => dispatchLockedEffect(db, host.learner, checkDispatch, authorize, () => fetch(url, init), started => started),
          });
          if (output.kind === 'empty') return { kind: 'empty' };
          const { output: rows, usage } = output.result;
          return { kind: 'read', rows, trace: { route: target.route, model: target.config.model, durationMs: usage.durationMs, inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null } };
        }, authorize);
        if (effect.kind !== 'done' || !effect.result || typeof effect.result !== 'object' || !('kind' in effect.result)) {
          throw new RequestError(409, '这次视觉请求的结果尚未确认。', 'pdf_diagnostic_outcome_unknown');
        }
        if (effect.result.kind === 'read' && 'rows' in effect.result) return readPdfStageReceipt(effect.result.rows, process);
        if (effect.result.kind !== 'empty') throw new RequestError(409, '这次视觉请求的结果尚未确认。', 'pdf_diagnostic_outcome_unknown');
        if (sentHere) throw new RequestError(409, '视觉模型返回了空响应。请再次点击「分析本页笔迹」重试。', 'pdf_diagnostic_empty');
      }
    };
    const [preview, red] = await Promise.all([pdfRasterPng(raster.answer, pageSideLimit), raster.redPixels > 8 ? pdfRasterPng(raster.annotation, pageSideLimit) : undefined]);
    coarse = await recognize({ mediaType: 'image/png', data: preview.toString('base64') }, fullStage, red);
    const wrong = pdfClassifiedItems(raster, coarse).filter(item => item.result === 'incorrect').slice(0, 3);
    if (wrong.length) {
      const pageBytes = await pdfRasterPng(raster.answer);
      const maskedPage = { mediaType: 'image/png', bytes: pageBytes, sha256: digest(pageBytes) };
      for (const item of wrong) {
        const slots = raster.slots.filter(slot => slot.slot.index === item.index);
        const image = await resolvePaperCrop(maskedPage, { bbox: item.bbox, sha256: maskedPage.sha256 });
        if (!image) continue;
        const rows = await recognize(image, { bbox: item.bbox, slots, verifyMarks: false });
        for (const [i, slot] of slots.entries()) {
          if (rows[i]?.question.steps.length) refined.set(slot.position, rows[i]!.question);
        }
      }
    }
  }

  const diagnostic = raster.slots.map(({ slot: { itemId, slotId, index, number }, position }, i) => ({
    itemId, slotId, question: refined.get(position) ?? coarse[i]?.question ?? { index, number, steps: [], audits: [] },
    ...(coarse[i]?.observedLoss ? { observedLoss: coarse[i]!.observedLoss } : {}),
  }));
  return { basis, watermark, diagnostic, items: pdfClassifiedItems(raster, coarse), authorize };
}
