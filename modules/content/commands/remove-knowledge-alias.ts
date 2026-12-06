import { defineCommand } from '@mangekyo/kernel';
import { parseKnowledgeAliasInput, removeKnowledgeAliasCommand, writeKnowledgeAliases } from '../knowledge-alias-support.ts';

export default defineCommand({ type: removeKnowledgeAliasCommand, destructive: false, schema: { parse: parseKnowledgeAliasInput },
  write: (ctx, input) => writeKnowledgeAliases(ctx.read, input, false) });
