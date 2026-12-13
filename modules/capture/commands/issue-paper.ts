import { defineCommand } from '@mangekyo/kernel';
import { newPaperIssuance } from '../views/paper.ts';
import { issuePaperWrites } from './paper/collection.ts';

export default defineCommand({
  type: 'capture.issuePaper',
  destructive: false,
  schema: { parse: newPaperIssuance },
  write: (ctx, data) => issuePaperWrites(ctx.read, data),
});
