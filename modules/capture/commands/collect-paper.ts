import { defineCommand } from '@mangekyo/kernel';
import { collectPaperInput } from '../views/paper.ts';
import { collectPaperWrites } from './paper/collection.ts';

export default defineCommand({
  type: 'capture.collectPaper',
  destructive: true,
  schema: { parse: collectPaperInput },
  write: (ctx, input) => collectPaperWrites(ctx.read, input),
});
