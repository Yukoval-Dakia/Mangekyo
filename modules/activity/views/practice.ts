import { practiceExercises } from '../facts/practice/riding.ts';
import type { PracticeSubmission } from './practice-values.ts';

export const ridingPracticeType = 'activity.practiceSubmission';
export const practiceCustodyType = 'activity.practiceCustody';
export const ridingPaper: PracticeSubmission['paper'] = {
  version: 'riding-v1', title: '骑行均速小卷',
  questions: practiceExercises.map(({ id, prompt, unit }) => ({ id, prompt, unit })),
};
export type PracticeAttempt = PracticeSubmission & { id: string };
export type PracticeView = { paper: typeof ridingPaper; submission: PracticeAttempt | null; history: PracticeAttempt[] };
