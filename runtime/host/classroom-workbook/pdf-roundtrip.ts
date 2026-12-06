import type { IncomingMessage } from 'node:http';
import { renderAnchoredExamPdf } from '../../../executors/document-extraction/pdf-return-extractor-export.ts';
import { pdfPaperProcess } from '../../../executors/document-extraction/pdf-return-extractor-process.ts';
import { extractReturnedPdf, readPdfReturnSlot, type ExtractedPdfPage } from '../../../executors/document-extraction/pdf-return-extractor.ts';
import { canonicalJsonString, commandId, factId, type Db, type ReadContext, type ReadTransaction } from '../../../kernel/src/host-api.ts';
import { assertDeletionWatermark, assertUnburned } from '../../../kernel/src/lifecycle.ts';
import { bindPdfStrokeTrace, readStrokeTrace, type StrokeTrace } from '../../../modules/capture/anchored-pdf-strokes.ts';
import { pdfPageMarks, type PdfAnchor } from '../../../modules/capture/anchored-pdf.ts';
import { intakeFileLimit } from '../../../modules/capture/views/intake-document.ts';
import type { PaperProcessPage } from '../../../modules/capture/paper-process.ts';
import { defaultPaperRunId, paperReturnCaptureInput, type collectPaperInput, type paperCollectionReceipt } from '../../../modules/capture/paper.ts';
import { captureRef } from '../../../modules/capture/parse.ts';
import { anchoredPdfLayout as pdf, pdfReturnProtocol as protocol } from '../../../modules/capture/pdf-return-protocol.ts';
import { captureSourceCommand, captureSourceType, sourceEnvelope } from '../../../modules/capture/source.ts';
import * as hc from '../core/index.ts';
import type { openCapturePapers, PaperStudioCommand } from './capture-papers.ts';
import { openFact, sendPrivateBinary } from './shared.ts';

export type PdfPageCommit = {
  readonly assignment: Pick<ReturnType<typeof collectPaperInput>, 'issuanceId' | 'marker'> & { readonly page: number; readonly original: 0 };
  readonly source: ReturnType<typeof factId>;
  readonly original: { readonly name: string; readonly mediaType: 'image/png'; readonly size: number; readonly sha256: string };
  readonly title: string;
  readonly process: PaperProcessPage;
  readonly pdfReturn: NonNullable<ReturnType<typeof sourceEnvelope>['pdfReturn']>;
  readonly install: () => Promise<void>;
};

const missing = () => new hc.RequestError(404, '找不到已发行的 PDF 卷面。');
const multipartOverheadLimit = 4 * 1024 * 1024;

export async function commitPdfPaperPage(page: PdfPageCommit, ctx: {
  readonly tx: ReadTransaction; readonly read: ReadContext; readonly command: PaperStudioCommand; readonly watermark: string;
  readonly collect: (input: ReturnType<typeof collectPaperInput>) => Promise<{ readonly receipt: ReturnType<typeof paperCollectionReceipt> }>;
}) {
  const { source: id, assignment, original, pdfReturn } = page;
  const command = commandId(hc.stableId('anchored-pdf-return', id));
  await assertUnburned(ctx.tx, 'fact', [id]);
  await assertUnburned(ctx.tx, 'command', [command]);
  const source = captureRef({ id, rev: 1 });
  const prior = await openFact(ctx.read, id, { mode: 'pinned', rev: source.rev });
  if (prior) {
    const data = prior.type === captureSourceType ? sourceEnvelope(prior.value) : undefined;
    if (data?.originals[0]?.sha256 !== original.sha256 || data.pdfReturn?.warped !== pdfReturn.warped ||
        (pdfReturn.strokeTrace !== undefined && canonicalJsonString(data.pdfReturn.strokeTrace ?? null) !== canonicalJsonString(pdfReturn.strokeTrace))) {
      throw new hc.RequestError(409, '这页已回收，请核对原来的回执。');
    }
  } else {
    const input = paperReturnCaptureInput(id, assignment, original, page.title, new Date().toISOString(), 'learning', page.process);
    await ctx.command(captureSourceCommand, { ...input, envelope: { ...input.envelope, pdfReturn } }, command, ctx.watermark);
    await page.install();
  }
  return { ...(await ctx.collect({ ...assignment, source })).receipt, source, created: !prior };
}

