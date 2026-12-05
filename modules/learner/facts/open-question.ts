import { defineFact } from '@mangekyo/kernel';
import { openQuestionType, parseOpenQuestion } from '../curiosity-isolation.ts';

export default defineFact({
  type: openQuestionType,
  schema: { parse: parseOpenQuestion },
});
