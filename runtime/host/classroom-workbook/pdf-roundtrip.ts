import type { IncomingMessage } from 'node:http';
import {
  pagePixelBox,
  paperImageIsBlurry,
  resolvePaperCrop,
  type PaperImage,
  type PixelBox,
} from '../../../executors/document-extraction/paper-extraction.ts';
import { readPdfProcessVision } from '../../../executors/document-extraction/paper-process-vision.ts';
import { renderAnchoredExamPdf } from '../../../executors/document-extraction/pdf-return-extractor-export.ts';
import {
  enclosePdfBoxes,
  pdfDiagnosticRasters,
  pdfMarkOwner,
  pdfPaperProcess,
  pdfStepHasInk,
  type PdfDiagnosticSlot,
} from '../../../executors/document-extraction/pdf-return-extractor-process.ts';
import { pdfRasterPng } from '../../../executors/document-extraction/pdf-return-extractor-raster.ts';
import {
  extractReturnedPdf,
  readPdfReturnRasters,
  readPdfReturnSlot,
  type ExtractedPdfPage,
} from '../../../executors/document-extraction/pdf-return-extractor.ts';
import { listEffectLabels } from '../../../kernel/src/commands/fact-queries.ts';
import {
  canonicalJsonString,
  commandId,
  factId,
  type Db,
  type Json,
  type ReadContext,
  type ReadTransaction,
} from '../../../kernel/src/host-api.ts';
import { assertDeletionWatermark, assertUnburned, deletionWatermark } from '../../../kernel/src/lifecycle.ts';
import { runEffect } from '../../../kernel/src/work/index.ts';
import { bindPdfStrokeTrace, readStrokeTrace, type StrokeTrace } from '../../../modules/capture/anchored-pdf-strokes.ts';
import { pdfPageMarks, type PdfAnchor } from '../../../modules/capture/anchored-pdf.ts';
import { intakeFileLimit } from '../../../modules/capture/views/intake-document.ts';
import { paperProcessDecoders } from '../../../modules/capture/paper-process-decode.ts';
import {
  paperBox,
  paperProcessQuestion,
  paperRedLoss,
  type PaperPageItem,
  type PaperProcessPage,
} from '../../../modules/capture/paper-process.ts';
import {
  defaultPaperRunId,
  paperReturnCaptureInput,
  type collectPaperInput,
  type paperCollectionReceipt,
} from '../../../modules/capture/paper.ts';
import { captureObject, captureRef } from '../../../modules/capture/parse.ts';
import type { readPdfDiagnosticPage } from '../../../modules/capture/pdf-diagnostic-target.ts';
import { anchoredPdfLayout as pdf, pdfReturnProtocol as protocol } from '../../../modules/capture/pdf-return-protocol.ts';
import { captureSourceCommand, captureSourceType, sourceEnvelope } from '../../../modules/capture/source.ts';
import * as hc from '../core/index.ts';
import type { openCapturePapers, PaperStudioCommand } from './capture-papers.ts';
import { openFact, sendPrivateBinary } from './shared.ts';

export type PdfPageCommit = {
  readonly assignment: Pick<ReturnType<typeof collectPaperInput>, 'issuanceId' | 'marker'> & {
    readonly page: number;
    readonly original: 0;
  };
  readonly source: ReturnType<typeof factId>;
  readonly original: { readonly name: string; readonly mediaType: 'image/png'; readonly size: number; readonly sha256: string };
  readonly title: string;
  readonly process: PaperProcessPage;
  readonly pdfReturn: NonNullable<ReturnType<typeof sourceEnvelope>['pdfReturn']>;
  readonly install: () => Promise<void>;
};

const missing = () => new hc.RequestError(404, '找不到已发行的 PDF 卷面。');
const multipartOverheadLimit = 4 * 1024 * 1024;

