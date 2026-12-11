import { defineCommand } from '@mangekyo/kernel';
import { parseMergeKnowledgeEntity } from '../views/graph-evolution.ts';
import { normalizeEquivalentEntityCommand } from '../views/knowledge-entity-writes.ts';
import { mergeKnowledgeEntity } from './knowledge-entity/writes.ts';

/** Silent equivalent-name merge (companion, `revise`): the kernel only admits an unedited companion-born entity, so a learner-authored one still needs /inbox. */
export default defineCommand({ type: normalizeEquivalentEntityCommand, destructive: false, schema: { parse: parseMergeKnowledgeEntity },
  write: (ctx, input) => mergeKnowledgeEntity(ctx, input, 'revise') });
