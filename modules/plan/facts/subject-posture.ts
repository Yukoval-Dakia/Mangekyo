import { defineFact } from '@mangekyo/kernel';
import { subjectPostureType } from '../views/capacity-ledger.ts';
import { strategicFactSchema } from '../views/strategic-alignment.ts';

export default defineFact({ type: subjectPostureType, schema: strategicFactSchema });
