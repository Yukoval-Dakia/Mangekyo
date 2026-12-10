
import { arithmeticPracticeV1 } from '@mangekyo/module-content/views/arithmetic-practice';
import { helpRef } from './help-exposure-values.ts';

import { object } from './study-values.ts';

export const sealedPracticePurpose = arithmeticPracticeV1;
export const practiceCustodyType = 'activity.practiceCustody';
export const releasePracticeFeedbackCommand = 'activity.releasePracticeFeedback';

export function practiceCustody(value: unknown) {
  const { kind, savedAt, question, paper } = object(value);
  if (kind !== 'sealed' && kind !== 'possible') throw new Error('封闭练习状态无效。');
  if (typeof savedAt !== 'string' || !Number.isFinite(Date.parse(savedAt))) throw new Error('封闭练习发行时间无效。');
  return { kind, question: helpRef(question), paper: helpRef(paper), savedAt };
}
