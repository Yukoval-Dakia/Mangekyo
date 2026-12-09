import { defineSlot } from '@mangekyo/kernel';
import { materialType } from '../views/text-material.ts';

export default defineSlot({
  type: 'content.sourceGapCut',
  key: ({ materialId, materialRev }: { readonly materialId: string; readonly materialRev: number }) =>
    JSON.stringify([materialId, materialRev, 'source_gap_cut@1']),
  triggers: [{ kind: 'fact', factType: materialType }],
  policy: 'lazy',
});
