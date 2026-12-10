import { defineFact } from '@mangekyo/kernel';
import { studyTurn } from '../views/turn-values.ts';
export default defineFact({ type: 'activity.studyTurn', schema: { parse: studyTurn } });
