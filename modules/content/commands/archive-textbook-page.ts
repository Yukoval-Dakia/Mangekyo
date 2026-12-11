import { defineCommand } from '@mangekyo/kernel';
import { parseTextbookHead } from '../views/textbook-writes.ts';
import { archiveTextbookPage } from './textbook/writes.ts';

export default defineCommand({
  type: 'content.archiveTextbookPage',
  destructive: true,
  schema: { parse: parseTextbookHead },
  write: archiveTextbookPage,
});
