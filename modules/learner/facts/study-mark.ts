import { defineFact } from '@mangekyo/kernel';
import { studyMark } from './vocabulary/study-mark.ts';
import { studyMarkType } from '../views/study-mark-values.ts';

export default defineFact({ type: studyMarkType, schema: { parse: studyMark } });
