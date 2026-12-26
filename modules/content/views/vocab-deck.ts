import type { MemorizeCardKind, MemorizeDeckKind } from '@mangekyo/contracts';
import { factId, stableId } from '@mangekyo/kernel';
import { deckKindOf, deckLangOf, list, num, rec, text, vocabDeckMedia } from '../facts/vocab-deck/values.ts';

export const vocabDeckType = 'content.vocabDeck', vocabDeckChunkType = 'content.vocabDeckChunk';
export const importVocabDeckCommand = 'content.importVocabDeck', updateVocabDeckCommand = 'content.updateVocabDeck', eraseVocabDeckCommand = 'content.eraseVocabDeck';
export type VocabDeckEntry = {
  head: string; lang: 'en' | 'zh'; gloss: string; kind?: MemorizeCardKind;
  phonetic?: string; example?: string; cloze?: { target: string; hint?: string; formOf?: string };
  mediaKeys: readonly string[]; tags: readonly string[];
};
export type VocabDeckMedia = { key: string; kind: 'audio' | 'image'; sha256: string; size: number; mediaType: string; page: number };
export type VocabDeck = {
  title: string; lang: 'en' | 'zh' | 'mixed'; deckKind?: MemorizeDeckKind;
  entryCount: number; mediaCount: number; enabled: boolean; importedAt: string;
  mediaManifest: readonly VocabDeckMedia[];
};
export type VocabDeckChunk = { deckId: string; index: number; entries: readonly VocabDeckEntry[] };
export const vocabDeck = (input: unknown): VocabDeck => {
  const value = rec(input, '词书');
  return {
    title: text(value.title, '词书名', 200),
    lang: deckLangOf(value.lang),
    ...(value.deckKind === undefined ? {} : { deckKind: deckKindOf(value.deckKind) }),
    enabled: value.enabled === true,
    importedAt: text(value.importedAt, '导入时间', 40),
    entryCount: num(value.entryCount, 1, 5000, '词条数'),
    mediaCount: num(value.mediaCount, 0, 512, '媒体数'),
    mediaManifest: list(value.mediaManifest, 512, '媒体清单').map(vocabDeckMedia),
  };
};
export const vocabDeckChunkCount = (entryCount: number) => Math.ceil(entryCount / 200), vocabDeckChunkId = (deckId: string, index: number) => factId(stableId('vocab-deck-chunk', deckId, String(index)));