function preparePdfPage({ anchor: { issuanceId: issued, attemptId, page: pageNo }, original: bytes, warped }: ExtractedPdfPage, title: string, trace: StrokeTrace | undefined) {
  const issuanceId = factId(issued);
  const strokePage = trace?.pages.find(entry => entry.page === pageNo);
  return {
    source: factId(hc.stableId('anchored-pdf-page', issuanceId, attemptId, String(pageNo))),
    assignment: { issuanceId, page: pageNo, original: 0 as const, marker: { issuanceId, page: pageNo } },
    original: { name: `page-${pageNo}.png`, mediaType: 'image/png' as const, size: bytes.length, sha256: hc.digest(bytes) },
    title, bytes, pdfReturn: { warped, ...(strokePage ? { strokeTrace: { version: 1 as const, pages: [strokePage] } } : {}) },
  };
}

function storePdfPages(db: Db, papers: Pick<ReturnType<typeof openCapturePapers>, 'pdfCommit'>, pages: readonly (Omit<PdfPageCommit, 'install'> & { readonly bytes: Buffer })[], watermark: string) {
  const objects = hc.openIntakeObjects(db);
  const stage = (index: number, ready: readonly PdfPageCommit[]): ReturnType<typeof papers.pdfCommit> => {
    const page = pages[index];
    return !page ? papers.pdfCommit(ready, watermark) : objects.withOriginal(page.source, page.bytes, page.original, (_, install) => stage(index + 1, [...ready, { ...page, install }]));
  };
  return stage(0, []);
}

async function readReturn(req: IncomingMessage) {
  const type = req.headers['content-type'] ?? '';
  const watermark = hc.submittedWatermark({ deletionWatermark: req.headers['x-deletion-watermark'] });
  if (/^(application\/(pdf|octet-stream)|image\/(png|jpeg|heic|heif|webp))(?:;|$)/i.test(type)) {
    return { bytes: await hc.readBody(req, intakeFileLimit), watermark, trace: undefined };
  }
  if (!/^multipart\/form-data\s*;/i.test(type)) throw new hc.RequestError(415, '请上传标注 PDF 或完整卷面照片。');
  const raw = await hc.readBody(req, intakeFileLimit + multipartOverheadLimit);
  const form = await new Response(new Uint8Array(raw), { headers: { 'Content-Type': type } }).formData().catch(() => null);
  const file = form?.get('file');
  const stroke = form?.get('strokeTrace');
  if (!(file instanceof File) || !file.size || form?.getAll('file').length !== 1 || (stroke != null && (typeof stroke !== 'string' || form?.getAll('strokeTrace').length !== 1))) {
    throw new hc.RequestError(400, '缺少卷面文件或笔迹轨迹无效。');
  }
  if (file.size > intakeFileLimit) throw new hc.RequestError(413, '文件超过 25 MiB。');
  if (raw.length - file.size > multipartOverheadLimit) throw new hc.RequestError(413, '上传表单附加内容过长。');
  return { bytes: Buffer.from(await file.arrayBuffer()), watermark, trace: stroke == null ? undefined : hc.parseRequest(() => readStrokeTrace(JSON.parse(stroke)), '笔迹轨迹无效。') };
}

