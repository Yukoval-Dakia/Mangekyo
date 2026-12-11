import { defineCommand } from '@mangekyo/kernel';
import { parseQuestionUndo, undoQuestionCommand } from '../views/question-writes.ts';
import { undoQuestion } from './question/writes.ts';

export default defineCommand({
  type: undoQuestionCommand, destructive: true, schema: { parse: parseQuestionUndo },
  write: undoQuestion,
});
