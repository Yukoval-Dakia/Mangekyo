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
      ({ method, status, stage }) => {
        if (status === 'pending' || status === 'corrected') return false;
        if (method === 'mineru') return true;
        if (!['pdfkit', 'pdfkit+vision', 'vision'].includes(method)) return false;
        return stage === (status === 'failed' ? 'failed' : 'fallback');
      },
    ),
  },
  write: (ctx, input) => writeIntakeCompletion(ctx, input, 'mineru'),
});
