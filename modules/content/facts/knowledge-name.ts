import { defineFact } from '@mangekyo/kernel';
import { knowledgeNameType, parseKnowledgeName } from '../views/knowledge-entity.ts';

export default defineFact({ type: knowledgeNameType, schema: { parse: parseKnowledgeName } });
