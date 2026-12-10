import { defineFact } from '@mangekyo/kernel';
import { recallIssuance, recallIssuanceType } from '../views/recall-values.ts';

export default defineFact({ type: recallIssuanceType, schema: { parse: recallIssuance } });
