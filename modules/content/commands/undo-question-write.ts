import { defineCommand } from '@mangekyo/kernel';
import { parseQuestionUndo, undoQuestion, undoQuestionCommand } from '../views/question-writes.ts';

export default defineCommand({
  type: undoQuestionCommand, destructive: true, schema: { parse: parseQuestionUndo },
  write: undoQuestion,
});
