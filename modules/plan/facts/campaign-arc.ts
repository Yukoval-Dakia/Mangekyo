import { defineFact } from '@mangekyo/kernel';
import { campaignArcType } from '../campaign-arc.ts';
import { strategicFactSchema } from '../strategic-alignment.ts';

export default defineFact({ type: campaignArcType, schema: strategicFactSchema });
