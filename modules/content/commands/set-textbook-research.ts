import { defineCommand } from '@mangekyo/kernel';
import { parseTextbookPurpose } from './textbook/input.ts';
import { writeTextbookPurpose } from './textbook/writes.ts';

export default defineCommand({
  type: 'content.setTextbookResearch',
  destructive: true,
  schema: { parse: parseTextbookPurpose },
  write: (ctx, input) => writeTextbookPurpose(ctx, input, 'background-research'),
});
