import { expect, it } from 'vitest';
import { FactNotFoundError, factId, learnerId, type CommandContext, type FactId } from '@mangekyo/kernel';
import sourceFact from '@mangekyo/module-capture/facts/source';
import save from '../commands/workbook-save.ts';
import submit from '../commands/workbook-submit.ts';
import correction from '../commands/workbook-correction.ts';
import presentation from '../commands/workbook-presentation.ts';
import { closedPosttest, retentionPaperType } from '../views/retention-posttest.ts';
import { gradeWorkbook, workbookAttemptType, workbookGradingVersion, workbookPaper, workbookPaperType } from '../views/workbook-values.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const paperId = factId('01KFS4AAA00000000000000001');
const attemptId = factId('01KFS4AAA00000000000000002');
const id = factId('01KFS4AAA00000000000000003');
const savedAt = '2026-12-04T00:00:00.000Z';
const paper = workbookPaper({
  title: '纠错', savedAt, questions: [{ id: 'q1', kind: 'numeric', prompt: '二加二', answer: 4, tolerance: 0 }],
});
const attempt = {
  paperId, paper, requestId: 'workbook-submit', submittedAt: savedAt, gradingVersion: workbookGradingVersion,
  ...gradeWorkbook(paper, { q1: '3' }),
};
const facts = new Map<FactId, { type: string; value: unknown }>([
  [paperId, { type: workbookPaperType, value: paper }],
  [attemptId, { type: workbookAttemptType, value: attempt }],
]);
function context(attachments: ReadonlyMap<FactId, object> = new Map()) {
  const fact = async (key: FactId) => {
    const entry = facts.get(key) ?? attachments.get(key);
    if (!entry) throw new FactNotFoundError();
    return { ref: { id: key, rev: 1, learner }, purpose: ['storage'], accessEpoch: '7', ...entry };
  };
  return { learner, read: { fact } } as unknown as CommandContext;
}

it('保存同一题面时只有受控后测卷附带教学用途', async () => {
  const apply = (condition?: string) => save.write(context(), save.schema.parse({ id, data: paper, condition }), undefined);
  expect(await apply()).toMatchObject([{ factType: workbookPaperType, purpose: ['storage'] }]);
  expect(await apply(closedPosttest)).toMatchObject([{ factType: retentionPaperType, purpose: ['storage', 'teaching'] }]);
});

it('订正命令按当前作答重算判定与授权代次，不接纳请求自报的结果', async () => {
  const data = { paperId, attempt: { id: attemptId, rev: 1 }, itemId: 'q1', correctedAnswer: '4', verdict: 'incorrect', accessEpoch: '1' };
  const apply = (rev: number) => correction.write(context(), correction.schema.parse({
    id, data: { ...data, attempt: { id: attemptId, rev } },
  }), undefined);
  expect(await apply(1)).toMatchObject([{
    kind: 'create', id, purpose: ['storage'], data: { correctedAnswer: 4, verdict: 'correct', accessEpoch: '7' },
  }]);
  await expect(apply(2)).rejects.toThrow('作答已变化');
});

it('呈现命令重新核对许可与作答，拒绝复用其他呈现范围的许可', async () => {
  const scope = { kind: 'solution', paper: { id: paperId, rev: 1 }, submission: { id: attemptId, rev: 1 }, items: ['q1'] };
  const [permit] = await presentation.write(context(), presentation.schema.parse({ id, data: { ...scope, phase: 'permit' } }), undefined);
  if (permit?.kind !== 'create') throw new Error('未生成呈现许可');
  const ctx = context(new Map([[id, { type: permit.factType, value: permit.data }]]));
  const display = (items: string[]) => presentation.write(ctx, presentation.schema.parse({
    id: factId('01KFS4AAA00000000000000004'), data: { ...scope, items, phase: 'displayed', permit: id },
  }), undefined);
  expect(await display(['q1'])).toMatchObject([{ kind: 'create', data: { phase: 'displayed', permit: id } }]);
  await expect(display(['q2'])).rejects.toThrow('许可与题面或反馈版本不匹配');
});

it('交卷命令按原件标识排序保留修订和代次，拒绝撤权、串用和版本漂移', async () => {
  const second = factId('01KFS4AAA00000000000000004');
  const photo = (blobRef: FactId) => ({
    type: sourceFact.type,
    value: {
      kind: 'photo', retentionPolicy: 'retained', occurredAt: null, recordedAt: savedAt,
      originals: [{ blobRef, name: 'q.png', mediaType: 'image/png', size: 16, sha256: 'a'.repeat(64) }],
      unit: { kind: 'capture', title: '作答', blocks: [] }, workbookAttachment: { paperId, itemId: 'q1', scope: 'once' },
    },
  });
  const apply = (change: object = {}) => {
    const ctx = context(new Map([[id, { ...photo(id), ...change }], [second, photo(second)]]));
    const data = {
      paperId, requestId: 'submit-attachment', submittedAt: savedAt, answers: { q1: null },
      questionAttachments: { q1: [{ originalId: second, rev: 1 }, { originalId: id, rev: 1 }] },
    };
    return submit.write(ctx, submit.schema.parse({ id: attemptId, data }), undefined);
  };
  expect(await apply()).toMatchObject([{
    kind: 'create', purpose: ['storage'], data: { basis: [{ id, rev: 1, epoch: '7' }, { id: second, rev: 1, epoch: '7' }] },
  }]);
  await expect(apply({ purpose: [] })).rejects.toMatchObject({ reason: 'denied' });
  await expect(apply({ ref: { id, learner: 'other', rev: 1 } })).rejects.toMatchObject({ reason: 'denied' });
  await expect(apply({ ref: { id, learner, rev: 2 } })).rejects.toMatchObject({ reason: 'changed' });
  await expect(apply({ value: photo(second).value })).rejects.toMatchObject({ reason: 'changed' });
});
