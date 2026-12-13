import { defineFact } from '@mangekyo/kernel';
import { openQuestionType } from '../views/curiosity-isolation.ts';
import { parseOpenQuestion } from './curiosity/open-question.ts';

export default defineFact({
  type: openQuestionType,
  schema: { parse: parseOpenQuestion },
});