export async function commitPdfPaperPage(
  page: PdfPageCommit,
  ctx: {
    readonly tx: ReadTransaction;
    readonly read: ReadContext;
    readonly command: PaperStudioCommand;
    readonly watermark: string;
    readonly collect: (
      input: ReturnType<typeof collectPaperInput>,
    ) => Promise<{ readonly receipt: ReturnType<typeof paperCollectionReceipt> }>;
  },
) {
  const { source: id, assignment, original, pdfReturn } = page;
  const command = commandId(hc.stableId('anchored-pdf-return', id));
  await assertUnburned(ctx.tx, 'fact', [id]);
  await assertUnburned(ctx.tx, 'command', [command]);
  const source = captureRef({ id, rev: 1 });
  const prior = await openFact(ctx.read, id, { mode: 'pinned', rev: source.rev });
  if (prior) {
    const data = prior.type === captureSourceType ? sourceEnvelope(prior.value) : undefined;
    if (
      data?.originals[0]?.sha256 !== original.sha256 ||
      data.pdfReturn?.warped !== pdfReturn.warped ||
      (pdfReturn.strokeTrace !== undefined &&
        canonicalJsonString(data.pdfReturn.strokeTrace ?? null) !== canonicalJsonString(pdfReturn.strokeTrace))
    ) {
      throw new hc.RequestError(409, '这页已回收，请核对原来的回执。');
    }
  } else {
    const input = paperReturnCaptureInput(id, assignment, original, page.title, new Date().toISOString(), 'learning', page.process);
    await ctx.command(captureSourceCommand, { ...input, envelope: { ...input.envelope, pdfReturn } }, command, ctx.watermark);
    await page.install();
  }
  return { ...(await ctx.collect({ ...assignment, source })).receipt, source, created: !prior };
}

function preparePdfPage(
  { anchor: { issuanceId: issued, attemptId, page: pageNo }, original: bytes, warped }: ExtractedPdfPage,
  title: string,
  trace: StrokeTrace | undefined,
) {
  const issuanceId = factId(issued);
  const strokePage = trace?.pages.find(entry => entry.page === pageNo);
  return {
    source: factId(hc.stableId('anchored-pdf-page', issuanceId, attemptId, String(pageNo))),
    assignment: { issuanceId, page: pageNo, original: 0 as const, marker: { issuanceId, page: pageNo } },
    original: { name: `page-${pageNo}.png`, mediaType: 'image/png' as const, size: bytes.length, sha256: hc.digest(bytes) },
    title,
    bytes,
    pdfReturn: { warped, ...(strokePage ? { strokeTrace: { version: 1 as const, pages: [strokePage] } } : {}) },
  };
}

