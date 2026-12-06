import { defineFact } from '@mangekyo/kernel';
import { triagePolicyType } from '../triage-policy.ts';
import { strategicFactSchema } from '../strategic-alignment.ts';

export default defineFact({ type: triagePolicyType, schema: strategicFactSchema });
