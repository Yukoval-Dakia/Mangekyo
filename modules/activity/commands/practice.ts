import { defineCommand } from '@mangekyo/kernel';
import { practiceExercises, resultOf } from '../facts/practice/riding.ts';
import {
  practiceInput, ridingPaper, ridingPracticeCommand, ridingPracticePurpose, ridingPracticeType, type PracticeInput, type PracticeSubmission,
} from '../views/practice-values.ts';
import { creation } from '../views/study-values.ts';

const gradePractice = ({ answers }: PracticeInput): PracticeSubmission => ({
  paper: ridingPaper,
  feedback: practiceExercises.map(({ id, expected, explanation }) => {
    const answer = answers[id] ?? null;
    return { questionId: id, answer, expected, explanation, result: resultOf(answer, expected) };
  }),
});

export default defineCommand({
  type: ridingPracticeCommand, destructive: false, schema: creation(practiceInput),
  write: (_ctx, { id, data }) => [{
    kind: 'create', id, factType: ridingPracticeType, data: gradePractice(data), purpose: [ridingPracticePurpose],
  }],
});
