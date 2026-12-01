import { defineFact } from '@mangekyo/kernel';
import { studyMark, studyMarkType } from '../study-mark.ts';

export default defineFact({ type: studyMarkType, schema: { parse: studyMark } });
