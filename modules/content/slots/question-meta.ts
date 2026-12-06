import { defineSlot } from '@mangekyo/kernel';
import { assetType } from '../views/asset-contract.ts';
import { questionKey, questionMetaDraftType, questionMetaType } from '../views/question-state.ts';

export default defineSlot({
  type: questionMetaType,
  key: questionKey,
  triggers: [
    { kind: 'fact', factType: assetType },
    { kind: 'fact', factType: questionMetaDraftType },
  ],
  policy: 'lazy',
});
