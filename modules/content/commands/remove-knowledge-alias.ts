import { defineCommand } from '@mangekyo/kernel';
import { parseKnowledgeAliasInput } from './knowledge-entity/input.ts';
import { writeKnowledgeAliases } from './knowledge-entity/writes.ts';

export default defineCommand({ type: 'content.removeKnowledgeAlias', destructive: false, schema: { parse: parseKnowledgeAliasInput },
  write: (ctx, input) => writeKnowledgeAliases(ctx.read, input, false) });
