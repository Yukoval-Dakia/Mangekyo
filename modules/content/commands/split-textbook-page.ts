import { defineCommand } from '@mangekyo/kernel';
import { parseSplitTextbookPage, splitTextbookPage } from '../textbook-writes.ts';

export default defineCommand({
  type: 'content.splitTextbookPage',
  destructive: true,
  schema: { parse: parseSplitTextbookPage },
  write: splitTextbookPage,
});
