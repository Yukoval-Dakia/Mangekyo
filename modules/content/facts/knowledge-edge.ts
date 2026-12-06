import { defineFact } from '@mangekyo/kernel';
import { knowledgeEdgeType, parseKnowledgeEdge } from '../views/knowledge-edge.ts';

export default defineFact({
  type: knowledgeEdgeType,
  schema: { parse: parseKnowledgeEdge },
});
