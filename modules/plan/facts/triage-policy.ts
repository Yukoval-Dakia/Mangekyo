import { defineFact } from '@mangekyo/kernel';
import { triagePolicyType } from '../views/triage-policy.ts';
import { object } from './common/fields.ts';

export default defineFact({ type: triagePolicyType, schema: { parse: object } });
