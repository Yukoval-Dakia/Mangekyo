import { expect, it } from 'vitest';
import type { Revision, Tick } from '@mangekyo/kernel';
import { gradedPaper, id, learner } from './fixtures/workbook.ts';
import {
  activityWorkspaceDisplay, openedQuestionText, openedSubmission, projectSource, workbookAnswerText,
} from '../views/workspace.ts';
import { workbookAttempt, workbookAttemptType } from '../views/workbook-values.ts';
import { numericQuestion } from '../../content/samples/fixtures/question.ts';
import { matchesSourceQuestion } from '../views/workbook-source-question.ts';
import { workspaceEntryType } from '../views/workspace-entry-values.ts';

const { paper, attempt: graded } = gradedPaper([
  { id: 'q1', prompt: '第一题', kind: 'exact', answers: ['1'] },
  { id: 'q2', prompt: '第二题', kind: 'numeric', answer: 2, tolerance: 0 },
  { id: 'q3', prompt: '第三题', kind: 'exact', answers: ['3'] },
], { q2: '2' }, { title: '局部重做', requestId: 'redo-request' });
const attempt = workbookAttempt({ ...graded, paperRev: 1, focusIds: ['q2'] });
const fact = {
  ref: { learner, id: id(2), rev: 1 as Revision }, type: workbookAttemptType, value: attempt,
  purpose: ['storage'], accessEpoch: '1' as Tick,
};

it('MAN-475 局部重做按 focusIds 展示原卷题号与题数，拒绝未选题位的作答锚点', () => {
  const content = '2. 第二题\n我的作答：2';
  expect(workbookAnswerText(attempt)).toBe(content);
  expect(openedQuestionText(fact)).toBe(content);
  expect(openedSubmission(fact)).toMatchObject({
    content, answerRole: 'learner_submission', referenceAnswer: 'unavailable', assessment: 'unavailable',
  });
  expect(openedSubmission(fact, false)).toMatchObject({ content: JSON.stringify({ q2: 2 }) });
  const display = activityWorkspaceDisplay(workbookAttemptType, attempt)!;
  expect(display.excerpt).toContain('1 题');
  for (const part of ['2. 第二题', '我的作答：2', '反馈：correct']) expect(display.text).toContain(part);
  expect(display.text).not.toMatch(/未作答|第一题|第三题/);
  const slot = (itemId: string) => projectSource(fact, { kind: 'answer-slot', itemId, slotId: 'answer' }, 'workspace');
  expect(slot('q1')).toBeUndefined();
  expect(slot('q2')).toMatchObject({ content: 2 });
});

it.each([
  [workspaceEntryType, { kind: 'question', title: '计算', body: '第二题', answer: '2', basis: [] }],
  ['content.asset', numericQuestion('计算', '第二题', 'answer', 2, [])],
] as const)('MAN-543 同版数值题逐项核对答案、单位和容差 %s', (type, value) => {
  const numeric = paper.questions[1]!;
  if (numeric.kind !== 'numeric') throw new Error('第二题须为数值题');
  const source = { ...fact, type, value };
  expect(matchesSourceQuestion(source, numeric)).toBe(true);
  for (const change of [{ tolerance: 1 }, { unit: 'm' }, { answer: 3 }, { prompt: '另题' }]) {
    expect(matchesSourceQuestion(source, { ...numeric, ...change }), JSON.stringify(change)).toBe(false);
  }
  expect(matchesSourceQuestion(fact, numeric)).toBe(false);
});
