import { defineFact } from '@mangekyo/kernel';
import { cognitiveRebuttal } from './cognition/rebuttal.ts';
import { cognitiveRebuttalType } from '../views/cognitive-rebuttal-values.ts';

export default defineFact({
  type: cognitiveRebuttalType,
  schema: { parse: cognitiveRebuttal },
});
