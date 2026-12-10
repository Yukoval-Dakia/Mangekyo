import { defineCommand } from '@mangekyo/kernel';
import { collectPaperInput, collectPaperWrites } from '../views/paper.ts';

export default defineCommand({
  type: 'capture.collectPaper',
  destructive: true,
  schema: { parse: collectPaperInput },
  write: (ctx, input) => collectPaperWrites(ctx.read, input),
});
