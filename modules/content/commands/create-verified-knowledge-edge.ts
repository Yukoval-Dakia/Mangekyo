import { defineCommand } from '@mangekyo/kernel';
import { createVerifiedKnowledgeEdgeCommand, parseEdgeWrite, sourceUse, writeKnowledgeEdge } from '../views/knowledge-edge.ts';
import { fields, record } from '../views/parse.ts';

export default defineCommand({
  type: createVerifiedKnowledgeEdgeCommand, destructive: false,
  schema: {
    parse(input: unknown) {
      const value = record(input);
      fields(value, 'id', 'purpose', 'edge', 'verification', 'existingPrerequisiteEdgeIds');
      return { ...parseEdgeWrite(value), verification: sourceUse(value.verification) };
    },
  },
  write: (ctx, input) => writeKnowledgeEdge(ctx, input),
});
