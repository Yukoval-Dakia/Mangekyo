import { defineCommand } from '@mangekyo/kernel';
import { addKnowledgeAliasCommand, parseKnowledgeAliasInput, writeKnowledgeAliases } from '../views/knowledge-entity-writes.ts';

export default defineCommand({ type: addKnowledgeAliasCommand, destructive: false, schema: { parse: parseKnowledgeAliasInput },
  write: (ctx, input) => writeKnowledgeAliases(ctx.read, input, true) });
