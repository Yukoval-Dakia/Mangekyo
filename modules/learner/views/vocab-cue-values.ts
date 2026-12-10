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

export type VocabCueEvidence = { readonly ref: { readonly id: string; readonly rev: number }; readonly value: Json };

export type VocabCueSlotKey = { readonly materialId: string; readonly materialRev: Revision; readonly cueIds: readonly string[] };
export type VocabCueGatherData = {
  readonly material: { readonly id: string; readonly rev: Revision; readonly title: string; readonly text: string };
  readonly cues: readonly VocabCueEvidence[];
  readonly consideredCueIds: readonly string[];
};
