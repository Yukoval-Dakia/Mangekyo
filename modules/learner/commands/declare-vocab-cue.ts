import { defineCommand, factId, isFactNotFound, type FactWrite } from '@mangekyo/kernel';
import { vocabCue } from '../facts/vocabulary/cue.ts';
import { normalizeWord, record, text } from '../facts/vocabulary/fields.ts';
import {
  declareVocabCueCommand, materialText, textMaterialType,
  vocabCueFactId, vocabCuePurpose, vocabCueType,
} from '../views/vocab-cue-values.ts';
import { wordAt } from '../views/vocab-cue.ts';

// 撤回只需要材料和词形，认识或卡读必须绑定版本和偏移。
function vocabCueDeclareInput(input: unknown) {
  const value = record(input);
  const state = value.state;
  if (state !== 'known' && state !== 'stuck' && state !== 'cleared') throw new Error('请选择认识、卡住或撤回标记。');
  const word = normalizeWord(value.word);
  if (state === 'cleared') return { word, state: 'cleared' as const, materialId: text(value.materialId, '材料标识', 40) };
  return { ...vocabCue(value), state } as const;
}

export default defineCommand({
  type: declareVocabCueCommand,
  destructive: true,
  requiredPurpose: vocabCuePurpose,
  schema: { parse: vocabCueDeclareInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const id = vocabCueFactId(input.materialId, input.word);
    const current = await ctx.read.fact(id, { mode: 'following' }).catch(error => {
      if (isFactNotFound(error)) return undefined;
      throw error;
    });
    if (current && current.type !== vocabCueType) throw new Error('词汇记录类型不符。');
    if (input.state === 'cleared') {
      if (!current) throw new Error('这个词还没有词汇记录。');
      const previous = vocabCue(current.value);
      if (previous.state === 'cleared') return [];
      return [{ kind: 'correct', id, expectedRev: current.ref.rev, data: vocabCue({ ...previous, state: 'cleared' }) }];
    }
    const material = await ctx.read.fact(factId(input.materialId), { mode: 'pinned', rev: input.materialRev });
    if (material.type !== textMaterialType) throw new Error('只能在学习材料里标记词汇。');
    const { text } = materialText(material.value);
    if (!wordAt(text, input.word, input.offset)) throw new Error('请在这份材料里点选要标记的词。');
    const data = vocabCue({ word: input.word, state: input.state, materialId: input.materialId, materialRev: input.materialRev, offset: input.offset });
    if (current && JSON.stringify(vocabCue(current.value)) === JSON.stringify(data)) return [];
    return current
      ? [{ kind: 'correct', id, expectedRev: current.ref.rev, data }]
      : [{ kind: 'create', id, factType: vocabCueType, data, purpose: [vocabCuePurpose], sticky: true }];
  },
});
