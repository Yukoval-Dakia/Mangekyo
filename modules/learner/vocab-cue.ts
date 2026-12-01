import { factId, stableId, type FactId, type Json, type Revision } from '@mangekyo/kernel';

/**
 * 词形状态是学习者本人的声明：认识 / 卡读；撤回标记写成 `cleared` 修订，
 * 同一个词形保留一条修订链，撤回后仍可再次标记。
 * 事实、命令载荷与推导值只保存词形、状态、来源材料版本与字符偏移，不拷贝原句或标题；
 * 原句在读取时从仍可读且获准学习的材料正文里按偏移提取，材料撤权或删除后无处可取。
 */
export const vocabCueType = 'learner.vocabCue';
export const declareVocabCueCommand = 'learner.declareVocabCue';
export const vocabCueSlotType = 'learner.vocab_cue';
export const vocabCueDeriver = 'learner/vocab-cue';
/** 只有获准学习的材料与词汇声明才进入选读统计。 */
export const vocabCuePurpose = 'teaching';
export const textMaterialType = 'activity.textMaterial';

const wordPattern = /^[a-z]+(?:['’][a-z]+)?$/u;
const sentenceLimit = 400;
const titleLimit = 240;

export type VocabState = 'known' | 'stuck' | 'cleared';

export type VocabCue = {
  readonly word: string;
  readonly state: VocabState;
  /** 标记时所在的材料与版本，以及该词在那一版正文里的字符偏移。 */
  readonly materialId: string;
  readonly materialRev: Revision;
  readonly offset: number;
};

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

// 事实身份含来源材料：永久删除材料 A 的擦除墓碑不会锁死学习者在材料 B 再标同一个词。
export const vocabCueFactId = (materialId: string, word: string): FactId => factId(stableId('vocab-cue', materialId, normalizeWord(word)));
export const vocabCueSlotKey = (materialId: string, materialRev: number): string => JSON.stringify([materialId, materialRev]);

function text(input: unknown, label: string, limit: number): string {
  if (typeof input !== 'string' || !input.trim() || input.length > limit || !input.isWellFormed() || input.includes('\0'))
    throw new Error(`${label}无效。`);
  return input.trim();
}

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('词汇记录格式无效。');
  return input as Record<string, unknown>;
}

export function normalizeWord(input: unknown): string {
  const word = text(input, '词形', 40).toLowerCase();
  if (!wordPattern.test(word)) throw new Error('首版只支持英文单词。');
  return word;
}

function offset(input: unknown): number {
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 0 || input > 4000) throw new Error('词的位置无效。');
  return input;
}

export function vocabCue(input: unknown): VocabCue {
  const value = record(input);
  const state = value.state;
  if (state !== 'known' && state !== 'stuck' && state !== 'cleared') throw new Error('词汇状态无效。');
  const materialRev = value.materialRev;
  if (typeof materialRev !== 'number' || !Number.isSafeInteger(materialRev) || materialRev < 1) throw new Error('材料版本无效。');
  return {
    word: normalizeWord(value.word),
    state,
    materialId: text(value.materialId, '材料标识', 40),
    materialRev: materialRev as Revision,
    offset: offset(value.offset),
  };
}

export type VocabCueDeclareInput =
  | { readonly word: string; readonly state: 'cleared'; readonly materialId: string }
  | { readonly word: string; readonly state: 'known' | 'stuck'; readonly materialId: string; readonly materialRev: Revision; readonly offset: number };

/** 撤回标记指向来源材料里的词；认识 / 卡读还必须指向当前阅读的材料版本与词的位置。 */
export function vocabCueDeclareInput(input: unknown): VocabCueDeclareInput {
  const value = record(input);
  const state = value.state;
  if (state !== 'known' && state !== 'stuck' && state !== 'cleared') throw new Error('请选择认识、卡住或撤回标记。');
  const word = normalizeWord(value.word);
  if (state === 'cleared') return { word, state, materialId: text(value.materialId, '材料标识', 40) };
  const materialRev = value.materialRev;
  if (typeof materialRev !== 'number' || !Number.isSafeInteger(materialRev) || materialRev < 1) throw new Error('材料版本无效。');
  return {
    word, state,
    materialId: text(value.materialId, '材料标识', 40),
    materialRev: materialRev as Revision,
    offset: offset(value.offset),
  };
}

/** 材料正文：首版只读取纯文本材料自带的标题与正文。 */
export function materialText(value: unknown): { readonly title: string; readonly text: string } {
  const material = record(value);
  return { title: text(material.title, '材料标题', titleLimit), text: text(material.text, '材料正文', 4000) };
}

/** 英文单词去重：小写、忽略数字与标点；带撇号的缩写与所有格按整词计。 */
export function uniqueEnglishWords(source: string): Set<string> {
  const words = new Set<string>();
  for (const token of source.toLowerCase().match(/[a-z]+(?:['’][a-z]+)?/gu) ?? []) {
    words.add(token);
  }
  return words;
}

export type VocabCueEvidence = { readonly ref: { readonly id: string; readonly rev: number }; readonly value: Json };

export type VocabCueSlotKey = { readonly materialId: string; readonly materialRev: Revision; readonly cueIds: readonly string[] };
export type VocabCueGatherData = {
  readonly material: { readonly id: string; readonly rev: Revision; readonly title: string; readonly text: string };
  readonly cues: readonly VocabCueEvidence[];
  readonly consideredCueIds: readonly string[];
};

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
