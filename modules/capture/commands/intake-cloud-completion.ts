import { defineCommand } from '@mangekyo/kernel';
import { completeCloudIntakeCommand } from '../views/intake-document.ts';
import { parseIntakeCompletionInput, writeIntakeCompletion } from './intake/updates.ts';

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
