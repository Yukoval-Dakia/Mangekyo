import { defineFact } from '@mangekyo/kernel';
import { strategicFactSchema, alignmentDecisionType } from '../views/strategic-alignment.ts';

export default defineFact({ type: alignmentDecisionType, schema: strategicFactSchema });
