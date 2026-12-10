import { defineFact } from '@mangekyo/kernel';
import { ownWordsClaimType, ownWordsTakeawayValue } from '../views/takeaway-values.ts';

export default defineFact({ type: ownWordsClaimType, schema: { parse: ownWordsTakeawayValue } });
