import { defineFact } from '@mangekyo/kernel';
import { alignmentDecisionType } from '../views/strategic-alignment.ts';
import { object } from './common/fields.ts';

export default defineFact({ type: alignmentDecisionType, schema: { parse: object } });
