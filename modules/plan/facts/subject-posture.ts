import { defineFact } from '@mangekyo/kernel';
import { subjectPostureType } from '../views/capacity-ledger.ts';
import { object } from './common/fields.ts';

export default defineFact({ type: subjectPostureType, schema: { parse: object } });
