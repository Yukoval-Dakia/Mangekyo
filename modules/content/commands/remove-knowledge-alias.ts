import { defineCommand } from '@mangekyo/kernel';
import { parseKnowledgeAliasInput, removeKnowledgeAliasCommand } from '../views/knowledge-entity-writes.ts';
import { writeKnowledgeAliases } from './knowledge-entity/writes.ts';

export default defineCommand({ type: removeKnowledgeAliasCommand, destructive: false, schema: { parse: parseKnowledgeAliasInput },
  write: (ctx, input) => writeKnowledgeAliases(ctx.read, input, false) });
