import { defineFact } from '@mangekyo/kernel';
import { studyMark, studyMarkType } from '../views/study-mark-values.ts';

export default defineFact({ type: studyMarkType, schema: { parse: studyMark } });
