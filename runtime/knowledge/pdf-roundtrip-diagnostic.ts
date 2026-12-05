import { paperImageIsBlurry, resolvePaperCrop, type PaperImage } from '../../executors/document-extraction/paper-extraction.ts';
import { pdfDiagnosticRasters } from '../../executors/document-extraction/pdf-return-extractor-process.ts';
import { pdfRasterPng } from '../../executors/document-extraction/pdf-return-extractor-raster.ts';
import { readPdfReturnRasters } from '../../executors/document-extraction/pdf-return-extractor.ts';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { listEffectLabels } from '../../kernel/src/commands/fact-queries.ts';
import type { Db, ReadTransaction } from '../../kernel/src/host-api.ts';
import { assertDeletionWatermark, deletionWatermark } from '../../kernel/src/lifecycle.ts';
import type { readPdfDiagnosticPage } from '../../modules/capture/pdf-diagnostic-target.ts';
import { pdfReturnProtocol } from '../../modules/capture/pdf-return-protocol.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { stableId, studioHost } from '../host-core/identity.ts';
import { digest, openIntakeObjects } from '../host-core/intake-objects.ts';
import { resolveVisionIntakeTarget } from '../host-core/intake-vision.ts';
import { decodePdfStage, pdfClassifiedItems, pdfModelSlots, readPdfStageReceipt } from './pdf-diagnostic-evidence.ts';
import { pdfDiagnosticEffect } from './pdf-diagnostic-effect.ts';

type Page = Awaited<ReturnType<typeof readPdfDiagnosticPage>>;
const pageSideLimit = 1800;

function snapshotKey(page: Page) {
  const { fact, issuingSource, issuance, run, original, process, issue } = page;
  return canonicalJsonString({
    run: [run.ref.id, run.accessEpoch], receipt: [fact.ref.id, fact.ref.rev, fact.accessEpoch],
    issuance: [issuance.ref.id, issuance.ref.rev, issuance.accessEpoch],
    issuingSource: [issuingSource.ref.id, issuingSource.ref.rev, issuingSource.accessEpoch],
    page: process.page, sha256: original.sha256, layoutHash: issue.pdfSnapshot?.layoutHash ?? null,
  });
}

export async function diagnosePdfReturnPage(db: Db, open: (tx: ReadTransaction) => Promise<Page>, signal: AbortSignal) {
  const host = studioHost(db);
  const { basis, watermark } = await host.snapshot(async tx => {
    const basis = await open(tx);
    if (!basis.pdfReturn.diagnostic && (await listEffectLabels(tx, 'session', basis.fact.ref.id)).has('pdf-process-vision-v1'))
      throw new RequestError(409, '这页有旧版诊断发送记录，无法确认是否可以安全重试。', 'pdf_diagnostic_outcome_unknown');
    return { basis, watermark: await deletionWatermark(tx) };
  });
  if (basis.pdfReturn.diagnostic) return undefined;
  const { fact, issuance, issue, run, original, process, pdfReturn } = basis;
  const manifest = issue.pdfSnapshot;
  const clean = issue.cleanPdf;
  if (!manifest || !clean) throw new RequestError(409, '缺少冻结的原版 PDF。');
  const bytes = Buffer.from(clean.data, 'base64');
  if (digest(bytes) !== clean.sha256) throw new RequestError(409, '冻结的原版 PDF 摘要不匹配。');
  const frozen = snapshotKey(basis);
  const authorize = async (tx: ReadTransaction) => {
    await assertDeletionWatermark(tx, watermark);
    const latest = await open(tx);
    if (snapshotKey(latest) !== frozen) throw new RequestError(409, '回收原件或发卷授权已变更，请重新打开复盘。');
  };
  const originalBytes = await openIntakeObjects(db).read(fact.ref.id, original);
  if (pdfReturn.warped && await paperImageIsBlurry(originalBytes, process))
    throw new RequestError(422, '原页过于模糊，请重新拍摄。', 'pdf_diagnostic_blurred');
  const rasters = await readPdfReturnRasters({
    template: { bytes, attemptId: run.ref.id, pageLayoutManifest: manifest },
    anchor: { issuanceId: issuance.ref.id, page: process.page, attemptId: run.ref.id, paperRev: manifest.paperRev, layoutHash: manifest.layoutHash },
    original: originalBytes, signal,
  });
  const raster = pdfDiagnosticRasters({ ...rasters, photo: pdfReturn.warped, protocol: pdfReturnProtocol });
  const fullStage = { bbox: raster.bbox, slots: raster.slots, verifyMarks: true };
  let coarse: ReturnType<typeof readPdfStageReceipt> = decodePdfStage({ slots: [] }, process, raster, fullStage);
  const refined = new Map<number, Page['process']['questions'][number]>();
  if (raster.slots.some(slot => slot.blackPixels > 8)) {
    const target = await resolveVisionIntakeTarget();
    if (!target) throw new RequestError(409, '请先在设置中配置视觉模型。');
    const effect = pdfDiagnosticEffect(db, { authorize, target, signal });
    const recognize = async (image: PaperImage, stage: Parameters<typeof pdfModelSlots>[0], red?: Buffer) => {
      const slots = pdfModelSlots(stage);
      const rows = await effect({
        ownerId: fact.ref.id, stepKey: stableId('pdf-process-stage', issuance.ref.id, stage.verifyMarks ? 'page' : String(stage.slots[0]?.slot.index)),
        input: { frozen, bbox: stage.bbox, slots, imageSha256: digest(Buffer.from(image.data, 'base64')), redSha256: red ? digest(red) : null },
      }, image, {
        slots, stage: stage.verifyMarks ? 'page' : 'question',
        ...(red ? { annotationUrl: `data:image/png;base64,${red.toString('base64')}` } : {}),
        parse: value => decodePdfStage(value, process, raster, stage),
      });
      return readPdfStageReceipt(rows, process);
    };
    const [preview, red] = await Promise.all([
      pdfRasterPng(raster.answer, pageSideLimit),
      raster.redPixels > 8 ? pdfRasterPng(raster.annotation, pageSideLimit) : undefined,
    ]);
    coarse = await recognize({ mediaType: 'image/png', data: preview.toString('base64') }, fullStage, red);
    const wrong = pdfClassifiedItems(raster, coarse).filter(item => item.result === 'incorrect').slice(0, 3);
    if (wrong.length) {
      const bytes = await pdfRasterPng(raster.answer);
      const maskedPage = { mediaType: 'image/png', bytes, sha256: digest(bytes) };
      for (const item of wrong) {
        const slots = raster.slots.filter(slot => slot.slot.index === item.index);
        const { bbox } = item;
        const image = await resolvePaperCrop(maskedPage, { bbox, sha256: maskedPage.sha256 });
        if (!image) continue;
        const rows = await recognize(image, { bbox, slots, verifyMarks: false });
        for (const [i, slot] of slots.entries()) {
          const question = rows[i]?.question;
          if (question?.steps.length) refined.set(slot.position, question);
        }
      }
    }
  }
  const diagnostic = raster.slots.map(({ slot: { itemId, slotId, index, number }, position }, i) => {
    const row = coarse[i];
    return { itemId, slotId, question: refined.get(position) ?? row?.question ?? { index, number, steps: [], audits: [] },
      ...(row?.observedLoss ? { observedLoss: row.observedLoss } : {}) };
  });
  return { basis, watermark, diagnostic, items: pdfClassifiedItems(raster, coarse), authorize };
}
