import { isFactNotFound, type FactId } from '@mangekyo/kernel';
import { arithmeticPracticeV1 } from '@mangekyo/module-content/views/arithmetic-practice';
import custody from '../facts/practice-custody.ts';
import type { ActivityFactReader } from './evidence-read.ts';
import { practiceCustodyType } from './practice.ts';
import { openFactOrNull } from './validation.ts';

export const sealedPracticePurpose = arithmeticPracticeV1;
export { practiceCustodyType };
export const practiceCustody = custody.schema.parse;
export const releasePracticeFeedbackCommand = 'activity.releasePracticeFeedback';

export async function readPracticeCustody(read: ActivityFactReader, id: FactId) {
  const fact = await openFactOrNull(read, id, { mode: 'following' }, isFactNotFound);
  return fact?.type === practiceCustodyType ? { fact, value: practiceCustody(fact.value) } : undefined;
}
