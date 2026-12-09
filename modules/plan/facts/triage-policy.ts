import { defineFact } from '@mangekyo/kernel';
import { triagePolicyType } from '../views/triage-policy.ts';
import { strategicFactSchema } from '../views/strategic-alignment.ts';

export default defineFact({ type: triagePolicyType, schema: strategicFactSchema });
