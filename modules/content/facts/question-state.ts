import { defineFact } from '@mangekyo/kernel';
import { parseQuestionState } from './question/state.ts';
import { questionStateType } from '../views/question-state.ts';

export default defineFact({ type: questionStateType, schema: { parse: parseQuestionState } });
