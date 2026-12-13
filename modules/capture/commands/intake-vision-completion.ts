import { defineCommand } from '@mangekyo/kernel';
import { completeVisionIntakeCommand } from '../views/intake-document.ts';
import { parseIntakeCompletionInput, writeIntakeCompletion } from './intake/updates.ts';

export default defineCommand({
  type: completeVisionIntakeCommand,
  destructive: true,
  schema: {
    parse: input => parseIntakeCompletionInput(
      input,
      '视觉识别任务',
      extraction => (extraction.method === 'vision_llm' || extraction.method === 'vision_fallback') &&
        (extraction.status === 'ok' || extraction.status === 'partial' || extraction.status === 'failed'),
    ),
  },
  write: (ctx, input) => writeIntakeCompletion(ctx, input, 'vision_llm'),
});
