import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { findFact } from '../views/parse.ts';
import { importVocabDeckInput } from './vocab-deck/input.ts';
import {
  importVocabDeckCommand,
  vocabDeck,
  vocabDeckChunkId,
  vocabDeckChunkType,
  vocabDeckType,
} from '../views/vocab-deck.ts';

export default defineCommand({
  type: importVocabDeckCommand,
  destructive: false,
  schema: { parse: importVocabDeckInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const deckId = factId(input.deckId);
    const deck = {
      title: input.title,
      lang: input.lang,
      ...(input.deckKind === undefined ? {} : { deckKind: input.deckKind }),
      entryCount: input.entries.length,
      mediaCount: input.media.length,
      enabled: input.enabled,
      importedAt: new Date().toISOString(),
      mediaManifest: input.media,
    };
    const existing = await findFact(ctx.read, deckId);
    if (existing) {
      if (existing.type !== vocabDeckType) throw new Error('词书标识已被占用。');
      if (JSON.stringify({ ...vocabDeck(existing.value), importedAt: '' }) !== JSON.stringify({ ...deck, importedAt: '' }))
        throw new Error('这本词书已按其他内容导入。');
      return [];
    }
    const writes: FactWrite[] = [{ kind: 'create', id: deckId, factType: vocabDeckType, data: deck, purpose: ['storage'], sticky: true }];
    for (let index = 0; index * 200 < input.entries.length; index += 1) {
      writes.push({
        kind: 'create',
        id: vocabDeckChunkId(input.deckId, index),
        factType: vocabDeckChunkType,
        data: { deckId: input.deckId, index, entries: input.entries.slice(index * 200, index * 200 + 200) },
        purpose: ['storage'],
        sticky: true,
      });
    }
    return writes;
  },
});
