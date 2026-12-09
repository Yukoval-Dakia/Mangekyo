import { defineFact } from '@mangekyo/kernel';
import { campaignArcType } from '../views/campaign-arc.ts';
import { strategicFactSchema } from '../views/strategic-alignment.ts';

export default defineFact({ type: campaignArcType, schema: strategicFactSchema });
