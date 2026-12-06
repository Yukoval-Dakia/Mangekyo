import { defineFact } from '@mangekyo/kernel';
import { inquiryBacklogEntry, inquiryBacklogEntryType } from '../inquiry-backlog.ts';

export default defineFact({ type: inquiryBacklogEntryType, schema: { parse: inquiryBacklogEntry } });
