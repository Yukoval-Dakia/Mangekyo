import type { IncomingMessage } from 'node:http';
import { factId, readAvailable, type Db } from '../../kernel/src/host-api.ts';
import { assertDeletionWatermark } from '../../kernel/src/lifecycle.ts';
import { pdfPageMarks, type PdfAnchor } from '../../modules/capture/anchored-pdf.ts';
import type { PaperProcessPage } from '../../modules/capture/paper-process.ts';
import { bindPdfStrokeTrace, readStrokeTrace } from '../../modules/capture/anchored-pdf-strokes.ts';
import { intakeFileLimit } from '../../modules/capture/intake-values.ts';
import { defaultPaperRunId } from '../../modules/capture/paper.ts';
import { captureSourceType, sourceEnvelope } from '../../modules/capture/source.ts';
import { renderAnchoredExamPdf } from '../../executors/document-extraction/pdf-return-extractor-export.ts';
import { pdfPaperProcess } from '../../executors/document-extraction/pdf-return-extractor-process.ts';
import { extractReturnedPdf, readPdfReturnSlot } from '../../executors/document-extraction/pdf-return-extractor.ts';
import { RequestError, readJsonBody, runAbortable, submittedWatermark, type StudioRouteKit } from '../host-core/endpoint-kit.ts';
import { parseRequest, studioHost } from '../host-core/identity.ts';
import { readBody } from '../host-core/intake.ts';
import { digest, openIntakeObjects } from '../host-core/intake-objects.ts';
import type { openCapturePapers } from './capture-papers.ts';
import { preparePdfPage, storePdfPages } from './pdf-roundtrip-storage.ts';
import { anchoredPdfLayout as pdf, pdfReturnProtocol as protocol } from '../../modules/capture/pdf-return-protocol.ts';

