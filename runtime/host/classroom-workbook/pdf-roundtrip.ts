import type { IncomingMessage } from 'node:http';
import { renderAnchoredExamPdf } from '@mangekyo/executor-document-extraction/pdf-return-extractor-export';
import { pdfPaperProcess } from '@mangekyo/executor-document-extraction/pdf-return-extractor-process';
import {
  extractReturnedPdf, readPdfReturnRasters, readPdfReturnSlot, type ExtractedPdfPage,
} from '@mangekyo/executor-document-extraction/pdf-return-extractor';
import {
  assertDeletionWatermark, assertUnburned, canonicalJsonString, commandId, factId, readAvailable, readFactType,
  type CommandId, type Db, type FactId, type FactReadOptions, type FactSnapshot, type Json, type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { classroomType } from '@mangekyo/module-activity/views/classroom-values';
import {
  bindPdfStrokeTrace, readStrokeTrace, type StrokeTrace,
} from '@mangekyo/module-capture/views/anchored-pdf-strokes';
import { pdfPageMarks, type PdfAnchor } from '@mangekyo/module-capture/views/anchored-pdf';
import { intakeFileLimit } from '@mangekyo/module-capture/views/intake-document';
import type { PaperProcessPage } from '@mangekyo/module-capture/views/paper-process';
import {
  defaultPaperRunId, paperReturnCaptureInput, type collectPaperInput, type paperCollectionReceipt,
} from '@mangekyo/module-capture/views/paper';
import { captureRef } from '@mangekyo/module-capture/views/parse';
import { anchoredPdfLayout as pdf, pdfReturnProtocol as protocol } from '@mangekyo/module-capture/views/pdf-return-protocol';
import { captureSourceCommand, captureSourceType, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import * as hc from '../core/index.ts';
import type { openCapturePapers, PaperStudioCommand } from './capture-papers.ts';
import { openFact, parseUlid, sendPrivateBinary } from './shared.ts';

type PdfPass = 'black' | 'correction';
export type PdfPageCommit = {
  readonly assignment: Pick<ReturnType<typeof collectPaperInput>, 'issuanceId' | 'marker'> & {
    readonly page: number; readonly original: 0;
  };
  readonly source: ReturnType<typeof factId>;
  readonly original: { readonly name: string; readonly mediaType: 'image/png'; readonly size: number; readonly sha256: string };
  readonly title: string;
  readonly process: PaperProcessPage;
  readonly pdfReturn: NonNullable<ReturnType<typeof sourceEnvelope>['pdfReturn']>;
  readonly redPixels: number;
  readonly pass?: PdfPass;
  readonly install: () => Promise<void>;
  readonly appendCorrection: <T>(
    slotPage: number, meta: PdfPageCommit['original'], run: (install: () => Promise<void>) => Promise<T>,
  ) => Promise<T>;
};

const missing = () => new hc.RequestError(404, '找不到已发行的 PDF 卷面。');
// 仅按本人事实类型为 PDF 来源选择用途。发行记录、回收原件和其他引用沿用原读取器。
export async function readPdfSource(tx: ReadTransaction, base: ReadContext, id: FactId, options: FactReadOptions) {
  const type = await readFactType(tx, id);
  const read = type === classroomType ? hc.teachingRead(tx) : base;
  const fact = await read.fact(id, options);
  if (fact.type !== type || fact.ref.learner !== tx.learner || fact.ref.id !== id) throw missing();
  return fact;
}

const multipartOverheadLimit = 4 * 1024 * 1024;
function mergeStrokeTraces(prior: StrokeTrace | undefined, next: StrokeTrace | undefined): StrokeTrace | undefined {
  if (!next) return prior;
  if (!prior) return next;
  try {
    const pages = next.pages.map(entry => {
      const prev = prior.pages.find(p => p.page === entry.page);
      if (!prev) return entry;
      const offset = Math.max(0, ...prev.strokes.flatMap(s => s.points.map(p => p.t)), ...prev.intervals.map(i => i.end)) + 1000;
      return {
        page: entry.page,
        strokes: [...prev.strokes, ...entry.strokes.map(s => ({ ...s, points: s.points.map(p => ({ ...p, t: p.t + offset })) }))],
        intervals: [...prev.intervals, ...entry.intervals.map(i => ({ ...i, start: i.start + offset, end: i.end + offset }))],
      };
    });
    return readStrokeTrace({ version: 1, pages: [...prior.pages.filter(p => !next.pages.some(n => n.page === p.page)), ...pages] });
  } catch {
    return next;
  }
}

export async function commitPdfPaperPage(
  page: PdfPageCommit,
  ctx: {
    readonly tx: ReadTransaction;
    readonly read: ReadContext;
    readonly command: PaperStudioCommand;
    readonly watermark: string;
    readonly revise: (prior: FactSnapshot, data: Json, cmdId: CommandId) => Promise<number>;
    readonly collect: (
      input: ReturnType<typeof collectPaperInput>,
    ) => Promise<{ readonly receipt: ReturnType<typeof paperCollectionReceipt> }>;
  },
) {
  const { source: id, assignment, original, pdfReturn } = page;
  const command = commandId(hc.stableId('anchored-pdf-return', id));
  await assertUnburned(ctx.tx, 'fact', [id]);
  await assertUnburned(ctx.tx, 'command', [command]);
  const baseRef = captureRef({ id, rev: 1 });
  const collect = async () => (await ctx.collect({ ...assignment, source: baseRef })).receipt;
  const prior = await openFact(ctx.read, id);
  if (!prior) {
    if (page.pass === 'correction') throw new hc.RequestError(409, '请先提交首次黑笔作答，再回传红笔订正。');
    const input = paperReturnCaptureInput(id, assignment, original, page.title, new Date().toISOString(), 'learning', page.process);
    await ctx.command(captureSourceCommand, { ...input, envelope: { ...input.envelope, pdfReturn } }, command, ctx.watermark);
    await page.install();
    return { ...await collect(), source: baseRef, created: true, blackPassSha256: original.sha256 };
  }
  const data = prior.type === captureSourceType ? sourceEnvelope(prior.value) : undefined;
  const blackOrig = data?.originals[0];
  if (!data?.pdfReturn || !blackOrig) throw new hc.RequestError(409, '这页已回收，请核对原来的回执。');
  const corrections = hc.readPdfCorrectionPasses(data);
  const correctionReceipt = async (source: ReturnType<typeof captureRef>) => ({
    ...await collect(), source, created: false, correctionPass: true,
    blackPassSha256: blackOrig.sha256, redPassSha256: original.sha256,
  });
  if (blackOrig.sha256 === original.sha256) {
    if (page.pass === 'correction') throw new hc.RequestError(409, '这页与首做原图完全一致，未检测到订正层。');
    if (
      data.pdfReturn.warped !== pdfReturn.warped ||
      (pdfReturn.strokeTrace !== undefined &&
        canonicalJsonString(data.pdfReturn.strokeTrace ?? null) !== canonicalJsonString(pdfReturn.strokeTrace))
    ) throw new hc.RequestError(409, '这页已回收，请核对原来的回执。');
    const lastRed = corrections.at(-1)?.sha256;
    return {
      ...await collect(), source: baseRef, created: false,
      blackPassSha256: blackOrig.sha256, ...(lastRed ? { redPassSha256: lastRed } : {}),
    };
  }
  if (corrections.some(o => o.sha256 === original.sha256)) {
    if (page.pass === 'black') throw new hc.RequestError(409, '这页已回收，请核对原来的回执。');
    return correctionReceipt(captureRef({ id, rev: prior.ref.rev }));
  }
  const slotPage = corrections.length + 2;
  if (page.pass === 'black' || (page.pass !== 'correction' && page.redPixels <= 0) || slotPage > 16) {
    throw new hc.RequestError(409, '这页已回收，请核对原来的回执。');
  }
  const corrMeta = { ...original, name: `page-${assignment.page}-correction-${slotPage}.png` };
  const passMeta: hc.PdfCorrectionPass = {
    slotPage, ...corrMeta, recordedAt: new Date().toISOString(), warped: pdfReturn.warped, blackPassSha256: blackOrig.sha256,
  };
  const corrBlock = {
    id: `pdf-correction-pass-${slotPage}`, parentId: null,
    body: {
      kind: 'capture' as const, layer: 'correction' as const, status: 'known' as const,
      contentHash: original.sha256, crop_ref: { original: 0, page: 1, bbox: [0, 0, 1, 1] as const },
      text: JSON.stringify(passMeta),
    },
  };
  const strokeTrace = mergeStrokeTraces(data.pdfReturn.strokeTrace, pdfReturn.strokeTrace);
  const nextEnv = sourceEnvelope({
    ...data, unit: { ...data.unit, blocks: [...data.unit.blocks, corrBlock] },
    pdfReturn: { warped: data.pdfReturn.warped, ...(strokeTrace ? { strokeTrace } : {}) },
  });
  const corrCmd = commandId(hc.stableId('anchored-pdf-correction', id, original.sha256));
  await assertUnburned(ctx.tx, 'command', [corrCmd]);
  const nextRev = await page.appendCorrection(slotPage, corrMeta, async install => {
    const rev = await ctx.revise(prior, nextEnv as unknown as Json, corrCmd);
    await install();
    return rev;
  });
  return correctionReceipt(captureRef({ id, rev: nextRev }));
}

function preparePdfPage(
  { anchor: { issuanceId: issued, attemptId, page: pageNo }, original: bytes, warped, slots }: ExtractedPdfPage,
  title: string, trace: StrokeTrace | undefined, pass: PdfPass | undefined,
) {
  const issuanceId = factId(issued), strokePage = trace?.pages.find(entry => entry.page === pageNo);
  return {
    source: factId(hc.stableId('anchored-pdf-page', issuanceId, attemptId, String(pageNo))),
    assignment: { issuanceId, page: pageNo, original: 0 as const, marker: { issuanceId, page: pageNo } },
    original: { name: `page-${pageNo}.png`, mediaType: 'image/png' as const, size: bytes.length, sha256: hc.digest(bytes) },
    title, bytes, redPixels: slots.reduce((sum, s) => sum + s.redPixels, 0), ...(pass ? { pass } : {}),
    pdfReturn: { warped, ...(strokePage ? { strokeTrace: { version: 1 as const, pages: [strokePage] } } : {}) },
  };
}

function storePdfPages(
  db: Db,
  papers: Pick<ReturnType<typeof openCapturePapers>, 'pdfCommit'>,
  pages: readonly (Omit<PdfPageCommit, 'install' | 'appendCorrection'> & { readonly bytes: Buffer })[],
  watermark: string,
) {
  const objects = hc.openIntakeObjects(db);
  const stage = (index: number, ready: readonly PdfPageCommit[]): ReturnType<typeof papers.pdfCommit> => {
    const page = pages[index];
    if (!page) return papers.pdfCommit(ready, watermark);
    const appendCorrection: PdfPageCommit['appendCorrection'] = (slotPage, meta, run) =>
      objects.appendOriginals(page.source, slotPage, [{ bytes: page.bytes, original: meta }], (_, install) => run(install));
    return objects.withOriginal(page.source, page.bytes, page.original, (_, install) =>
      stage(index + 1, [...ready, { ...page, install, appendCorrection }]),
    );
  };
  return stage(0, []);
}

function parsePdfPass(raw: unknown): PdfPass | undefined {
  if (raw == null || raw === '') return undefined;
  if (raw === 'black' || raw === 'correction') return raw;
  throw new hc.RequestError(400, '回传轮次参数无效。');
}

async function readReturn(req: IncomingMessage, url: URL) {
  const type = req.headers['content-type'] ?? '';
  const watermark = hc.submittedWatermark({ deletionWatermark: req.headers['x-deletion-watermark'] });
  const queryPass = parsePdfPass(url.searchParams.get('pass'));
  if (/^(application\/(pdf|octet-stream)|image\/(png|jpeg|heic|heif|webp))(?:;|$)/i.test(type)) {
    return { bytes: await hc.readBody(req, intakeFileLimit), watermark, trace: undefined, pass: queryPass };
  }
  if (!/^multipart\/form-data\s*;/i.test(type)) throw new hc.RequestError(415, '请上传标注 PDF 或完整卷面照片。');
  const raw = await hc.readBody(req, intakeFileLimit + multipartOverheadLimit);
  const form = await new Response(new Uint8Array(raw), { headers: { 'Content-Type': type } }).formData().catch(() => null);
  const file = form?.get('file'), stroke = form?.get('strokeTrace'), rawPass = form?.get('pass');
  if (
    !(file instanceof File) || !file.size || form?.getAll('file').length !== 1 ||
    (stroke != null && (typeof stroke !== 'string' || form?.getAll('strokeTrace').length !== 1)) ||
    (rawPass != null && (typeof rawPass !== 'string' || form?.getAll('pass').length !== 1))
  ) throw new hc.RequestError(400, '缺少卷面文件或笔迹轨迹无效。');
  if (file.size > intakeFileLimit) throw new hc.RequestError(413, '文件超过 25 MiB。');
  if (raw.length - file.size > multipartOverheadLimit) throw new hc.RequestError(413, '上传表单附加内容过长。');
  return {
    bytes: Buffer.from(await file.arrayBuffer()), watermark, pass: parsePdfPass(rawPass) ?? queryPass,
    trace: stroke == null ? undefined : hc.parseRequest(() => readStrokeTrace(JSON.parse(stroke)), '笔迹轨迹无效。'),
  };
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
  kit.post('/api/capture/papers/:ulid/process/diagnostic', (input, [id]) =>
    papers.diagnosePdf({ ...input, issuanceId: id }), kit.pendingStatus);
  kit.raw('POST', '/api/papers/export-pdf', async (req, res) => {
    const input = await hc.readJsonBody(req);
    const keys = ['issuanceId', 'classroomId', 'paperId'].filter(key => input[key] !== undefined);
    const key = keys[0];
    if (!key || keys.length !== 1) throw new hc.RequestError(400, '请指定唯一的导出来源。');
    const id = parseUlid(input[key], '导出来源标识无效。', key);
    const basis = key === 'issuanceId' ? await papers.pdfBasis(id) : undefined;
    const candidate = basis?.issue ?? await host.snapshot(async tx => {
      const fact = await readAvailable(() => readPdfSource(tx, hc.storageRead(tx), id, { mode: 'following' }));
      if (!fact || (fact.type === classroomType) !== (key === 'classroomId')) {
        throw new hc.RequestError(404, '找不到当前可导出的卷面来源。');
      }
      return { source: { id, rev: fact.ref.rev }, epoch: fact.accessEpoch, extraction: undefined };
    });
    const issued = basis?.printed.pageLayoutManifest
      ? basis.printed
      : await papers.issue({
          source: candidate.source,
          epoch: candidate.epoch,
          layout: pdf,
          ...(candidate.extraction ? { extraction: candidate.extraction } : {}),
        });
    const document = await open(issued.issuanceId, true);
    sendPrivateBinary(res, 'application/pdf', document.bytes, {
      'Content-Disposition': 'attachment; filename="Mangekyo-paper.pdf"',
    });
  });
  kit.raw('POST', '/api/papers/return-pdf', async (req, res, _params, url) => {
    const { bytes, trace, watermark, pass } = await readReturn(req, url);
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
          const item = preparePdfPage(page, title, trace, pass);
          ready.push({ ...item, process: pdfPaperProcess(page, item.original.sha256) });
          receipts.push({
            page: page.anchor.page,
            slots: page.slots.map(({ slot }, i) => {
              const path = `/api/papers/return-pdf/${item.source}?slot=${i}&layer=`;
              return {
                ...slot, cleanRef: path + 'clean', inkMaskRef: path + 'ink',
                redInkRef: path + 'red', compositeOverlayRef: path + 'overlay',
              };
            }),
          });
        },
      }).catch(error => {
        if (error instanceof hc.RequestError) throw error;
        time.throwIfAborted();
        if (!(error instanceof Error)) throw error;
        throw new hc.RequestError(422, '无法定位回传卷面，请提交带四角定位标记的 PDF 或完整照片。');
      });
      if (trace?.pages.some(({ page }) => !receipts.some(r => r.page === page)))
        throw new hc.RequestError(422, '笔迹轨迹包含未回传的卷面。');
      const stored = await storePdfPages(db, papers, ready, watermark), first = stored[0];
      if (!first) throw missing();
      res.setHeader('X-Deletion-Watermark', watermark);
      return {
        attemptId: first.runId, issuanceId: first.issuanceId,
        pages: stored.map((row, i) => ({ ...row, slots: receipts[i]?.slots })),
        reviewUrl: `/papers/issued?issuanceId=${first.issuanceId}`,
      };
    }, 201);
  });
  kit.raw('GET', '/api/papers/return-pdf/:ulid', async (_req, res, [id], url) => {
    const layer = url.searchParams.get('layer'), rawSlot = url.searchParams.get('slot');
    if (!id || (layer !== 'clean' && layer !== 'ink' && layer !== 'red' && layer !== 'overlay') || !rawSlot || !/^\d{1,3}$/.test(rawSlot))
      throw missing();
    const fact = await host.snapshot(tx => openFact(host.read(tx, 'storage'), factId(id)));
    const data = fact?.type === captureSourceType ? sourceEnvelope(fact.value) : undefined;
    const original = data?.originals[0];
    if (!data?.paperReturn || !data.pdfReturn || !original) throw missing();
    const { issuanceId, page } = data.paperReturn, template = await open(issuanceId);
    const anchor: PdfAnchor = {
      issuanceId, page, attemptId: factId(template.attemptId),
      paperRev: template.pageLayoutManifest.paperRev, layoutHash: template.pageLayoutManifest.layoutHash,
    };
    const objects = hc.openIntakeObjects(db);
    const corr = hc.readPdfCorrectionPasses(data).at(-1);
    const correction = corr && (layer === 'red' || layer === 'overlay')
      ? await objects.readPage(id, corr.slotPage, corr) : undefined;
    const image = await readPdfReturnSlot({
      template, anchor, protocol, warped: data.pdfReturn.warped, slotIndex: Number(rawSlot), layer,
      original: layer === 'clean' ? Buffer.alloc(0) : await objects.read(id, original),
      ...(correction ? { correction, correctionWarped: corr!.warped } : {}),
    });
    if (!image) throw missing();
    sendPrivateBinary(res, 'image/png', image);
  });
}
