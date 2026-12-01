import { defineCommand } from '@mangekyo/kernel';
import { parseKnowledgeRestoreInput, restoreKnowledgeEntityCommand, writeKnowledgeRestore } from '../knowledge-alias-support.ts';

export default defineCommand({ type: restoreKnowledgeEntityCommand, destructive: false, schema: { parse: parseKnowledgeRestoreInput },
  write: (ctx, input) => writeKnowledgeRestore(ctx.read, input) });