const missing = () => new RequestError(404, '找不到已发行的 PDF 卷面。');
const attachment = (contentType: string) => ({ 'Content-Type': contentType, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
const multipartOverheadLimit = 4 * 1024 * 1024;
const fileTooLarge = () => new RequestError(413, '文件超过 25 MiB。');

async function readReturn(req: IncomingMessage) {
  const type = req.headers['content-type'] ?? '';
  const watermark = submittedWatermark({ deletionWatermark: req.headers['x-deletion-watermark'] });
  if (/^(application\/(pdf|octet-stream)|image\/(png|jpeg|heic|heif|webp))(?:;|$)/i.test(type))
    return { bytes: await readBody(req, intakeFileLimit), watermark, trace: undefined };
  if (!/^multipart\/form-data\s*;/i.test(type)) throw new RequestError(415, '请上传标注 PDF 或完整卷面照片。');
  const raw = await readBody(req, intakeFileLimit + multipartOverheadLimit);
  const form = await new Response(new Uint8Array(raw), { headers: { 'Content-Type': type } }).formData().catch(() => null);
  const file = form?.get('file'), stroke = form?.get('strokeTrace');
  if (!(file instanceof File) || !file.size || form?.getAll('file').length !== 1 ||
      (stroke != null && (typeof stroke !== 'string' || form?.getAll('strokeTrace').length !== 1)))
    throw new RequestError(400, '缺少卷面文件或笔迹轨迹无效。');
  if (file.size > intakeFileLimit) throw fileTooLarge();
  if (raw.length - file.size > multipartOverheadLimit) throw new RequestError(413, '上传表单附加内容过长。');
  const trace = stroke == null ? undefined : parseRequest(() => readStrokeTrace(JSON.parse(stroke)), '笔迹轨迹无效。');
  return { bytes: Buffer.from(await file.arrayBuffer()), watermark, trace };
}

export function registerPdfRoundtripRoutes(kit: StudioRouteKit, db: Db, papers: ReturnType<typeof openCapturePapers>) {
  const host = studioHost(db);
  const open = async (id: string, exporting = false) => {
    const { printed, issue } = await papers.pdfBasis(factId(id));
    const manifest = printed.pageLayoutManifest;
    if (!manifest) throw missing();
    const attemptId = await defaultPaperRunId(id);
    let clean = issue.cleanPdf;
    if (!clean) {
      if (!exporting) throw new RequestError(409, '此发行记录还没有冻结的原版 PDF，请先重新导出。');
      const document = await renderAnchoredExamPdf(manifest, attemptId, pdfPageMarks, papers.pdfImage);
      const rendered = Buffer.from(document.bytes);
      clean = await papers.pdfFreeze(factId(id), manifest.layoutHash, digest(rendered), rendered.toString('base64'));
    }
    const bytes = Buffer.from(clean.data, 'base64');
    if (digest(bytes) !== clean.sha256) throw new RequestError(409, '冻结的原版 PDF 摘要不匹配。');
    return { title: printed.title, attemptId, pageLayoutManifest: manifest, bytes };
  };
  kit.abortablePost('/api/capture/papers/:ulid/process/diagnostic', (input, signal, [id]) =>
    papers.diagnosePdf({ ...input, issuanceId: id }, signal));
  kit.raw('POST', '/api/papers/export-pdf', async (req, res) => {
    const input = await readJsonBody(req);
    const basis = typeof input.issuanceId === 'string' ? await papers.pdfBasis(factId(input.issuanceId)) : undefined;
    const directId = input.classroomId ?? input.paperId;
    const candidate = basis?.issue ?? (typeof directId === 'string' ? await host.snapshot(async tx => {
      const fact = await host.read(tx, 'storage').fact(factId(directId), { mode: 'following' });
      return { source: { id: fact.ref.id, rev: fact.ref.rev }, epoch: fact.accessEpoch, extraction: undefined };
    }) : undefined);
    if (!candidate) throw missing();
    const issued = basis?.printed.pageLayoutManifest ? basis.printed : await papers.issue({
      source: candidate.source, epoch: candidate.epoch, layout: pdf, ...(candidate.extraction ? { extraction: candidate.extraction } : {}),
    });
    const document = await open(issued.issuanceId, true);
    res.writeHead(200, { ...attachment('application/pdf'), 'Content-Disposition': 'attachment; filename="Mangekyo-paper.pdf"' });
    res.end(Buffer.from(document.bytes));
  });
  kit.raw('POST', '/api/papers/return-pdf', async (req, res) => {
    const { bytes, trace, watermark } = await readReturn(req);
    await runAbortable(res, async signal => {
      await host.snapshot(tx => assertDeletionWatermark(tx, watermark));
      const ready: (ReturnType<typeof preparePdfPage> & { process: PaperProcessPage })[] = [];
      const receipts: { page: number; slots: unknown[] }[] = [];
      let title = '';
      const time = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
      await extractReturnedPdf({ bytes, protocol, signal: time, openTemplate: async anchor => {
        const template = await open(anchor.issuanceId);
        title = template.title;
        bindPdfStrokeTrace(trace, template.pageLayoutManifest.pages);
        return template;
      }, consume: async page => {
        const item = preparePdfPage(page, title, trace);
        ready.push({ ...item, process: pdfPaperProcess(page, item.original.sha256) });
        receipts.push({ page: page.anchor.page, slots: page.slots.map(({ slot }, i) => {
          const path = `/api/papers/return-pdf/${item.source}?slot=${i}&layer=`;
          return { ...slot, inkMaskRef: path + 'ink', redInkRef: path + 'red',
            ...(slot.slotKind === 'diagram_overlay' ? { compositeOverlayRef: path + 'overlay' } : {}) };
        }) });
      } }).catch(error => {
        if (error instanceof RequestError) throw error;
        time.throwIfAborted();
        if (!(error instanceof Error)) throw error;
        throw new RequestError(422, '无法定位回传卷面，请提交带四角定位标记的 PDF 或完整照片。');
      });
      if (trace?.pages.some(({ page }) => !receipts.some(r => r.page === page))) throw new RequestError(422, '笔迹轨迹包含未回传的卷面。');
      const stored = await storePdfPages(db, papers, ready, watermark);
      const first = stored[0];
      if (!first) throw missing();
      res.setHeader('X-Deletion-Watermark', watermark);
      return { attemptId: first.runId, issuanceId: first.issuanceId, pages: stored.map((row, i) => ({ ...row, slots: receipts[i]?.slots })),
        reviewUrl: `/papers/issued?issuanceId=${first.issuanceId}` };
    }, 201);
  });
  kit.raw('GET', '/api/papers/return-pdf/:ulid', async (_req, res, [id], url) => {
    if (!id) throw missing();
    const layer = url.searchParams.get('layer'), rawSlot = url.searchParams.get('slot');
    if ((layer !== 'ink' && layer !== 'red' && layer !== 'overlay') || !rawSlot || !/^\d{1,3}$/.test(rawSlot)) throw missing();
    const fact = await host.snapshot(tx => readAvailable(() => host.read(tx, 'storage').fact(factId(id), { mode: 'following' })));
    const data = fact?.type === captureSourceType ? sourceEnvelope(fact.value) : undefined;
    const original = data?.originals[0];
    if (!data?.paperReturn || !data.pdfReturn || !original) throw missing();
    const { issuanceId, page } = data.paperReturn;
    const template = await open(issuanceId);
    const anchor: PdfAnchor = { issuanceId, page, attemptId: factId(template.attemptId),
      paperRev: template.pageLayoutManifest.paperRev, layoutHash: template.pageLayoutManifest.layoutHash };
    const image = await readPdfReturnSlot({ template, anchor, protocol, original: await openIntakeObjects(db).read(id, original),
      warped: data.pdfReturn.warped, slotIndex: Number(rawSlot), layer });
    if (!image) throw missing();
    res.writeHead(200, attachment('image/png'));
    res.end(image);
  });
}
