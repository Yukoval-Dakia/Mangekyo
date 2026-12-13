import practice from '../facts/practice.ts';
import { quantity, record } from '../facts/practice/riding.ts';
import { ridingPaper } from './practice.ts';

export { ridingPaper, ridingPracticeType } from './practice.ts';
export const ridingPracticePurpose = 'practice';
export const ridingPracticeCommand = 'activity.submitPractice';
export const practiceSubmission = practice.schema.parse;
export type PracticeSubmission = ReturnType<typeof practiceSubmission>;
export type PracticeAnswers = Record<string, number | null>;
export type PracticeInput = { version: string; answers: PracticeAnswers };

export function practiceInput(value: unknown, paper = ridingPaper): PracticeInput {
  const { version, answers } = record(value);
  if (version !== paper.version) throw new Error('请重新打开当前小卷。');
  const given = record(answers);
  if (Object.keys(given).length !== paper.questions.length) throw new Error('提交的题目与小卷不匹配。');
  const entries = paper.questions.map(({ id }) => [id, given[id] === null ? null : quantity(given[id])] as const);
  if (entries.every(([, v]) => v === null)) throw new Error('请至少作答一题再交卷。');
  return { version, answers: Object.fromEntries(entries) };
}
