import { defineCommand } from '@mangekyo/kernel';
import { parseQuestionWrite } from './question/input.ts';
import { writeQuestion } from './question/writes.ts';

export default defineCommand({
  type: 'content.correctQuestion', destructive: true, schema: { parse: parseQuestionWrite },
  write: (ctx, input) => writeQuestion(ctx, input, 'correct'),
});
