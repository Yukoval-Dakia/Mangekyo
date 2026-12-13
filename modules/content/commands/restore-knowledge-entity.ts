import { defineCommand } from '@mangekyo/kernel';
import { parseKnowledgeRestoreInput } from './knowledge-entity/input.ts';
import { writeKnowledgeRestore } from './knowledge-entity/writes.ts';

export default defineCommand({ type: 'content.restoreKnowledgeEntity', destructive: false, schema: { parse: parseKnowledgeRestoreInput },
  write: (ctx, input) => writeKnowledgeRestore(ctx.read, input) });
