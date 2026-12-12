import { defineCommand } from '@mangekyo/kernel';
import { parseTextbookHead } from '../views/textbook-writes.ts';
import { correctTextbookPage, readTextbookHead } from './textbook/writes.ts';

export default defineCommand({
  type: 'content.archiveTextbookPage',
  destructive: true,
  schema: { parse: parseTextbookHead },
  async write(ctx, input) {
    const { snapshot, page } = await readTextbookHead(ctx, input);
    return [correctTextbookPage(snapshot, { ...page, archived: true })];
  },
});
