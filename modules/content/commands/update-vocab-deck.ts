import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { updateVocabDeckInput } from './vocab-deck/input.ts';
import { updateVocabDeckCommand, vocabDeck, vocabDeckType } from '../views/vocab-deck.ts';
export default defineCommand({
  type: updateVocabDeckCommand, destructive: true, schema: { parse: updateVocabDeckInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const current = await ctx.read.fact(factId(input.deckId), { mode: 'following' });
    if (current.type !== vocabDeckType || current.ref.rev !== input.expectedRev) throw new Error('这本词书已在别处更新，请刷新后再试。');
    const previous = vocabDeck(current.value);
    const data = {
      ...previous,
      enabled: input.enabled ?? previous.enabled,
      title: input.title ?? previous.title,
    };
    if (data.enabled === previous.enabled && data.title === previous.title) return [];
    return [{ kind: 'correct', id: current.ref.id, expectedRev: current.ref.rev, data }];
  },
});
