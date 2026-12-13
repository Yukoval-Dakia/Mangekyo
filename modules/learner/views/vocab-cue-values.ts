import { factId, stableId, type FactId, type Json, type Revision } from '@mangekyo/kernel';
import { normalizeWord, record, text } from '../facts/vocabulary/fields.ts';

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
