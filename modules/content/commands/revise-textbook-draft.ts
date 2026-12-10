import { defineCommand } from '@mangekyo/kernel';
import { parseTextbookRevision } from '../views/textbook-edits.ts';
import { writeTextbookRevision } from '../views/textbook-writes.ts';

export default defineCommand({
  type: 'content.reviseTextbookDraft',
  destructive: false,
  schema: { parse: parseTextbookRevision },
  write: (ctx, input) => writeTextbookRevision(ctx, input, 'revise'),
});
