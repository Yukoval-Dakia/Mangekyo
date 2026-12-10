import { defineSlot } from '@mangekyo/kernel';
import { textMaterialType, vocabCueSlotKey, vocabCueSlotType, vocabCueType } from '../views/vocab-cue-values.ts';

/** 按材料版本键入；读取方在材料或任一词汇声明变化后重新收集。 */
export default defineSlot({
  type: vocabCueSlotType,
  key: (input: { materialId: string; materialRev: number }) => vocabCueSlotKey(input.materialId, input.materialRev),
  triggers: [{ kind: 'fact', factType: vocabCueType }, { kind: 'fact', factType: textMaterialType }],
  policy: 'lazy',
});
