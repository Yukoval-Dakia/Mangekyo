import { defineFact } from '@mangekyo/kernel';
import { campaignArcType } from '../views/campaign-arc.ts';
import { object } from './common/fields.ts';

export default defineFact({ type: campaignArcType, schema: { parse: object } });
