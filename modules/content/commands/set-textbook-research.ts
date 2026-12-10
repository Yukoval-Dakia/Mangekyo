import { defineCommand } from '@mangekyo/kernel';
import { parseTextbookPurpose, writeTextbookPurpose } from '../views/textbook-writes.ts';

export default defineCommand({
  type: 'content.setTextbookResearch',
  destructive: true,
  schema: { parse: parseTextbookPurpose },
  write: (ctx, input) => writeTextbookPurpose(ctx, input, 'background-research'),
});
