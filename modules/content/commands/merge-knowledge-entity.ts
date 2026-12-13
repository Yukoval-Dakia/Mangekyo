import { defineCommand } from '@mangekyo/kernel';
import { parseMergeKnowledgeEntity } from '../facts/knowledge-entity/proposal.ts';
import { mergeEntityCommand } from '../views/graph-evolution.ts';
import { mergeKnowledgeEntity } from './knowledge-entity/writes.ts';

export default defineCommand({
  type: mergeEntityCommand,
  destructive: true,
  schema: { parse: parseMergeKnowledgeEntity },
  write: mergeKnowledgeEntity,
});
