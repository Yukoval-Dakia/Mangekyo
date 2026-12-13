import { defineFact } from '@mangekyo/kernel';
import { claimValue } from './memory/claim.ts';

export default defineFact({ type: 'companion.claim', schema: { parse: claimValue } });