function storePdfPages(
  db: Db,
  papers: Pick<ReturnType<typeof openCapturePapers>, 'pdfCommit'>,
  pages: readonly (Omit<PdfPageCommit, 'install'> & { readonly bytes: Buffer })[],
  watermark: string,
) {
  const objects = hc.openIntakeObjects(db);
  const stage = (index: number, ready: readonly PdfPageCommit[]): ReturnType<typeof papers.pdfCommit> => {
    const page = pages[index];
    return !page
      ? papers.pdfCommit(ready, watermark)
      : objects.withOriginal(page.source, page.bytes, page.original, (_, install) => stage(index + 1, [...ready, { ...page, install }]));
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
  if (
    !(file instanceof File) ||
    !file.size ||
    form?.getAll('file').length !== 1 ||
    (stroke != null && (typeof stroke !== 'string' || form?.getAll('strokeTrace').length !== 1))
  ) {
    throw new hc.RequestError(400, '缺少卷面文件或笔迹轨迹无效。');
  }
  if (file.size > intakeFileLimit) throw new hc.RequestError(413, '文件超过 25 MiB。');
  if (raw.length - file.size > multipartOverheadLimit) throw new hc.RequestError(413, '上传表单附加内容过长。');
  return {
    bytes: Buffer.from(await file.arrayBuffer()),
    watermark,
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
  kit.abortablePost('/api/capture/papers/:ulid/process/diagnostic', (input, signal, [id]) =>
    papers.diagnosePdf({ ...input, issuanceId: id }, signal),
  );
  kit.raw('POST', '/api/papers/export-pdf', async (req, res) => {
    const input = await hc.readJsonBody(req);
    const basis = typeof input.issuanceId === 'string' ? await papers.pdfBasis(factId(input.issuanceId)) : undefined;
    const directId = input.classroomId ?? input.paperId;
    const candidate =
      basis?.issue ??
      (typeof directId === 'string'
        ? await host.snapshot(async tx => {
            const fact = await host.read(tx, 'storage').fact(factId(directId), { mode: 'following' });
            return { source: { id: fact.ref.id, rev: fact.ref.rev }, epoch: fact.accessEpoch, extraction: undefined };
          })
        : undefined);
    if (!candidate) throw missing();
    const issued = basis?.printed.pageLayoutManifest
      ? basis.printed
      : await papers.issue({
          source: candidate.source,
          epoch: candidate.epoch,
          layout: pdf,
          ...(candidate.extraction ? { extraction: candidate.extraction } : {}),
        });
    const document = await open(issued.issuanceId, true);
    sendPrivateBinary(res, 'application/pdf', Buffer.from(document.bytes), {
      'Content-Disposition': 'attachment; filename="Mangekyo-paper.pdf"',
    });
  });
  kit.raw('POST', '/api/papers/return-pdf', async (req, res) => {
    const { bytes, trace, watermark } = await readReturn(req);
    await hc.runAbortable(
      res,
      async signal => {
        await host.snapshot(tx => assertDeletionWatermark(tx, watermark));
        const ready: (ReturnType<typeof preparePdfPage> & { process: PaperProcessPage })[] = [];
        const receipts: { page: number; slots: unknown[] }[] = [];
        let title = '';
        const time = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
        await extractReturnedPdf({
          bytes,
          protocol,
          signal: time,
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
                return {
                  ...slot,
                  inkMaskRef: path + 'ink',
                  redInkRef: path + 'red',
                  ...(slot.slotKind === 'diagram_overlay' ? { compositeOverlayRef: path + 'overlay' } : {}),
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
        const stored = await storePdfPages(db, papers, ready, watermark);
        const first = stored[0];
        if (!first) throw missing();
        res.setHeader('X-Deletion-Watermark', watermark);
        return {
          attemptId: first.runId,
          issuanceId: first.issuanceId,
          pages: stored.map((row, i) => ({ ...row, slots: receipts[i]?.slots })),
          reviewUrl: `/papers/issued?issuanceId=${first.issuanceId}`,
        };
      },
      201,
    );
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
    const anchor: PdfAnchor = {
      issuanceId,
      page,
      attemptId: factId(template.attemptId),
      paperRev: template.pageLayoutManifest.paperRev,
      layoutHash: template.pageLayoutManifest.layoutHash,
    };
    const image = await readPdfReturnSlot({
      template,
      anchor,
      protocol,
      original: await hc.openIntakeObjects(db).read(id, original),
      warped: data.pdfReturn.warped,
      slotIndex: Number(rawSlot),
      layer,
    });
    if (!image) throw missing();
    sendPrivateBinary(res, 'image/png', image);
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

function decodeSteps(row: Record<string, unknown>, page: PaperProcessPage, slot: PdfDiagnosticSlot, bbox: PixelBox) {
  const { index, number } = slot.slot;
  try {
    const question = paperProcessDecoders.question(row, page, {
      index,
      number,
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
    const prior = groups.get(slot.index);
    groups.set(slot.index, {
      bbox: prior ? enclosePdfBoxes(prior.bbox, bbox) : bbox,
      results: [...(prior?.results ?? []), results[i]?.result ?? 'unknown'],
    });
  }
  return [...groups].map(
    ([index, { bbox, results }]): PaperPageItem => ({
      index,
      bbox,
      number: String(index),
      result: results.includes('incorrect')
        ? 'incorrect'
        : results.every(r => r === 'blank')
          ? 'blank'
          : results.every(r => r === 'correct')
            ? 'correct'
            : 'unknown',
    }),
  );
}

const diagnosticSnapshotKey = ({ fact, issuingSource, issuance, run, original, process, issue }: DiagnosticPage) =>
  canonicalJsonString({
    run: [run.ref.id, run.accessEpoch],
    receipt: [fact.ref.id, fact.ref.rev, fact.accessEpoch],
    issuance: [issuance.ref.id, issuance.ref.rev, issuance.accessEpoch],
    issuingSource: [issuingSource.ref.id, issuingSource.ref.rev, issuingSource.accessEpoch],
    page: process.page,
    sha256: original.sha256,
    layoutHash: issue.pdfSnapshot?.layoutHash ?? null,
  });

export async function diagnosePdfReturnPage(db: Db, open: (tx: ReadTransaction) => Promise<DiagnosticPage>, signal: AbortSignal) {
  const host = hc.studioHost(db);
  const { basis, watermark } = await host.snapshot(async tx => {
    const basis = await open(tx);
    if (!basis.pdfReturn.diagnostic && (await listEffectLabels(tx, 'session', basis.fact.ref.id)).has('pdf-process-vision-v1')) {
      throw new hc.RequestError(409, '这页有旧版诊断发送记录，无法确认是否可以安全重试。', 'pdf_diagnostic_outcome_unknown');
    }
    return { basis, watermark: await deletionWatermark(tx) };
  });
  if (basis.pdfReturn.diagnostic) return undefined;
  const { fact, issuance, issue, run, original, process, pdfReturn } = basis;
  const [manifest, clean] = [issue.pdfSnapshot, issue.cleanPdf];
  if (!manifest || !clean) throw new hc.RequestError(409, '缺少冻结的原版 PDF。');
  const cleanBytes = Buffer.from(clean.data, 'base64');
  if (hc.digest(cleanBytes) !== clean.sha256) throw new hc.RequestError(409, '冻结的原版 PDF 摘要不匹配。');
  const frozen = diagnosticSnapshotKey(basis);
  const authorize = async (tx: ReadTransaction) => {
    await assertDeletionWatermark(tx, watermark);
    if (diagnosticSnapshotKey(await open(tx)) !== frozen) throw new hc.RequestError(409, '回收原件或发卷授权已变更，请重新打开复盘。');
  };
  const originalBytes = await hc.openIntakeObjects(db).read(fact.ref.id, original);
  if (pdfReturn.warped && (await paperImageIsBlurry(originalBytes, process)))
    throw new hc.RequestError(422, '原页过于模糊，请重新拍摄。', 'pdf_diagnostic_blurred');
  const rasters = await readPdfReturnRasters({
    template: { bytes: cleanBytes, attemptId: run.ref.id, pageLayoutManifest: manifest },
    anchor: {
      issuanceId: issuance.ref.id,
      page: process.page,
      attemptId: run.ref.id,
      paperRev: manifest.paperRev,
      layoutHash: manifest.layoutHash,
    },
    original: originalBytes,
    signal,
  });
  const raster = pdfDiagnosticRasters({ ...rasters, photo: pdfReturn.warped, protocol });
  const fullStage: DiagnosticStage = { bbox: raster.bbox, slots: raster.slots, verifyMarks: true };
  let coarse: ReturnType<typeof readPdfStageReceipt> = decodePdfStage({ slots: [] }, process, raster, fullStage);
  const refined = new Map<number, DiagnosticPage['process']['questions'][number]>();

  if (raster.slots.some(slot => slot.blackPixels > 8)) {
    const target = await hc.resolveVisionIntakeTarget();
    if (!target) throw new hc.RequestError(409, '请先在设置中配置视觉模型。');
    const recognize = async (image: PaperImage, stage: DiagnosticStage, red?: Buffer) => {
      const [left, top, right, bottom] = stage.bbox;
      const slots = stage.slots.map(({ slot, position, bbox: [l, t, r, b] }) => ({
        slot: position,
        number: slot.number,
        bbox: [
          Math.floor(((l - left) * 1000) / (right - left)),
          Math.floor(((t - top) * 1000) / (bottom - top)),
          Math.ceil(((r - left) * 1000) / (right - left)),
          Math.ceil(((b - top) * 1000) / (bottom - top)),
        ] as const,
      }));
      const baseStep = hc.stableId('pdf-process-stage', issuance.ref.id, stage.verifyMarks ? 'page' : String(stage.slots[0]?.slot.index));
      const input = {
        frozen,
        bbox: stage.bbox,
        slots,
        imageSha256: hc.digest(Buffer.from(image.data, 'base64')),
        redSha256: red ? hc.digest(red) : null,
      } as unknown as Json;
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        let sentHere = false;
        const effect = await runEffect(
          db,
          {
            learner: host.learner,
            ownerKind: 'session',
            ownerId: fact.ref.id,
            label: 'pdf-process-vision-v2',
            input,
            stepKey: attempt === 0 ? baseStep : hc.stableId('pdf-process-empty-retry', baseStep, String(attempt)),
          },
          async (_id, checkDispatch) => {
            sentHere = true;
            const output = await readPdfProcessVision(image, {
              slots,
              stage: stage.verifyMarks ? 'page' : 'question',
              signal,
              visionConfig: target.config,
              ...(red ? { annotationUrl: `data:image/png;base64,${red.toString('base64')}` } : {}),
              parse: value => decodePdfStage(value, process, raster, stage) as unknown as Json,
              fetch: (url, init) =>
                hc.dispatchLockedEffect(
                  db,
                  host.learner,
                  checkDispatch,
                  authorize,
                  () => fetch(url, init),
                  started => started,
                ),
            });
            if (output.kind === 'empty') return { kind: 'empty' };
            const { output: rows, usage } = output.result;
            return {
              kind: 'read',
              rows,
              trace: {
                route: target.route,
                model: target.config.model,
                durationMs: usage.durationMs,
                inputTokens: usage.inputTokens ?? null,
                outputTokens: usage.outputTokens ?? null,
              },
            };
          },
          authorize,
        );
        if (effect.kind !== 'done' || !effect.result || typeof effect.result !== 'object' || !('kind' in effect.result)) {
          throw new hc.RequestError(409, '这次视觉请求的结果尚未确认。', 'pdf_diagnostic_outcome_unknown');
        }
        if (effect.result.kind === 'read' && 'rows' in effect.result) return readPdfStageReceipt(effect.result.rows, process);
        if (effect.result.kind !== 'empty')
          throw new hc.RequestError(409, '这次视觉请求的结果尚未确认。', 'pdf_diagnostic_outcome_unknown');
        if (sentHere) throw new hc.RequestError(409, '视觉模型返回了空响应。请再次点击「分析本页笔迹」重试。', 'pdf_diagnostic_empty');
      }
    };
    const [preview, red] = await Promise.all([
      pdfRasterPng(raster.answer, pageSideLimit),
      raster.redPixels > 8 ? pdfRasterPng(raster.annotation, pageSideLimit) : undefined,
    ]);
    coarse = await recognize({ mediaType: 'image/png', data: preview.toString('base64') }, fullStage, red);
    const wrong = pdfClassifiedItems(raster, coarse)
      .filter(item => item.result === 'incorrect')
      .slice(0, 3);
    if (wrong.length) {
      const pageBytes = await pdfRasterPng(raster.answer);
      const maskedPage = { mediaType: 'image/png', bytes: pageBytes, sha256: hc.digest(pageBytes) };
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
    itemId,
    slotId,
    question: refined.get(position) ?? coarse[i]?.question ?? { index, number, steps: [], audits: [] },
    ...(coarse[i]?.observedLoss ? { observedLoss: coarse[i]!.observedLoss } : {}),
  }));
  return { basis, watermark, diagnostic, items: pdfClassifiedItems(raster, coarse), authorize };
}
