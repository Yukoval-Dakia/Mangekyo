import { defineCommand } from '@mangekyo/kernel';
import { createKnowledgeEdgeCommand, parseEdgeWrite, writeKnowledgeEdge } from '../knowledge-edge.ts';
import { fields, record } from '../parse.ts';

export default defineCommand({
  type: createKnowledgeEdgeCommand, destructive: true,
  schema: {
    parse(input: unknown) {
      const value = record(input);
      fields(value, 'id', 'purpose', 'edge', 'existingPrerequisiteEdgeIds');
      return parseEdgeWrite(value);
    },
  },
  write: (ctx, input) => writeKnowledgeEdge(ctx, input),
});
