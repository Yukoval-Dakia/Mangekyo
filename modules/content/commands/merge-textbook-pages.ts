import { defineCommand } from '@mangekyo/kernel';
import { mergeTextbookPages, parseMergeTextbookPages } from '../textbook-writes.ts';

export default defineCommand({
  type: 'content.mergeTextbookPages',
  destructive: true,
  schema: { parse: parseMergeTextbookPages },
  write: mergeTextbookPages,
});
