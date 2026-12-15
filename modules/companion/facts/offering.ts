import { defineFact } from '@mangekyo/kernel';
import { offeringType, parseOffering } from './offering/contract.ts';

export default defineFact({ type: offeringType, schema: { parse: parseOffering } });
