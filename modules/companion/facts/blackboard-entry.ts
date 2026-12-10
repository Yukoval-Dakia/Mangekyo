import { defineFact } from '@mangekyo/kernel';
import { blackboardEntry, blackboardEntryType } from '../views/research-blackboard.ts';

export default defineFact({ type: blackboardEntryType, schema: { parse: blackboardEntry } });
