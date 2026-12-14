import { factId, FactNotFoundError, FactReadDeniedError, learnerId, stableId, type ReadContext } from '@mangekyo/kernel';
import { expect, it, vi } from 'vitest';
import issuePosttest from '../commands/retention-posttest-issue.ts';
import { practiceCustodyType } from '../views/practice-custody-values.ts';
import { readPracticeCustody } from '../views/sealed-practice.ts';
import { closedPosttest, posttestIssuanceType, retentionPaper, retentionPaperType } from '../views/retention-posttest.ts';
import { activityWorkspaceDisplay, displayOf } from '../views/workspace.ts';
import { workbookGradingVersion } from '../views/workbook-values.ts';

const id = factId(stableId('practice-test'));
const learner = learnerId(stableId('practice-learner'));
const context = (fact = vi.fn()) => ({ learner, read: { fact, slot: vi.fn(), range: vi.fn() } satisfies ReadContext });

it('历史起步卷只显示通用占位，不再解析或复述题目', () => {
  const value = { caseId: 'riding', answers: { old: '旧作答' } };
  expect(activityWorkspaceDisplay('activity.practiceSubmission', value)).toBeUndefined();
  expect(displayOf('activity.practiceSubmission', value).text).not.toContain('旧作答');
});

it('受控后测命令核对原卷题位、版本和授权代次，拒绝自检题和无效窗口', async () => {
  const startedAt = '2026-11-19T00:00:00.000Z';
  const ref = { id: factId(stableId('retention-paper')), rev: 1 };
  const question = { id: 'q1', kind: 'exact', prompt: '题目', answers: ['甲'] };
  const value = { title: '冻结卷', savedAt: startedAt, questions: [question] };
  expect(() => retentionPaper({ ...value, questions: [{ ...question, selfCheck: true }] })).toThrow('正式判分');
  const data = {
    condition: closedPosttest, gradingVersion: workbookGradingVersion, forecastId: stableId('forecast'), forecastKey: id,
    effectiveTick: '1', paper: ref, paperEpoch: '2', itemId: 'q1', startedAt, through: '2026-11-20T00:00:00.000Z',
  };
  expect(() => issuePosttest.schema.parse({ id, data: { ...data, through: startedAt } })).toThrow('发放条件无效');
  const input = issuePosttest.schema.parse({ id, data });
  const snapshot = { ref, type: retentionPaperType, value, accessEpoch: '2' };
  const fact = vi.fn().mockResolvedValue(snapshot);
  const issue = () => issuePosttest.write(context(fact), input, undefined);
  await expect(issue()).resolves.toEqual([{ kind: 'create', id, factType: posttestIssuanceType, data, purpose: ['storage', 'teaching'] }]);
  for (const change of [{ accessEpoch: '3' }, { ref: { ...ref, rev: 2 } }]) {
    fact.mockResolvedValueOnce({ ...snapshot, ...change });
    await expect(issue()).rejects.toThrow('版本或授权已变化');
  }
  fact.mockResolvedValueOnce({ ...snapshot, value: { ...value, questions: [{ ...question, id: 'q2' }] } });
  await expect(issue()).rejects.toThrow('题项不匹配');
});

it('封闭练习只对记录缺失返回空，拒绝无效状态并原样传递撤权', async () => {
  const ref = { id, rev: 1 };
  const value = { kind: 'sealed', question: ref, paper: ref, savedAt: '2026-11-19T00:00:00.000Z' };
  const denied = new FactReadDeniedError('retracted', '已撤回');
  const fact = vi.fn()
    .mockResolvedValueOnce({ type: practiceCustodyType, value })
    .mockResolvedValueOnce({ type: practiceCustodyType, value: { ...value, kind: 'unlocked' } })
    .mockRejectedValueOnce(new FactNotFoundError(id))
    .mockRejectedValueOnce(denied);
  const read = () => readPracticeCustody({ fact }, id);
  await expect(read()).resolves.toMatchObject({ value });
  expect(fact).toHaveBeenCalledWith(id, { mode: 'following' });
  await expect(read()).rejects.toThrow('封闭练习状态无效');
  await expect(read()).resolves.toBeUndefined();
  await expect(read()).rejects.toBe(denied);
});
