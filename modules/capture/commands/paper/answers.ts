import { derivationId, learnerId, type FactWrite, type ReadContext } from '@mangekyo/kernel';
import { cropKey } from '../../views/extraction.ts';
import { readPaperAnswerRegion } from '../../views/paper-answers.ts';
import { captureId, captureInt, captureObject as object, captureRef, captureText as text, sha256 } from '../../views/parse.ts';

const paperAnswerContext = (row: Record<string, unknown>) => ({
  issuanceId: captureId(row.issuanceId, '发卷标识'), runId: captureId(row.runId, '作答标识'),
  itemId: text(row.itemId, '固定题位', 200), slotId: text(row.slotId, '作答位', 200),
});
export function paperAnswerInput(input: unknown) {
  const row = object(input), w = object(row.witness), { extraction } = row;
  if (extraction !== undefined && extraction !== 'saved' && extraction !== 'layered') throw new Error('纸卷抽取方式无效。');
  const basis = object(w.basis), mode = basis.mode;
  if ((mode !== 'saved' && mode !== 'layered') || (mode === 'saved' && basis.derivationId !== null) ||
      (extraction !== undefined && extraction !== mode)) throw new Error('作答见证与抽取方式不符。');
  return { ...paperAnswerContext(row), witness: {
    ...paperAnswerContext(w),
    basis: mode === 'layered' ? { mode, derivationId: derivationId(text(basis.derivationId, '抽取版本', 26)) } as const
      : { mode, derivationId: null } as const,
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
  if (w.issuanceId !== input.issuanceId || w.runId !== input.runId || w.itemId !== itemId || w.slotId !== slotId) {
    throw new Error('作答见证与发卷、作答或题位不符。');
  }
  const { fact, source, block: { body, id: blockId } } = await readPaperAnswerRegion(read, w);
  if (correction === undefined && (body.status === 'known' || body.clarification === 'asked')) return [];
  if (fact.ref.rev !== w.source.rev) throw new Error('原件版本已变更。');
  const editBody = correction === undefined && body.status === 'unknown' ? { ...body, clarification: 'asked' as const }
    : { kind: 'capture' as const, layer: 'handwriting' as const, itemId, slotId, crop_ref: body.crop_ref!,
      status: 'known' as const, text: correction!, sticky: true as const, author: 'learner' as const };
  const prior = (source.paperAnswerEdits ?? []).filter(e => e.runId !== w.runId || e.block.body.itemId !== itemId
    || e.block.body.slotId !== slotId || cropKey(e.block) !== w.regionKey);
  const data = { ...source, paperAnswerEdits: [...prior, { runId: w.runId, block: { id: blockId, parentId: null, body: editBody } }] };
  return [{ kind: 'correct', id: fact.ref.id, expectedRev: fact.ref.rev, data }];
}
