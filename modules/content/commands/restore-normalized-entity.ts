import { defineCommand } from '@mangekyo/kernel';
import { parseKnowledgeRestoreInput } from './knowledge-entity/input.ts';
import { writeKnowledgeRestore } from './knowledge-entity/writes.ts';

/** Undo of a silent merge (companion, `revise`); the explicit learner-approved merge keeps using `restoreKnowledgeEntity`. */
export default defineCommand({ type: 'content.restoreNormalizedEntity', destructive: false, schema: { parse: parseKnowledgeRestoreInput },
  write: (ctx, input) => writeKnowledgeRestore(ctx.read, input, 'revise') });
