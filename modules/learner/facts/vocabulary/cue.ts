import type { Revision } from '@mangekyo/kernel';
import type { VocabCue } from '../../views/vocab-cue-values.ts';
import { normalizeWord, record, text } from './fields.ts';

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
