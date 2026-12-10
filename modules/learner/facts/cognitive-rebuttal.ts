import { defineFact } from '@mangekyo/kernel';
import { cognitiveRebuttal, cognitiveRebuttalType } from '../views/cognitive-rebuttal-values.ts';

export default defineFact({
  type: cognitiveRebuttalType,
  schema: { parse: cognitiveRebuttal },
});
