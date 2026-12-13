import type { Revision } from '@mangekyo/kernel';
import { vocabCue } from '../facts/vocabulary/cue.ts';
import type { VocabCueEvidence } from './vocab-cue-values.ts';

const sentenceLimit = 400;

export type VocabCueSummary = { readonly known: number; readonly stuck: number; readonly unknown: number };

export type VocabCueWord = {
  readonly word: string;
  readonly state: 'known' | 'stuck';
  readonly materialId: string;
  readonly materialRev: Revision;
  readonly offset: number;
};

export type VocabCueReading =
  | {
    readonly kind: 'evidence';
    readonly materialId: string;
    readonly materialRev: Revision;
    readonly uniqueWords: number;
    readonly summary: VocabCueSummary;
    readonly words: readonly VocabCueWord[];
    /** 本次统计考虑过的全部词汇记录；读取时用它判断是否有新声明。 */
    readonly consideredCueIds: readonly string[];
  }
  | {
    readonly kind: 'insufficient';
    readonly reason: string;
    /** 材料可读时带上当前版本，供首次标记使用。 */
    readonly materialId?: string;
    readonly materialRev?: Revision;
    readonly consideredCueIds: readonly string[];
  };

/** 读取视图：原句与标题在读取时从仍可读的材料按偏移提取，不进入事实、命令或推导值。 */
export type VocabCueReadingView =
  | (Omit<Extract<VocabCueReading, { kind: 'evidence' }>, 'words'> & {
      readonly words: readonly (VocabCueWord & { readonly sentence: string; readonly title: string })[];
    })
  | Extract<VocabCueReading, { kind: 'insufficient' }>;

/** 英文单词去重：小写、忽略数字与标点；带撇号的缩写与所有格按整词计。 */
export function uniqueEnglishWords(source: string): Set<string> {
  const words = new Set<string>();
  for (const token of source.toLowerCase().match(/[a-z]+(?:['’][a-z]+)?/gu) ?? []) {
    words.add(token);
  }
  return words;
}

const sentenceBoundary = /[.!?。！？\n]/;

/** 偏移处必须正好是一个完整的词，而不是别的词的一部分。 */
export function wordAt(text: string, word: string, at: number): boolean {
  const before = at > 0 ? text[at - 1] ?? '' : '';
  const after = text[at + word.length] ?? '';
  return at >= 0 && at < text.length && text.slice(at, at + word.length).toLowerCase() === word.toLowerCase() && !/[a-z]/i.test(before) && !/[a-z]/i.test(after);
}

/** 从正文按字符偏移取所在的一句话；偏移处的词对不上时返回空串，不猜。 */
export function sentenceAt(text: string, word: string, at: number): string {
  return sentenceWithWordAt(text, word, at)?.sentence.slice(0, sentenceLimit) ?? '';
}

export function sentenceWithWordAt(text: string, word: string, at: number) {
  if (!wordAt(text, word, at)) return;
  let start = at;
  while (start > 0 && !sentenceBoundary.test(text[start - 1] ?? '')) start--;
  let end = at + word.length;
  while (end < text.length && !sentenceBoundary.test(text[end] ?? '')) end++;
  if (end < text.length && /[.!?。！？]/.test(text[end] ?? '')) end++;
  const raw = text.slice(start, end);
  return { sentence: raw.trim(), wordIndex: at - start - (raw.length - raw.trimStart().length) };
}

export function isVocabCueReading(value: unknown): value is VocabCueReading {
  if (!value || typeof value !== 'object' || !('kind' in value)) return false;
  const reading = value as Record<string, unknown>;
  if (reading.kind === 'insufficient') return typeof reading.reason === 'string' && Array.isArray(reading.consideredCueIds) &&
    (reading.materialId === undefined || typeof reading.materialId === 'string');
  return reading.kind === 'evidence' && typeof reading.materialId === 'string' && typeof reading.materialRev === 'number' &&
    typeof reading.uniqueWords === 'number' && !!reading.summary && typeof reading.summary === 'object' && Array.isArray(reading.words) &&
    Array.isArray(reading.consideredCueIds);
}

/**
 * 把本人的词形声明投到一份材料的去重词集上。
 * `cleared` 视为没有声明；没有任何声明落在这份材料里时返回证据不足。
 */
export function projectVocabCueReading(input: {
  readonly material: { readonly id: string; readonly rev: Revision; readonly title: string; readonly text: string };
  readonly cues: readonly VocabCueEvidence[];
  readonly consideredCueIds: readonly string[];
}): VocabCueReading {
  const consideredCueIds = [...input.consideredCueIds].sort();
  const words = uniqueEnglishWords(input.material.text);
  const material = { materialId: input.material.id, materialRev: input.material.rev };
  if (!words.size) return { kind: 'insufficient', reason: '这份材料没有可用于统计的英文单词。', ...material, consideredCueIds };
  const declared = new Map<string, VocabCueWord>();
  for (const cue of input.cues) {
    const value = vocabCue(cue.value);
    if (value.state === 'cleared' || !words.has(value.word)) continue;
    const entry = { word: value.word, state: value.state, materialId: value.materialId, materialRev: value.materialRev, offset: value.offset };
    // 本材料的声明优先；其他材料对同一词的声明只作补充，不覆盖本材料里的状态与原句位置。
    if (value.materialId === input.material.id || !declared.has(value.word)) declared.set(value.word, entry);
  }
  if (!declared.size) return { kind: 'insufficient', reason: '这份材料里还没有你的词汇记录。', ...material, consideredCueIds };
  const summary = { known: 0, stuck: 0, unknown: 0 };
  for (const word of declared.values()) summary[word.state] += 1;
  summary.unknown = words.size - summary.known - summary.stuck;
  const list = [...declared.values()].sort((left, right) => left.word.localeCompare(right.word));
  return {
    kind: 'evidence', ...material,
    uniqueWords: words.size, summary, words: list, consideredCueIds,
  };
}
