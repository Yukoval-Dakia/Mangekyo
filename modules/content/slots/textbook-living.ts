import { defineSlot } from '@mangekyo/kernel';
import { textbookPageType } from '../views/asset-contract.ts';
import { textbookLivingKey, textbookLivingSlotType } from '../views/graph-evolution.ts';
import { knowledgeEdgeType } from '../views/knowledge-edge.ts';

export default defineSlot({
  type: textbookLivingSlotType,
  key: textbookLivingKey,
  triggers: [
    { kind: 'fact', factType: textbookPageType },
    { kind: 'fact', factType: knowledgeEdgeType },
  ],
  policy: 'lazy',
});
