import { defineFact } from '@mangekyo/kernel';
import { helpRef } from '../views/help-exposure-values.ts';
import { practiceCustodyType } from '../views/practice.ts';
import { object } from '../views/study-values.ts';

function practiceCustody(value: unknown) {
  const { kind, savedAt, question, paper } = object(value);
  if (kind !== 'sealed' && kind !== 'possible') throw new Error('封闭练习状态无效。');
  if (typeof savedAt !== 'string' || !Number.isFinite(Date.parse(savedAt))) throw new Error('封闭练习发行时间无效。');
  return { kind, question: helpRef(question), paper: helpRef(paper), savedAt };
}

export default defineFact({ type: practiceCustodyType, schema: { parse: practiceCustody } });
