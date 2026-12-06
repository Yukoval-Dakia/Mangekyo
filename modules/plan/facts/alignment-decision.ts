import { defineFact } from '@mangekyo/kernel';
import { strategicFactSchema, alignmentDecisionType } from '../strategic-alignment.ts';

export default defineFact({ type: alignmentDecisionType, schema: strategicFactSchema });
