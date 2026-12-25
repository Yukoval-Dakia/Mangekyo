import {
  parseMemorizeCardKind, parseMemorizeDeckKind, type MemorizeCardKind, type MemorizeDeckKind,
} from '@mangekyo/contracts';
import type { VocabDeckChunk, VocabDeckEntry, VocabDeckMedia } from '../../views/vocab-deck.ts';
import { storable, ulidPattern } from '../../views/parse.ts';

export function bad(label: string): never {
  throw new Error(label + '无效。');
}
export const rec = (value: unknown, label: string): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : bad(label);
const langOf = (value: unknown): 'en' | 'zh' => value === 'en' || value === 'zh' ? value : bad('词书语言');
export const deckLangOf = (value: unknown) => value === 'mixed' ? 'mixed' : langOf(value);
export const deckKindOf = (value: unknown): MemorizeDeckKind => parseMemorizeDeckKind(value) ?? bad('卡包类型');
const cardKindOf = (value: unknown): MemorizeCardKind => parseMemorizeCardKind(value) ?? bad('卡片类型');
export const list = (value: unknown, max: number, label: string): unknown[] =>
  Array.isArray(value) && value.length <= max ? value : bad(label);
export const num = (value: unknown, min: number, max: number, label: string): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : bad(label);
export const text = (value: unknown, label: string, max: number): string =>
  storable(value) && value.trim() && value.length <= max ? value.trim() : bad(label);
const strs = (value: unknown, max: number, each: number, label: string): readonly string[] =>
  list(value, max, label).every(item => typeof item === 'string' && item.length <= each) ? value as string[] : bad(label);
export const vocabUlid = (value: unknown, label = '标识'): string =>
  typeof value === 'string' && ulidPattern.test(value) ? value : bad(label);

export function vocabDeckEntry(input: unknown): VocabDeckEntry {
  const value = rec(input, '词条'), cloze = value.cloze === undefined ? undefined : rec(value.cloze, '挖空');
  return {
    head: text(value.head, '词头', 200), lang: langOf(value.lang), gloss: text(value.gloss, '释义', 2000),
    mediaKeys: strs(value.mediaKeys, 32, 96, '词条媒体'), tags: strs(value.tags, 16, 64, '词条标签'),
    ...(value.kind === undefined ? {} : { kind: cardKindOf(value.kind) }),
    ...(value.phonetic === undefined ? {} : { phonetic: text(value.phonetic, '音标', 200) }),
    ...(value.example === undefined ? {} : { example: text(value.example, '例句', 1000) }),
    ...(cloze === undefined ? {} : {
      cloze: {
        target: text(cloze.target, '挖空词', 200),
        ...(cloze.formOf === undefined ? {} : { formOf: text(cloze.formOf, '词形所属词头', 200) }),
        ...(cloze.hint === undefined ? {} : { hint: text(cloze.hint, '挖空提示', 200) }),
      },
    }),
  };
}

export function vocabDeckMedia(input: unknown): VocabDeckMedia {
  const value = rec(input, '媒体'), key = value.key, kind = value.kind, sha256 = value.sha256, mediaType = value.mediaType;
  if (typeof key !== 'string' || !key.length || key.length > 96 || /[\u0000-\u001f\u007f/\\]/.test(key) || (kind !== 'audio' && kind !== 'image')
    || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || typeof mediaType !== 'string' || !/^[\w.+-]+\/[\w.+-]{1,32}$/.test(mediaType)) bad('媒体');
  return { key, kind, sha256, mediaType, size: num(value.size, 1, 2 * 1024 * 1024, '媒体大小'), page: num(value.page, 1, 512, '媒体页码') } as VocabDeckMedia;
}

export function vocabDeckChunk(input: unknown): VocabDeckChunk {
  const value = rec(input, '词书分片');
  return {
    deckId: vocabUlid(value.deckId, '词书标识'), index: num(value.index, 0, 24, '分片序号'),
    entries: list(value.entries, 200, '词条分片').map(vocabDeckEntry),
  };
}
