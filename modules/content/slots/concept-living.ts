import { defineSlot } from '@mangekyo/kernel';
import { assetType } from '../views/asset-contract.ts';
import { conceptLivingKey, conceptLivingSlotType } from '../views/graph-evolution.ts';
import { knowledgeEdgeType } from '../views/knowledge-edge.ts';

export default defineSlot({
  type: conceptLivingSlotType,
  key: conceptLivingKey,
  triggers: [
    { kind: 'fact', factType: assetType },
    { kind: 'fact', factType: knowledgeEdgeType },
  ],
  policy: 'lazy',
});
