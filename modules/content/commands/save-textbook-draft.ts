import { defineCommand } from '@mangekyo/kernel';
import { parseTextbookDraft, saveTextbookDraft } from '../textbook-writes.ts';

export default defineCommand({
  type: 'content.saveTextbookDraft',
  destructive: true,
  requiredPurpose: 'storage',
  schema: { parse: parseTextbookDraft },
  write: saveTextbookDraft,
});
