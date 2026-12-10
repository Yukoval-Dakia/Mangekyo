import { defineFact } from '@mangekyo/kernel';
import { openQuestionType, parseOpenQuestion } from '../views/open-question-values.ts';

export default defineFact({
  type: openQuestionType,
  schema: { parse: parseOpenQuestion },
});
