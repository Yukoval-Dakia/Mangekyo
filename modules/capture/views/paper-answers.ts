import { derivationId, FactNotFoundError, learnerId, type FactId, type FactWrite, type ReadContext } from '@mangekyo/kernel';
import { summarizeStrokeHotspots } from './anchored-pdf-strokes.ts';
import { clarificationRegion, cropKey, firstAnswerBlocks, layeredExtractionSlot, mayExtract, layeredBlocks,
  type LayeredExtractionValue } from './extraction.ts';
import { reconcileAnswerRegions } from './paper-answer-regions.ts';
import { defaultPaperRunId, openIssuedPaper, paperRun, paperRunType, readIssuedPaperBasis } from './paper.ts';
import { projectPdfProcess } from './pdf-process-diagnostic.ts';
import { captureId, captureInt, captureObject as object, captureRef, captureText as text, compact, sha256 } from './parse.ts';
import { captureSourceType, sourceEnvelope, validSourceCropPage, type Block } from './source.ts';

type PaperRunRequest = { readonly issuanceId: FactId; readonly runId?: FactId; readonly extraction?: 'saved' | 'layered' };
type CollectedPage = ReturnType<typeof paperRun>['pages'][number];
type QuestionAnchor = Awaited<ReturnType<typeof openIssuedPaper>>['questionAnchors'][number];
const check = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };
const sorted = (run: ReturnType<typeof paperRun>) => run.pages.toSorted((a, b) => a.number - b.number);
async function openRun(read: ReadContext, req: PaperRunRequest, allowUnsubmitted = false) {
  const id = req.runId ?? await defaultPaperRunId(req.issuanceId);
  const fact = await read.fact(id, { mode: 'following' }).catch(err =>
    (allowUnsubmitted && req.runId === undefined && err instanceof FactNotFoundError ? null : Promise.reject(err)));
  check(!fact || fact.type === paperRunType, '找不到纸卷作答。');
  const run: ReturnType<typeof paperRun> = fact ? paperRun(fact.value) : { issuanceId: req.issuanceId, pages: [] };
  check(run.issuanceId === req.issuanceId, '回收与发卷不匹配。');
  const { issue, print } = await readIssuedPaperBasis(read, run.issuanceId);
  return { id, run, issuingSource: issue.source, printed: await print(), revision: fact?.ref.rev ?? null };
}
async function openPage(
  read: ReadContext, page: CollectedPage, runId: FactId, questions: readonly QuestionAnchor[], extraction: PaperRunRequest['extraction'],
) {
  const fact = await read.fact(page.source.id, { mode: 'following' });
  check(fact.type === captureSourceType && fact.ref.rev >= page.source.rev, '回收原件版本不符。');
  const source = sourceEnvelope(fact.value);
  check(source.kind === 'paper-return' && source.originals[page.original]?.sha256 === page.hash, '回收原图已变更。');
  const slot = { learner: fact.ref.learner, type: layeredExtractionSlot, key: fact.ref.id };
  const authorized = mayExtract(fact);
  const snap = extraction === 'layered' && authorized ? await read.slot<LayeredExtractionValue>(slot, { mode: 'following' }) : null;
  check(!snap || (snap.slot.learner === slot.learner && snap.slot.type === slot.type && snap.slot.key === slot.key), '分层抽取与回收原件不匹配。');
  const basis = snap ? { mode: 'layered' as const, derivationId: snap.id } : { mode: 'saved' as const, derivationId: null };
  if (!authorized) return { fact, source, blocks: [] as readonly Block[], basis };
  const allowed = new Set(questions.filter(q => q.pages.includes(page.number)).map(q => q.itemId));
  const accept = (b: Block) => Boolean(b.body.crop_ref?.original === page.original && validSourceCropPage(b.body.crop_ref, source.originals)
    && b.body.itemId && allowed.has(b.body.itemId) && b.body.slotId);
  const process = source.paperProcess?.find(e => e.page === page.number && e.sha256 === page.hash);
  const byItem = new Map(questions.map(q => [q.itemId, q.number])), blocks = new Map<string, Block>();
  const extracted = layeredBlocks(fact, source, snap?.outcome ?? null)?.merged ?? source.unit.blocks;
  for (const block of firstAnswerBlocks(extracted)) {
    if (!accept(block)) continue;
    const obs = process?.questions.find(e => e.index === byItem.get(block.body.itemId ?? ''));
    if (process?.state === 'blurred' || obs?.steps.some(s => s.ink === 'red' || s.ink === 'unknown' || s.trace !== 'clear')) continue;
    const key = cropKey(block)!, prior = blocks.get(key);
    check(!prior || (prior.body.itemId === block.body.itemId && prior.body.slotId === block.body.slotId), '同一手写区域识别出冲突题位。');
    if (!prior || (prior.body.status === 'known' && block.body.status === 'unknown')) blocks.set(key, block);
  }
  const edits = (source.paperAnswerEdits ?? []).filter(e => e.runId === runId && accept(e.block)).map(e => e.block);
  return { fact, source, blocks: reconcileAnswerRegions([...blocks.values()], edits), basis };
}
export async function readPaperProcessRun(read: ReadContext, request: PaperRunRequest) {
  const { id, run, printed, revision, issuingSource } = await openRun(read, request, true), pages = [];
  for (const page of sorted(run)) {
    const fact = await read.fact(page.source.id, { mode: 'following' });
    if (fact.type !== captureSourceType || fact.ref.rev < page.source.rev || !mayExtract(fact)) continue;
    const source = sourceEnvelope(fact.value), original = source.originals[page.original];
    const process = source.paperProcess?.find(e => e.page === page.number);
    if (source.kind !== 'paper-return' || original?.sha256 !== page.hash || process?.sha256 !== page.hash) continue;
    const diagnostic = source.pdfReturn?.diagnostic, sheet = printed.pageLayoutManifest?.pages.find(s => s.page === page.number);
    const hotspots = source.pdfReturn?.strokeTrace && sheet
      ? summarizeStrokeHotspots(source.pdfReturn.strokeTrace, sheet.slots, sheet) : [];
    pages.push(compact({
      sourceId: fact.ref.id, original, process: diagnostic ? projectPdfProcess(process, diagnostic) : process,
      canDiagnosePdf: Boolean(source.pdfReturn && !diagnostic && sheet?.slots.length),
      pdfMeta: source.pdfReturn ? { source, sheet } : undefined,
      strokeHotspots: hotspots.length ? hotspots : undefined,
    }));
  }
  const recognized = new Set(pages.filter(p => p.process.state === 'ready').map(p => p.process.page));
  return compact({
    runId: id, revision, issuanceId: run.issuanceId, issuingSource, pages, questionAnchors: printed.questionAnchors,
    expected: printed.questionAnchors.map(q => q.number), complete: printed.pages.every(p => recognized.has(p.number)), review: run.review,
  });
}
export async function openPaperRun(read: ReadContext, request: PaperRunRequest) {
  const { id, run, printed } = await openRun(read, request, true);
  const opened: { page: number; opened: Awaited<ReturnType<typeof openPage>> }[] = [];
  for (const p of sorted(run))
    opened.push({ page: p.number, opened: await openPage(read, p, id, printed.questionAnchors, request.extraction) });
  const received = new Set(opened.map(p => p.page));
  const items = printed.questionAnchors.map(q => {
    const answers = opened.flatMap(({ page, opened: { fact, source, blocks, basis } }) => blocks.flatMap(b => {
      const { body } = b;
      if (body.itemId !== q.itemId) return [];
      const witness = {
        issuanceId: run.issuanceId, runId: id, itemId: q.itemId, slotId: body.slotId!, basis, page, blockId: b.id, source: fact.ref,
        original: body.crop_ref!.original, originalPage: body.crop_ref!.page, accessEpoch: fact.accessEpoch, regionKey: cropKey(b)!,
        originalSha256: source.originals[body.crop_ref!.original]!.sha256,
      };
      return [{ slotId: body.slotId!, witness, value: body.status === 'unknown'
        ? { status: 'waiting' as const, region: clarificationRegion(fact, source, { id: b.id, body }) }
        : { status: 'known' as const, text: body.text, sticky: body.sticky === true } }];
    }));
    const missingPages = q.pages.filter(n => !received.has(n));
    const status = missingPages.length ? 'unsubmitted' : answers.some(a => a.value.status === 'waiting') ? 'waiting'
      : answers.some(a => a.value.status === 'known' && a.value.text.trim()) ? 'recognized' : 'unsubmitted';
    return { ...q, missingPages, status, answers };
  });
  return { runId: id, issuanceId: run.issuanceId, items };
}
const paperAnswerContext = (row: Record<string, unknown>) => ({
  issuanceId: captureId(row.issuanceId, '发卷标识'), runId: captureId(row.runId, '作答标识'),
  itemId: text(row.itemId, '固定题位', 200), slotId: text(row.slotId, '作答位', 200),
});
export function paperAnswerInput(input: unknown) {
  const row = object(input), w = object(row.witness), { extraction } = row;
  check(extraction === undefined || extraction === 'saved' || extraction === 'layered', '纸卷抽取方式无效。');
  const basis = object(w.basis), mode = basis.mode;
  check((mode === 'saved' || mode === 'layered') && (mode !== 'saved' || basis.derivationId === null)
    && (extraction === undefined || extraction === mode), '作答见证与抽取方式不符。');
  return { ...paperAnswerContext(row), witness: {
    ...paperAnswerContext(w),
    basis: { mode: mode as 'saved' | 'layered',
      derivationId: mode === 'layered' ? derivationId(text(basis.derivationId, '抽取版本', 26)) : null } as const,
    page: captureInt(w.page, 1, 1_000_000, '回收页码'), original: captureInt(w.original, 0, 1_000_000, '回收图片位置'),
    originalPage: captureInt(w.originalPage, 1, Number.MAX_SAFE_INTEGER, '原图页码'), blockId: text(w.blockId, '手写块标识', 200),
    source: { ...captureRef(w.source), learner: learnerId(text(object(w.source).learner, '原件归属', 26)) },
    accessEpoch: text(w.accessEpoch, '原件授权版本', 100), originalSha256: sha256(w.originalSha256), regionKey: text(w.regionKey, '手写区域', 500),
  } };
}
export async function paperAnswerWrites(
  read: ReadContext, input: ReturnType<typeof paperAnswerInput>, correction?: string,
): Promise<readonly FactWrite[]> {
  const { witness: w, itemId, slotId } = input;
  check(w.issuanceId === input.issuanceId && w.runId === input.runId && w.itemId === itemId && w.slotId === slotId, '作答见证与发卷、作答或题位不符。');
  const { id, run, printed } = await openRun(read, input), page = run.pages.find(e => e.number === w.page);
  check(page && page.source.id === w.source.id && page.hash === w.originalSha256 && page.original === w.original, '已回收页与原图见证不符。');
  const { fact, source, blocks, basis } = await openPage(read, page!, id, printed.questionAnchors, w.basis.mode);
  check(basis.mode === w.basis.mode && basis.derivationId === w.basis.derivationId, '纸卷抽取版本已变更，请重新打开作答。');
  const blk = blocks.find(e => e.id === w.blockId && e.body.itemId === itemId && e.body.slotId === slotId && cropKey(e) === w.regionKey);
  check(blk && blk.body.crop_ref?.page === w.originalPage && fact.ref.learner === w.source.learner
    && fact.accessEpoch === w.accessEpoch && w.source.rev >= page!.source.rev, '原件授权或纸卷作答位置已变更。');
  const { body } = blk!;
  if (correction === undefined && (body.status === 'known' || body.clarification === 'asked')) return [];
  check(fact.ref.rev === w.source.rev, '原件版本已变更。');
  const editBody = correction === undefined && body.status === 'unknown' ? { ...body, clarification: 'asked' as const }
    : { kind: 'capture' as const, layer: 'handwriting' as const, itemId, slotId, crop_ref: body.crop_ref!,
      status: 'known' as const, text: correction!, sticky: true as const, author: 'learner' as const };
  const prior = (source.paperAnswerEdits ?? []).filter(e => e.runId !== id || e.block.body.itemId !== itemId
    || e.block.body.slotId !== slotId || cropKey(e.block) !== w.regionKey);
  const data = { ...source, paperAnswerEdits: [...prior, { runId: id, block: { id: blk!.id, parentId: null, body: editBody } }] };
  return [{ kind: 'correct', id: fact.ref.id, expectedRev: fact.ref.rev, data }];
}
