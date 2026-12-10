import { defineFact } from '@mangekyo/kernel';
import { studyRecordFact, studyRecordType } from '../views/turn-values.ts';
export default defineFact({ type: studyRecordType, schema: { parse: studyRecordFact } });
