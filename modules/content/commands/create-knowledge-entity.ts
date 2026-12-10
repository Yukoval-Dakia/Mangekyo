import { defineCommand } from '@mangekyo/kernel';
import { parseCreateKnowledgeEntity } from '../views/graph-evolution.ts';
import { createKnowledgeEntity } from '../views/knowledge-entity-writes.ts';

export default defineCommand({
  type: 'content.createKnowledgeEntity',
  destructive: true,
  schema: { parse: parseCreateKnowledgeEntity },
  write: createKnowledgeEntity,
});
