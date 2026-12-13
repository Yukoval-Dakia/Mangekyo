import { defineFact } from '@mangekyo/kernel';
import { planRule } from './rule/value.ts';

export default defineFact({ type: 'plan.rule', schema: { parse: planRule }, correctableFields: () => [''] });
