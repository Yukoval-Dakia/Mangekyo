import { defineFact } from '@mangekyo/kernel';
import { parseTextbookConflict, textbookConflictType } from '../views/textbook-edits.ts';

export default defineFact({
  type: textbookConflictType,
  schema: { parse: parseTextbookConflict },
});
