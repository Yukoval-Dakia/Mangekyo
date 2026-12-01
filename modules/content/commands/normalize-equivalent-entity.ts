import { defineCommand } from '@mangekyo/kernel';
import { normalizeEquivalentEntityCommand } from '../knowledge-alias-support.ts';
import { mergeKnowledgeEntity, parseMergeKnowledgeEntity } from '../knowledge-entity-writes.ts';

/** Silent equivalent-name merge (companion, `revise`): the kernel only admits an unedited companion-born entity, so a learner-authored one still needs /inbox. */
export default defineCommand({ type: normalizeEquivalentEntityCommand, destructive: false, schema: { parse: parseMergeKnowledgeEntity },
  write: (ctx, input) => mergeKnowledgeEntity(ctx, input, 'revise') });
