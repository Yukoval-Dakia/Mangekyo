import { practiceExercises, ridingPaper, type PracticeInput, type PracticeSubmission } from './practice-values.ts';

export type PracticeAttempt = PracticeSubmission & { id: string };
export type PracticeView = { paper: typeof ridingPaper; submission: PracticeAttempt | null; history: PracticeAttempt[] };

export const gradePractice = ({ answers }: PracticeInput): PracticeSubmission => ({
  paper: ridingPaper,
  feedback: practiceExercises.map(({ id, expected, explanation }) => {
    const answer = answers[id] ?? null;
    return { questionId: id, answer, expected, explanation, result: answer === null ? 'unanswered' : answer === expected ? 'correct' : 'incorrect' };
  }),
});
