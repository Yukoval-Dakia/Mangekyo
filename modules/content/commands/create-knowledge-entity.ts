import { defineCommand } from '@mangekyo/kernel';
import { parseCreateKnowledgeEntity } from '../facts/knowledge-entity/proposal.ts';
import { createKnowledgeEntity } from './knowledge-entity/writes.ts';

export default defineCommand({
  type: 'content.createKnowledgeEntity',
  destructive: true,
  schema: { parse: parseCreateKnowledgeEntity },
  write: createKnowledgeEntity,
});
