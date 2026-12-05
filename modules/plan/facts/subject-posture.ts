import { defineFact } from '@mangekyo/kernel';
import { subjectPostureType } from '../capacity-ledger.ts';
import { strategicFactSchema } from '../strategic-alignment.ts';

export default defineFact({ type: subjectPostureType, schema: strategicFactSchema });
