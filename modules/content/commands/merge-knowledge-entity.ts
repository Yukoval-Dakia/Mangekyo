import { defineCommand } from '@mangekyo/kernel';
import { parseMergeKnowledgeEntity } from '../views/graph-evolution.ts';
import { mergeKnowledgeEntity } from '../views/knowledge-entity-writes.ts';

export default defineCommand({
  type: 'content.mergeKnowledgeEntity',
  destructive: true,
  schema: { parse: parseMergeKnowledgeEntity },
  write: mergeKnowledgeEntity,
});
