import { defineCommand } from '@mangekyo/kernel';
import { addKnowledgeAliasCommand, parseKnowledgeAliasInput } from '../views/knowledge-entity-writes.ts';
import { writeKnowledgeAliases } from './knowledge-entity/writes.ts';

export default defineCommand({ type: addKnowledgeAliasCommand, destructive: false, schema: { parse: parseKnowledgeAliasInput },
  write: (ctx, input) => writeKnowledgeAliases(ctx.read, input, true) });
