import { defineCommand } from '@mangekyo/kernel';
import { gradePractice } from '../views/practice.ts';
import { practiceInput, ridingPracticeCommand, ridingPracticePurpose, ridingPracticeType } from '../views/practice-values.ts';
import { creation } from '../views/study-values.ts';

export default defineCommand({
  type: ridingPracticeCommand, destructive: false, schema: creation(practiceInput),
  write: (_ctx, { id, data }) => [{
    kind: 'create', id, factType: ridingPracticeType, data: gradePractice(data), purpose: [ridingPracticePurpose],
  }],
});
