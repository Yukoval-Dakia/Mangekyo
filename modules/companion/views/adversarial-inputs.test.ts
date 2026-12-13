import { expect, it } from 'vitest';
import { gradeWorkbook, workbookGradingVersion, workbookPaper } from '@mangekyo/module-activity/views/workbook-values';
import { questionTextBlocks } from '@mangekyo/module-content/views/asset-contract';
import { indexRecordFlowSnapshot, type RawFlowFact } from '@mangekyo/module-learner/views/record-flow';
import { AdversarialInputError, extractSpotTheFlawInput, parseAdversarialInput, prepareAdversarialInput } from './adversarial-inputs.ts';

const id = (n: number) => String(n).padStart(26, '0');
const fact = (n: number, type: string, data: unknown): RawFlowFact =>
  ({ id: id(n), type, data, author: 'learner', rev: 1, createdTick: '5' });

it('区分格式错误、不可读依据与尚未满足的桥接条件', () => {
  const snap = indexRecordFlowSnapshot([], []);
  const prepare = (value: unknown) => prepareAdversarialInput(snap, parseAdversarialInput(value), '2026-01-02T03:04:05.000Z');
  const check = (value: unknown, reason: AdversarialInputError['reason']) => {
    expect(() => prepare(value)).toThrow(expect.objectContaining({ reason }));
  };
  check({ kind: 'spot_the_flaw', attemptId: 'bad' }, 'malformed');
  check({ kind: 'spot_the_flaw', attemptId: id(1) }, 'unavailable');
  check({ kind: 'mastery_bridge' }, 'ineligible');
});

it('selects by paper order, keeps the first wrong answer and only falls back for a single source item', () => {
  const savedAt = '2026-01-02T03:04:05.000Z';
  const paper = workbookPaper({
    title: '试卷', savedAt,
    questions: [1, 2, 2].map((n, i) => ({
      id: `q${i + 1}`, kind: 'exact', answers: ['A'], prompt: '题目', sourceQuestionRef: { id: id(n), rev: 1 },
    })),
  });
  const { answers, feedback } = gradeWorkbook(paper, { q1: 'A', q2: 'B', q3: 'C' });
  const attempt = fact(3, 'activity.workbookAttempt', {
    paper, answers, feedback: feedback.reverse(), paperId: id(4), submittedAt: savedAt,
    gradingVersion: workbookGradingVersion, requestId: 'request-01',
  });
  const assets = [1, 2].map(n => fact(n, 'content.asset', {
    kind: 'question', title: '标题', promptBlockId: 'prompt', blocks: questionTextBlocks('题目', 'A'),
  }));
  const snap = indexRecordFlowSnapshot([attempt, ...assets], []);
  const attemptId = attempt.id;
  expect(extractSpotTheFlawInput(snap, { attemptId })).toStrictEqual({
    questionId: id(2), title: '标题', prompt: '题目', correctAnswer: 'A', learnerAnswer: 'B', sourceIds: [attemptId, id(2)],
  });
  expect(extractSpotTheFlawInput(snap, { attemptId, questionId: id(1) })?.learnerAnswer).toBe('A');
  expect(extractSpotTheFlawInput(snap, { attemptId, conceptId: id(5) })).toBeUndefined();
});
