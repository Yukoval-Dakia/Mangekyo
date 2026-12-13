import { defineFact } from '@mangekyo/kernel';
import { recallIssuance } from './recall/values.ts';
import { recallIssuanceType } from '../views/recall-values.ts';

export default defineFact({ type: recallIssuanceType, schema: { parse: recallIssuance } });
