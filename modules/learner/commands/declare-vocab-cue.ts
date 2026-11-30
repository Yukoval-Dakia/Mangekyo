import { defineCommand, factId, isFactNotFound, type FactWrite } from '@mangekyo/kernel';
import {
  declareVocabCueCommand, materialText, textMaterialType, uniqueEnglishWords, vocabCue, vocabCueDeclareInput,
  vocabCueFactId, vocabCuePurpose, vocabCueType,
} from '../vocab-cue.ts';

export default defineCommand({
  type: declareVocabCueCommand,
  destructive: true,
  requiredPurpose: vocabCuePurpose,
  schema: { parse: vocabCueDeclareInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const id = vocabCueFactId(input.word);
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
    const { title, text } = materialText(material.value);
    const sentence = input.sentence ?? '';
    if (!text.includes(sentence) || !uniqueEnglishWords(sentence).has(input.word) || !uniqueEnglishWords(text).has(input.word))
      throw new Error('请在这份材料里点选要标记的词。');
    const data = vocabCue({ word: input.word, state: input.state, materialId: input.materialId, materialRev: input.materialRev, sentence, title });
    if (current && JSON.stringify(vocabCue(current.value)) === JSON.stringify(data)) return [];
    return current
      ? [{ kind: 'correct', id, expectedRev: current.ref.rev, data }]
      : [{ kind: 'create', id, factType: vocabCueType, data, purpose: [vocabCuePurpose], sticky: true }];
  },
});
