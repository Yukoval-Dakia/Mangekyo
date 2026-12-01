import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { updateVocabDeckCommand, updateVocabDeckInput, vocabDeck, vocabDeckType } from '../vocab-deck.ts';
export default defineCommand({
  type: updateVocabDeckCommand, destructive: true, schema: { parse: updateVocabDeckInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const current = await ctx.read.fact(input.deckId as never, { mode: 'following' });
    if (current.type !== vocabDeckType || current.ref.rev !== input.expectedRev) throw new Error('这本词书已在别处更新，请刷新后再试。');
    const data = { ...vocabDeck(current.value), ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...(input.title === undefined ? {} : { title: input.title }) };
    if (JSON.stringify(data) === JSON.stringify(vocabDeck(current.value))) return [];
    return [{ kind: 'correct', id: input.deckId as never, expectedRev: input.expectedRev as never, data }];
  },
});
