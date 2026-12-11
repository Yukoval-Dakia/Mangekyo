import { defineCommand } from '@mangekyo/kernel';
import { parseTextbookPurpose } from '../views/textbook-writes.ts';
import { writeTextbookPurpose } from './textbook/writes.ts';

export default defineCommand({
  type: 'content.setTextbookTeaching',
  destructive: true,
  schema: { parse: parseTextbookPurpose },
  write: (ctx, input) => writeTextbookPurpose(ctx, input, 'teaching'),
});
