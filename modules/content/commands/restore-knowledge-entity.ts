import { defineCommand } from '@mangekyo/kernel';
import { parseKnowledgeRestoreInput, restoreKnowledgeEntityCommand } from '../views/knowledge-entity-writes.ts';
import { writeKnowledgeRestore } from './knowledge-entity/writes.ts';

export default defineCommand({ type: restoreKnowledgeEntityCommand, destructive: false, schema: { parse: parseKnowledgeRestoreInput },
  write: (ctx, input) => writeKnowledgeRestore(ctx.read, input) });
