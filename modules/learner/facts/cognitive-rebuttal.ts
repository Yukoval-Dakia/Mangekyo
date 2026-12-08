import { defineFact } from '@mangekyo/kernel';
import { cognitiveRebuttal, cognitiveRebuttalType } from '../cognitive-rebuttal-values.ts';

export default defineFact({
  type: cognitiveRebuttalType,
  schema: { parse: cognitiveRebuttal },
});
