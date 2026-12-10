import { defineCommand } from '@mangekyo/kernel';
import { parseKnowledgeRestoreInput, restoreKnowledgeEntityCommand, writeKnowledgeRestore } from '../views/knowledge-entity-writes.ts';

export default defineCommand({ type: restoreKnowledgeEntityCommand, destructive: false, schema: { parse: parseKnowledgeRestoreInput },
  write: (ctx, input) => writeKnowledgeRestore(ctx.read, input) });
