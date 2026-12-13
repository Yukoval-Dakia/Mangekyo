import { expect, it, vi } from 'vitest';
import { LifecycleError, type Db } from '@mangekyo/kernel/host-api';
import { StudyMarkUnavailable } from '@mangekyo/module-learner/views/study-mark';
import { openMemorize } from '../memorize.ts';

const db = {} as Db;
const requestId = 'request-1';
const id = 'A'.repeat(26);
const { command, erasePlan, occurrence } = vi.hoisted(() => ({
  command: vi.fn(), erasePlan: vi.fn(), occurrence: vi.fn(),
}));
const runLocal = (fn: (tx: unknown) => unknown) => fn({});
vi.mock('../../core/index.ts', async original => ({
  ...await original<object>(),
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
