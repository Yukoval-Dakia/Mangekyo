import { defineCommand } from '@mangekyo/kernel';
import { parseTextbookDraft } from '../views/textbook-writes.ts';
import { saveTextbookDraft } from './textbook/writes.ts';

export default defineCommand({
  type: 'content.saveTextbookDraft',
  destructive: true,
  requiredPurpose: 'storage',
  schema: { parse: parseTextbookDraft },
  write: saveTextbookDraft,
});