export function registerPdfRoundtripRoutes(kit: hc.StudioRouteKit, db: Db, papers: ReturnType<typeof openCapturePapers>) {
  const host = hc.studioHost(db);
  const open = async (id: string, exporting = false) => {
    const { printed, issue } = await papers.pdfBasis(factId(id));
    const manifest = printed.pageLayoutManifest;
    if (!manifest) throw missing();
    const attemptId = await defaultPaperRunId(id);
    let clean = issue.cleanPdf;
    if (!clean) {
      if (!exporting) throw new hc.RequestError(409, '此发行记录还没有冻结的原版 PDF，请先重新导出。');
      const rendered = Buffer.from((await renderAnchoredExamPdf(manifest, attemptId, pdfPageMarks, papers.pdfImage)).bytes);
      clean = await papers.pdfFreeze(factId(id), manifest.layoutHash, hc.digest(rendered), rendered.toString('base64'));
    }
    const bytes = Buffer.from(clean.data, 'base64');
    if (hc.digest(bytes) !== clean.sha256) throw new hc.RequestError(409, '冻结的原版 PDF 摘要不匹配。');
    return { title: printed.title, attemptId, pageLayoutManifest: manifest, bytes };
  };
  kit.abortablePost('/api/capture/papers/:ulid/process/diagnostic', (input, signal, [id]) => papers.diagnosePdf({ ...input, issuanceId: id }, signal));
  kit.raw('POST', '/api/papers/export-pdf', async (req, res) => {
    const input = await hc.readJsonBody(req);
    const basis = typeof input.issuanceId === 'string' ? await papers.pdfBasis(factId(input.issuanceId)) : undefined;
    const directId = input.classroomId ?? input.paperId;
    const candidate = basis?.issue ?? (typeof directId === 'string' ? await host.snapshot(async tx => {
      const fact = await host.read(tx, 'storage').fact(factId(directId), { mode: 'following' });
      return { source: { id: fact.ref.id, rev: fact.ref.rev }, epoch: fact.accessEpoch, extraction: undefined };
    }) : undefined);
    if (!candidate) throw missing();
    const issued = basis?.printed.pageLayoutManifest ? basis.printed : await papers.issue({ source: candidate.source, epoch: candidate.epoch, layout: pdf, ...(candidate.extraction ? { extraction: candidate.extraction } : {}) });
    const document = await open(issued.issuanceId, true);
    sendPrivateBinary(res, 'application/pdf', Buffer.from(document.bytes), { 'Content-Disposition': 'attachment; filename="Mangekyo-paper.pdf"' });
  });
  kit.raw('POST', '/api/papers/return-pdf', async (req, res) => {
    const { bytes, trace, watermark } = await readReturn(req);
    await hc.runAbortable(res, async signal => {
      await host.snapshot(tx => assertDeletionWatermark(tx, watermark));
      const ready: (ReturnType<typeof preparePdfPage> & { process: PaperProcessPage })[] = [];
      const receipts: { page: number; slots: unknown[] }[] = [];
      let title = '';
      const time = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
      await extractReturnedPdf({
        bytes, protocol, signal: time,
        openTemplate: async anchor => {
          const template = await open(anchor.issuanceId);
          title = template.title;
          bindPdfStrokeTrace(trace, template.pageLayoutManifest.pages);
          return template;
        },
        consume: async page => {
          const item = preparePdfPage(page, title, trace);
          ready.push({ ...item, process: pdfPaperProcess(page, item.original.sha256) });
          receipts.push({
            page: page.anchor.page,
            slots: page.slots.map(({ slot }, i) => {
              const path = `/api/papers/return-pdf/${item.source}?slot=${i}&layer=`;
              return { ...slot, inkMaskRef: path + 'ink', redInkRef: path + 'red', ...(slot.slotKind === 'diagram_overlay' ? { compositeOverlayRef: path + 'overlay' } : {}) };
            }),
          });
        },
      }).catch(error => {
        if (error instanceof hc.RequestError) throw error;
        time.throwIfAborted();
        if (!(error instanceof Error)) throw error;
        throw new hc.RequestError(422, '无法定位回传卷面，请提交带四角定位标记的 PDF 或完整照片。');
      });
      if (trace?.pages.some(({ page }) => !receipts.some(r => r.page === page))) throw new hc.RequestError(422, '笔迹轨迹包含未回传的卷面。');
      const stored = await storePdfPages(db, papers, ready, watermark);
      const first = stored[0];
      if (!first) throw missing();
      res.setHeader('X-Deletion-Watermark', watermark);
      return { attemptId: first.runId, issuanceId: first.issuanceId, pages: stored.map((row, i) => ({ ...row, slots: receipts[i]?.slots })), reviewUrl: `/papers/issued?issuanceId=${first.issuanceId}` };
    }, 201);
  });
  kit.raw('GET', '/api/papers/return-pdf/:ulid', async (_req, res, [id], url) => {
    const layer = url.searchParams.get('layer');
    const rawSlot = url.searchParams.get('slot');
    if (!id || (layer !== 'ink' && layer !== 'red' && layer !== 'overlay') || !rawSlot || !/^\d{1,3}$/.test(rawSlot)) throw missing();
    const fact = await host.snapshot(tx => openFact(host.read(tx, 'storage'), factId(id)));
    const data = fact?.type === captureSourceType ? sourceEnvelope(fact.value) : undefined;
    const original = data?.originals[0];
    if (!data?.paperReturn || !data.pdfReturn || !original) throw missing();
    const { issuanceId, page } = data.paperReturn;
    const template = await open(issuanceId);
    const anchor: PdfAnchor = { issuanceId, page, attemptId: factId(template.attemptId), paperRev: template.pageLayoutManifest.paperRev, layoutHash: template.pageLayoutManifest.layoutHash };
    const image = await readPdfReturnSlot({ template, anchor, protocol, original: await hc.openIntakeObjects(db).read(id, original), warped: data.pdfReturn.warped, slotIndex: Number(rawSlot), layer });
    if (!image) throw missing();
    sendPrivateBinary(res, 'image/png', image);
  });
}
