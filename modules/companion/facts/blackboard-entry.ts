import { defineFact } from '@mangekyo/kernel';
import { blackboardEntry, blackboardEntryType } from '../research-blackboard.ts';

export default defineFact({ type: blackboardEntryType, schema: { parse: blackboardEntry } });
