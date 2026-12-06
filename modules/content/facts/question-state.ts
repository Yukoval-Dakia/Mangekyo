import { defineFact } from '@mangekyo/kernel';
import { parseQuestionState, questionStateType } from '../views/question-state.ts';

export default defineFact({ type: questionStateType, schema: { parse: parseQuestionState } });
