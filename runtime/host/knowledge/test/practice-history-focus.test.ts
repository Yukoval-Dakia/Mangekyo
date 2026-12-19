import { expect, it } from 'vitest';
import { factId, learnerId, type FactSnapshot, type Revision } from '@mangekyo/kernel';
import { gradeWorkbook, workbookAttempt, workbookAttemptType, workbookPaper } from '@mangekyo/module-activity/views/workbook-values';
import { practiceDirectoryEntry, readSubmissionPart } from '../practice-history.ts';

const learner = learnerId('01ARZ3NDEKTSV4RRFFQ69G5FA0');
const id = factId('01ARZ3NDEKTSV4RRFFQ69G5FA1');
const savedAt = '2026-11-19T00:00:00.000Z';
const paper = workbookPaper({
  title: '局部重做', savedAt, questions: [
    { id: 'q1', prompt: '第一题', kind: 'exact', answers: ['1'] },
    { id: 'q2', prompt: '第二题', kind: 'numeric', answer: 2, tolerance: 0 },
    { id: 'q3', prompt: '第三题', kind: 'exact', answers: ['3'] },
  ],
});
const attempt = workbookAttempt({
  paperId: id, paper, requestId: 'redo-request', paperRev: 1, submittedAt: savedAt,
  gradingVersion: 'workbook-v2', focusIds: ['q2'], ...gradeWorkbook(paper, { q2: '2' }),
});
const fact = {
  ref: { learner, id, rev: 1 as Revision }, type: workbookAttemptType, value: attempt,
  purpose: ['storage'], accessEpoch: '1',
} as unknown as FactSnapshot;

it('MAN-475 局部重做目录保留原卷题号并拒绝未选题位', () => {
  expect(practiceDirectoryEntry(fact)).toMatchObject({ items: 1 });
  expect(readSubmissionPart(fact, 'catalog')).toMatchObject({ samples: [{ number: 2 }] });
  expect(readSubmissionPart(fact, { number: 2, field: 'answer' })).toMatchObject({ number: 2, answer: '2' });
  expect(readSubmissionPart(fact, { number: 2, field: 'question' })).toMatchObject({ number: 2, question: '第二题' });
  expect(readSubmissionPart(fact, { number: 1, field: 'answer' })).toBeUndefined();
});
