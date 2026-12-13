import { defineDeriver, factId, readable, type GatherContext, type Revision } from '@mangekyo/kernel';
import { vocabCue } from '../facts/vocabulary/cue.ts';
import {
  materialText, textMaterialType, vocabCueDeriver, vocabCueSlotType, vocabCueType,
  type VocabCue, type VocabCueEvidence, type VocabCueGatherData, type VocabCueSlotKey,
} from '../views/vocab-cue-values.ts';
import { projectVocabCueReading, type VocabCueReading } from '../views/vocab-cue.ts';

/**
 * 槽位按材料版本键入。材料按固定版本读取，词汇声明按当前版本读取，二者都记入清单；
 * 声明撤回、材料更正或用途收窄后清单复核失败，读取方重新收集。
 */
export default defineDeriver<VocabCueSlotKey, VocabCueGatherData, VocabCueReading>({
  name: vocabCueDeriver, version: '1', slot: vocabCueSlotType,
  async gather(ctx: GatherContext, key: VocabCueSlotKey) {
    const material = await ctx.read.fact(factId(key.materialId), { mode: 'pinned', rev: key.materialRev });
    if (material.type !== textMaterialType) throw new Error('选读统计需要学习材料。');
    const cues: VocabCueEvidence[] = [];
    for (const signature of key.cueIds) {
      const [cueId, withMaterial] = signature.split('@');
      const [cueRev] = withMaterial?.split(':') ?? [];
      const cue = await readable(() => ctx.read.fact<VocabCue>(factId(cueId!), { mode: 'pinned', rev: Number(cueRev) as Revision }));
      if (!cue || cue.type !== vocabCueType) continue;
      const value = vocabCue(cue.value);
      // 原句所在材料版本必须仍获准学习，否则这条声明不进入选读证据。
      const source = await readable(() => ctx.read.fact(factId(value.materialId), { mode: 'pinned', rev: value.materialRev }));
      if (source?.type === textMaterialType) cues.push({ ref: cue.ref, value });
    }
    return { kind: 'input', data: { material: { id: key.materialId, rev: material.ref.rev, ...materialText(material.value) }, cues, consideredCueIds: key.cueIds }, effects: [] };
  },
  derive(input) {
    return { kind: 'value', value: projectVocabCueReading(input) };
  },
});
