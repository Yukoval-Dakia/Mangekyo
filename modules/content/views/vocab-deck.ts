import { factId, stableId } from '@mangekyo/kernel';
export const vocabDeckType = 'content.vocabDeck', vocabDeckChunkType = 'content.vocabDeckChunk';
export const importVocabDeckCommand = 'content.importVocabDeck', updateVocabDeckCommand = 'content.updateVocabDeck', eraseVocabDeckCommand = 'content.eraseVocabDeck';
export type VocabDeckEntry = { head: string; lang: 'en' | 'zh'; gloss: string; phonetic?: string; example?: string; cloze?: { target: string; hint?: string }; mediaKeys: readonly string[]; tags: readonly string[] };
export type VocabDeckMedia = { key: string; kind: 'audio' | 'image'; sha256: string; size: number; mediaType: string; page: number };
export type VocabDeck = { title: string; lang: 'en' | 'zh' | 'mixed'; entryCount: number; mediaCount: number; enabled: boolean; importedAt: string; mediaManifest: readonly VocabDeckMedia[] };
export type VocabDeckChunk = { deckId: string; index: number; entries: readonly VocabDeckEntry[] };
type AnyRecord = Record<string, unknown>;
const bad = (label: string): never => { throw new Error(`${label}无效。`); },
  rec = (value: unknown, label: string): AnyRecord => value && typeof value === 'object' && !Array.isArray(value) ? value as AnyRecord : bad(label),
  langOf = (value: unknown): 'en' | 'zh' => value === 'en' || value === 'zh' ? value : bad('词书语言'),
  deckLangOf = (value: unknown): 'en' | 'zh' | 'mixed' => value === 'en' || value === 'zh' || value === 'mixed' ? value : bad('词书语言'),
  list = (value: unknown, max: number, label: string): unknown[] => Array.isArray(value) && value.length <= max ? value : bad(label);
const num = (value: unknown, min: number, max: number, label: string): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : bad(label);
const text = (value: unknown, label: string, max: number): string => typeof value === 'string' && value.trim() && value.length <= max && value.isWellFormed() && !value.includes('\0') ? value.trim() : bad(label);
const strs = (value: unknown, max: number, each: number, label: string): readonly string[] => list(value, max, label).every(item => typeof item === 'string' && item.length <= each) ? value as string[] : bad(label);
export const vocabUlid = (value: unknown, label = '标识'): string => typeof value === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value) ? value : bad(label);
export function vocabDeckEntry(input: unknown): VocabDeckEntry {
  const value = rec(input, '词条'), cloze = value.cloze === undefined ? undefined : rec(value.cloze, '挖空');
  return {
    head: text(value.head, '词头', 200), lang: langOf(value.lang), gloss: text(value.gloss, '释义', 2000),
    mediaKeys: strs(value.mediaKeys, 32, 96, '词条媒体'), tags: strs(value.tags, 16, 64, '词条标签'),
    ...(value.phonetic === undefined ? {} : { phonetic: text(value.phonetic, '音标', 200) }), ...(value.example === undefined ? {} : { example: text(value.example, '例句', 1000) }),
    ...(cloze === undefined ? {} : { cloze: { target: text(cloze.target, '挖空词', 200), ...(cloze.hint === undefined ? {} : { hint: text(cloze.hint, '挖空提示', 200) }) } }) }; }
export function vocabDeckMedia(input: unknown): VocabDeckMedia {
  const value = rec(input, '媒体'), key = value.key, kind = value.kind, sha256 = value.sha256, mediaType = value.mediaType;
  if (typeof key !== 'string' || !key.length || key.length > 96 || /[\u0000-\u001f\u007f/\\]/.test(key) || (kind !== 'audio' && kind !== 'image')
    || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || typeof mediaType !== 'string' || !/^[\w.+-]+\/[\w.+-]{1,32}$/.test(mediaType)) bad('媒体');
  return { key, kind, sha256, mediaType, size: num(value.size, 1, 2 * 1024 * 1024, '媒体大小'), page: num(value.page, 1, 512, '媒体页码') } as VocabDeckMedia;
}
export const vocabDeck = (input: unknown): VocabDeck => { const value = rec(input, '词书');
  return { title: text(value.title, '词书名', 200), lang: deckLangOf(value.lang), enabled: value.enabled === true, importedAt: text(value.importedAt, '导入时间', 40),
    entryCount: num(value.entryCount, 1, 5000, '词条数'), mediaCount: num(value.mediaCount, 0, 512, '媒体数'),
    mediaManifest: list(value.mediaManifest, 512, '媒体清单').map(vocabDeckMedia) }; };
export const vocabDeckChunk = (input: unknown): VocabDeckChunk => { const value = rec(input, '词书分片');
  return { deckId: vocabUlid(value.deckId, '词书标识'), index: num(value.index, 0, 24, '分片序号'), entries: list(value.entries, 200, '词条分片').map(vocabDeckEntry) }; };
export const importVocabDeckInput = (input: unknown) => { const value = rec(input, '导入请求'), entries = list(value.entries, 5000, '导入词条');
  if (!entries.length) bad('导入词条');
  return { deckId: vocabUlid(value.deckId, '词书标识'), title: text(value.title, '词书名', 200), lang: deckLangOf(value.lang), enabled: value.enabled !== false,
    entries: entries.map(vocabDeckEntry), media: list(value.media, 512, '导入媒体').map(vocabDeckMedia) }; };
export const updateVocabDeckInput = (input: unknown) => { const value = rec(input, '词书更新');
  return { deckId: vocabUlid(value.deckId, '词书标识'), expectedRev: num(value.expectedRev, 1, 2_147_483_647, '词书版本'),
    ...(value.enabled === undefined ? {} : { enabled: value.enabled === true }),
    ...(value.title === undefined ? {} : { title: text(value.title, '词书名', 200) }) }; };
export const vocabDeckChunkCount = (entryCount: number) => Math.ceil(entryCount / 200), vocabDeckChunkId = (deckId: string, index: number) => factId(stableId('vocab-deck-chunk', deckId, String(index)));
