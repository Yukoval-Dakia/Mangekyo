import { expect, it, vi } from 'vitest';
import { factId, learnerId, type FactSnapshot, type Revision } from '@mangekyo/kernel';
import { gradeWorkbook, workbookAttempt, workbookAttemptType, workbookPaper } from '@mangekyo/module-activity/views/workbook-values';
import { activityTargets } from '../understanding-read.ts';

const learner = learnerId('01ARZ3NDEKTSV4RRFFQ69G5FA0');
const paperId = factId('01ARZ3NDEKTSV4RRFFQ69G5FAP');
const attemptId = factId('01ARZ3NDEKTSV4RRFFQ69G5FA1');
const live = vi.fn(async (_tx: unknown, query: { ids?: readonly string[] }) =>
  query.ids?.includes(paperId) ? [{
    id: paperId, type: 'activity.workbookPaper', currentRev: 1, data: { title: '卷' },
    purpose: ['storage'], accessEpoch: '1', author: 'learner', createdTick: '1', changedTick: '1',
  }] : []);
vi.mock('@mangekyo/kernel', async original => ({
  ...await original<object>(),
  listLiveFactRows: (...args: Parameters<typeof live>) => live(...args),
}));

const savedAt = '2026-11-19T00:00:00.000Z';
const paper = workbookPaper({
  title: '局部重做', savedAt, questions: [
    { id: 'q1', prompt: '第一题', kind: 'exact', answers: ['1'] },
    { id: 'q2', prompt: '第二题', kind: 'numeric', answer: 2, tolerance: 0 },
  ],
});
const attempt = workbookAttempt({
  paperId, paper, requestId: 'redo-request', paperRev: 1, submittedAt: savedAt,
  gradingVersion: 'workbook-v2', focusIds: ['q2'], ...gradeWorkbook(paper, { q2: '2' }),
});
const fact = {
  ref: { learner, id: attemptId, rev: 1 as Revision }, type: workbookAttemptType, value: attempt,
  purpose: ['storage'], accessEpoch: '1',
} as unknown as FactSnapshot;

const source = (anchors: readonly string[]) => ({
  kind: 'attempt', fact, ref: { id: attemptId, rev: 1, accessEpoch: '1' },
  basis: [{ id: attemptId, rev: 1, epoch: '1', type: workbookAttemptType, mode: 'following' }],
  basisDigest: 'digest', fragments: anchors.map(anchor => ({ anchor, text: '片段' })),
  provenance: { author: 'learner', born: '1' },
} as unknown as Parameters<typeof activityTargets>[1]);

it('MAN-475 局部重做只允许定位已选题位的理解锚点', async () => {
  expect(await activityTargets({} as never, source(['q1']))).toEqual(new Map());
  expect([...(await activityTargets({} as never, source(['q2']))).keys()]).toEqual(['q2']);
});
