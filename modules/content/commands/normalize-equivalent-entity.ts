import { defineCommand } from '@mangekyo/kernel';
import { parseMergeKnowledgeEntity } from '../facts/knowledge-entity/proposal.ts';
import { mergeKnowledgeEntity } from './knowledge-entity/writes.ts';

/** Silent equivalent-name merge (companion, `revise`): the kernel only admits an unedited companion-born entity, so a learner-authored one still needs /inbox. */
export default defineCommand({ type: 'content.normalizeEquivalentEntity', destructive: false, schema: { parse: parseMergeKnowledgeEntity },
  write: (ctx, input) => mergeKnowledgeEntity(ctx, input, 'revise') });
