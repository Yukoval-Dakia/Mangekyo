import { defineCommand } from '@mangekyo/kernel';
import { completeCloudIntakeCommand, parseIntakeCompletionInput, writeIntakeCompletion } from '../views/intake-document.ts';

export default defineCommand({
  type: completeCloudIntakeCommand,
  destructive: true,
  schema: {
    parse: input => parseIntakeCompletionInput(
      input,
      '云识别任务',
      extraction => extraction.method === 'mineru' && extraction.status !== 'pending' && extraction.status !== 'corrected',
    ),
  },
  write: (ctx, input) => writeIntakeCompletion(ctx, input, 'mineru'),
});
