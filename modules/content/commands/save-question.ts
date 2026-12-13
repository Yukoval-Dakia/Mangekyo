import { defineCommand } from '@mangekyo/kernel';
import { parseQuestionWrite } from './question/input.ts';
import { writeQuestion } from './question/writes.ts';

export default defineCommand({
  type: 'content.saveQuestion', destructive: false, schema: { parse: parseQuestionWrite },
  write: (ctx, input) => writeQuestion(ctx, input, 'revise'),
});
