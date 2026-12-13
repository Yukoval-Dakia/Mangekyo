import { expect, it, vi } from 'vitest';
import { LifecycleError, type Db } from '@mangekyo/kernel/host-api';
import { StudyMarkUnavailable } from '@mangekyo/module-learner/views/study-mark';
import { createAdversarialActivity } from '../workbook-backtrace.ts';
import { openMemorize } from '../memorize.ts';

const db = {} as Db;
const requestId = 'request-1';
const id = 'A'.repeat(26);
const { command, erasePlan, effect, occurrence } = vi.hoisted(() => ({
  command: vi.fn(), erasePlan: vi.fn(), effect: vi.fn(), occurrence: vi.fn(),
}));
const runLocal = (fn: (tx: unknown) => unknown) => fn({});
vi.mock('../../core/index.ts', async original => ({
  ...await original<object>(),
  openStudioEndpointHost: () => ({ snapshot: runLocal }),
  resolveAuthorizedProvider: async () => ({ maySend: () => true }),
  loadAuthorizedRecordFlowSnapshot: async () => ({ snap: { factsById: new Map() }, snapshots: [] }),
  runConfirmedEndpointEffect: effect,
  studioHost: () => ({ lockedTx: runLocal, boundHandler: () => command, read: vi.fn() }),
  studioModule: async () => ({}),
  openIntakeObjects: () => ({}),
}));
vi.mock('@mangekyo/executor-document-extraction/anki', () => ({ scheduleVocabStagingSweep: vi.fn(), vocabMediaMetadata: vi.fn() }));
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<object>(),
  eraseOriginal: async (_db: unknown, _scope: unknown, _request: unknown, plan: (tx: unknown) => unknown) => plan({}),
}));
vi.mock('@mangekyo/module-learner/views/memorize-erasure', () => ({ eraseVocabDeckPlan: erasePlan }));
vi.mock('@mangekyo/module-learner/views/memorize-read', () => ({ readMemorizeOccurrence: occurrence }));
vi.mock('@mangekyo/module-activity/views/workbook-study-source', () => ({ workbookStudyReaders: () => ({}) }));

it('对抗活动即时请求和耐久预检均返回相同的题目标识校验错误', async () => {
  const activity = createAdversarialActivity(db);
  const raw = { requestId, kind: 'spot_the_flaw', questionId: 'broken' };
  for (const invoke of [activity.run, activity.durableHandler().prepare]) {
    const error = await invoke(raw).catch(error => error);
    expect(error).toMatchObject({ status: 400, message: '题目标识无效。', responseCode: 'invalid_field', field: 'questionId' });
  }
});

it('对抗活动缺乏授权依据或不合条件时分别返回 404 和 400，不调用模型', async () => {
  const activity = createAdversarialActivity(db);
  await expect(activity.run({ requestId, kind: 'spot_the_flaw' })).rejects.toMatchObject({
    status: 404, responseCode: 'invalid_input', message: '缺少可授权读取的题目与作答依据。',
  });
  await expect(activity.run({ requestId, kind: 'mastery_bridge' })).rejects.toMatchObject({
    status: 400, responseCode: 'invalid_input', message: '桥接类比需要目标概念标识。',
  });
  expect(effect).not.toHaveBeenCalled();
});

it.each([['denied', 403], ['missing', 404], ['mismatch', 422]] as const)('标词来源 %s 保留错误响应', async (reason, status) => {
  command.mockRejectedValueOnce(new StudyMarkUnavailable('来源不可用', reason));
  await expect(openMemorize(db).unmark({ id, requestId })).rejects.toMatchObject({ status, message: '来源不可用' });
});

it.each([['missing', 404], ['conflict', 409]] as const)('删除词书时 %s 仍抛出生命周期错误', async (kind, status) => {
  erasePlan.mockResolvedValueOnce({ kind, message: '无法删除词书' });
  const error = await openMemorize(db).eraseDeck(id, { confirmed: true, requestId, expectedRev: 3 }).catch(error => error);
  expect(error).toBeInstanceOf(LifecycleError);
  expect(error).toMatchObject({ status, message: '无法删除词书' });
  expect(erasePlan).toHaveBeenLastCalledWith({}, id, 3);
});

it('回看推进沿用原卷标识和授权修订，撤权后不再写入', async () => {
  const memorize = openMemorize(db);
  const input = { id, requestId, kind: 'personal', day: '2026-12-10' };
  command.mockClear().mockResolvedValueOnce({ wrote: [] });
  occurrence.mockResolvedValueOnce({ id, rev: 3, mark: { kind: 'question', paperId: 'paper' } });
  await expect(memorize.complete(input, '5')).resolves.toEqual({ completed: true });
  expect(command).toHaveBeenCalledWith(expect.objectContaining({
    type: 'learner.completeStudyMark', purpose: 'teaching', deletionWatermark: '5',
    input: { cueId: id, cueRev: 3, day: input.day, materialId: 'paper' },
  }));
  await expect(memorize.complete(input)).rejects.toMatchObject({ status: 404 });
  expect(command).toHaveBeenCalledTimes(1);
});
