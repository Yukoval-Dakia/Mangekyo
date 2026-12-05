import { defineFact } from '@mangekyo/kernel';
import { blackboardLease, blackboardLeaseType } from '../research-blackboard.ts';

export default defineFact({ type: blackboardLeaseType, schema: { parse: blackboardLease } });
