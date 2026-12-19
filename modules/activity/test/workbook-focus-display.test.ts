import { expect, it } from 'vitest';
import { factId, learnerId, type FactSnapshot, type Revision } from '@mangekyo/kernel';
import {
  activityWorkspaceDisplay, openedQuestionText, openedSubmission, projectSource, workbookAnswerText,
} from '../views/workspace.ts';
import { gradeWorkbook, workbookAttempt, workbookAttemptType, workbookPaper } from '../views/workbook-values.ts';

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

it('MAN-475 局部重做按 focusIds 展示原卷题号与题数，拒绝未选题位的作答锚点', () => {
  expect(workbookAnswerText(attempt)).toBe('2. 第二题\n我的作答：2');
  expect(openedQuestionText(fact)).toBe('2. 第二题\n我的作答：2');
  expect(openedSubmission(fact)).toMatchObject({ content: '2. 第二题\n我的作答：2' });
  expect(openedSubmission(fact, false)).toMatchObject({ content: JSON.stringify({ q2: 2 }) });
  const display = activityWorkspaceDisplay(workbookAttemptType, attempt)!;
  expect(display.excerpt).toContain('1 题');
  expect(display.text).toContain('2. 第二题');
  expect(display.text).toContain('我的作答：2');
  expect(display.text).not.toContain('未作答');
  expect(display.text).not.toContain('第一题');
  expect(projectSource(fact, { kind: 'answer-slot', itemId: 'q1', slotId: 'answer' }, 'workspace'))
    .toBeUndefined();
  expect(projectSource(fact, { kind: 'answer-slot', itemId: 'q2', slotId: 'answer' }, 'workspace'))
    .toMatchObject({ content: 2 });
});
