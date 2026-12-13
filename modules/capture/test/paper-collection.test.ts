import { factId, FactNotFoundError, learnerId, type CommandContext, type FactId, type FactSnapshot } from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import issue from '../commands/issue-paper.ts';
import collect from '../commands/collect-paper.ts';
import clarify from '../commands/clarify-paper-answer.ts';
import correct from '../commands/correct-paper-answer.ts';
import { readPaperCollection } from '../views/paper.ts';
import { openPaperRun } from '../views/paper-answers.ts';
import source from '../facts/source.ts';

const learner = learnerId('A'.repeat(26));
const workbook = factId('B'.repeat(26));
const photo = factId('C'.repeat(26));

it('按原图和页码幂等回收，只更正本次作答的指定区域，旧见证与撤权不能覆盖原答', async () => {
  const facts = new Map<FactId, FactSnapshot>();
  const save = (id: FactId, type: string, value: unknown, rev = 1, purpose = ['storage', 'teaching']) => {
    facts.set(id, { ref: { id, learner, rev }, type, value, purpose, accessEpoch: '0' } as unknown as FactSnapshot);
  };
  const ctx = { learner, read: { fact: async (id: FactId) => {
    const fact = facts.get(id);
    if (!fact) throw new FactNotFoundError(id);
    return fact;
  } } } as unknown as CommandContext;
  save(workbook, 'activity.workbookPaper', { title: '纸卷', questions: [{ id: 'q1', prompt: '选择正确答案' }] });
  const input = issue.schema.parse({ source: { id: workbook, rev: 1 }, epoch: '0', layout: { lines: 40, columns: 80 } });
  const [issued] = await issue.write(ctx, input, undefined);
  if (issued?.kind !== 'create' || !issued.id) throw new Error('发卷失败');
  const issuanceId = issued.id;
  save(issuanceId, issued.factType, issued.data);
  expect(await issue.write(ctx, input, undefined)).toEqual([]);
  const paperReturn = { issuanceId, page: 1, original: 0 };
  const original = { blobRef: photo, name: '回收.jpg', mediaType: 'image/jpeg', size: 1024, sha256: 'a'.repeat(64) };
  const body = {
    kind: 'capture', layer: 'handwriting', itemId: 'q1', slotId: 'answer', status: 'unknown',
    crop_ref: { original: 0, page: 1, bbox: [0, 0, 1, 1] }, candidates: ['D', 'B'],
  };
  const envelope = source.schema.parse({
    kind: 'paper-return', paperReturn, retentionPolicy: 'retained', occurredAt: null, recordedAt: null, originals: [original],
    unit: { kind: 'capture', title: '回收', blocks: [{ id: 'answer', parentId: null, body }] },
  });
  save(photo, source.type, envelope);
  const data = collect.schema.parse({ ...paperReturn, source: { id: photo, rev: 1 } });
  const [run] = await collect.write(ctx, data, undefined);
  if (run?.kind !== 'create' || !run.id) throw new Error('回收失败');
  save(run.id, run.factType, run.data);
  expect(await collect.write(ctx, data, undefined)).toEqual([]);
  expect(await readPaperCollection(ctx.read, data)).toMatchObject({ collected: run.data, id: run.id, revision: 1 });
  save(photo, source.type, { ...envelope, originals: [{ ...original, sha256: 'b'.repeat(64) }] });
  await expect(readPaperCollection(ctx.read, data)).rejects.toThrow('回收页已存在');
  save(photo, source.type, envelope);
  const answer = async () => (await openPaperRun(ctx.read, { issuanceId })).items[0]!.answers[0]!;
  const request = { issuanceId, runId: run.id, itemId: 'q1', slotId: 'answer', witness: (await answer()).witness };
  const [asked] = await clarify.write(ctx, clarify.schema.parse(request), undefined);
  if (asked?.kind !== 'correct') throw new Error('没有澄清记录');
  save(photo, source.type, source.schema.parse(asked.data), 2);
  expect(await clarify.write(ctx, clarify.schema.parse(request), undefined)).toEqual([]);
  const stale = correct.schema.parse({ ...request, text: 'D' });
  await expect(correct.write(ctx, stale, undefined)).rejects.toThrow('原件版本已变更');
  const edit = correct.schema.parse({ ...request, witness: (await answer()).witness, text: 'B' });
  const [updated] = await correct.write(ctx, edit, undefined);
  if (updated?.kind !== 'correct') throw new Error('没有更正记录');
  expect(updated).toMatchObject({ id: photo, expectedRev: 2 });
  const result = source.schema.parse(updated.data);
  expect(result.unit.blocks).toEqual(envelope.unit.blocks);
  expect(result.paperAnswerEdits).toHaveLength(1);
  save(photo, source.type, result, 3);
  expect((await answer()).value).toEqual({ status: 'known', text: 'B', sticky: true });
  const newest = { ...request, witness: (await answer()).witness, text: 'D' };
  const wrongEpoch = correct.schema.parse({ ...newest, witness: { ...newest.witness, accessEpoch: '1' } });
  await expect(correct.write(ctx, wrongEpoch, undefined)).rejects.toThrow('原件授权或纸卷作答位置已变更');
  save(photo, source.type, result, 3, ['storage']);
  await expect(correct.write(ctx, correct.schema.parse(newest), undefined)).rejects.toThrow('原件授权或纸卷作答位置已变更');
});
