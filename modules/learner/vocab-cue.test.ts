import { describe, expect, it } from 'vitest';
import type { FactId, Revision } from '@mangekyo/kernel';
import declareCue from './commands/declare-vocab-cue.ts';
import { vocabCue } from './facts/vocabulary/cue.ts';
import { normalizeWord } from './facts/vocabulary/fields.ts';
import {
  vocabCueFactId, vocabCueSlotKey,
  type VocabCueEvidence,
} from './views/vocab-cue-values.ts';
import { projectVocabCueReading, sentenceAt, uniqueEnglishWords, wordAt } from './views/vocab-cue.ts';

const vocabCueDeclareInput = declareCue.schema.parse;
const material = { id: 'MATERIAL-A', rev: 1 as Revision, title: '河边', text: 'The river carries cold water past the old mill. Heron waits.' };
const offsetOf = (word: string) => material.text.toLowerCase().indexOf(word.toLowerCase());
const cue = (n: number, word: string, state: 'known' | 'stuck' | 'cleared', offset = offsetOf(word)): VocabCueEvidence => ({
  ref: { id: `0000000000000000000000000${String(n).padStart(2, '0')}` as FactId, rev: 1 },
  value: { word, state, materialId: 'MATERIAL-A', materialRev: 1, offset },
});
const known = ['the', 'river', 'cold', 'water', 'old', 'mill'];

describe('vocab cue projection', () => {
  it('10 个去重词：6 认识、1 卡读、3 未知；撤回卡读后 6、0、4', () => {
    expect(uniqueEnglishWords(material.text).size).toBe(10);
    const cues = [...known.map((word, index) => cue(index + 1, word, 'known')), cue(7, 'heron', 'stuck')];
    const reading = projectVocabCueReading({ material, cues, consideredCueIds: cues.map(entry => entry.ref.id) });
    expect(reading.kind).toBe('evidence');
    if (reading.kind !== 'evidence') return;
    expect(reading.summary).toEqual({ known: 6, stuck: 1, unknown: 3 });
    expect(reading.words.find(word => word.word === 'heron')).toMatchObject({ state: 'stuck', materialRev: 1, offset: offsetOf('heron') });
    expect(JSON.stringify(reading)).not.toContain('Heron waits.');

    const cleared = projectVocabCueReading({ material, cues: [...cues.slice(0, 6), cue(7, 'heron', 'cleared')], consideredCueIds: [] });
    expect(cleared.kind === 'evidence' && cleared.summary).toEqual({ known: 6, stuck: 0, unknown: 4 });
  });

  it('没有落在材料里的声明时返回证据不足', () => {
    expect(projectVocabCueReading({ material, cues: [], consideredCueIds: [] })).toMatchObject({ kind: 'insufficient' });
    expect(projectVocabCueReading({ material, cues: [cue(1, 'heron', 'cleared')], consideredCueIds: [] })).toMatchObject({ kind: 'insufficient' });
    expect(projectVocabCueReading({ material, cues: [cue(1, 'otter', 'stuck', 0)], consideredCueIds: [] }).kind).toBe('insufficient');
    expect(projectVocabCueReading({ material: { ...material, text: '这条河很冷。' }, cues: [cue(1, 'heron', 'stuck')], consideredCueIds: [] }))
      .toMatchObject({ kind: 'insufficient', reason: '这份材料没有可用于统计的英文单词。' });
  });

  it('考虑过的记录集合原样带回，供读取方比较', () => {
    const ids = ['b', 'a', 'c'];
    const reading = projectVocabCueReading({ material, cues: known.map((word, index) => cue(index + 1, word, 'known')), consideredCueIds: ids });
    expect(reading.consideredCueIds).toEqual(['a', 'b', 'c']);
  });

  it('同一词形在多处声明时以后者为准', () => {
    const reading = projectVocabCueReading({ material, cues: [cue(1, 'heron', 'known'), cue(2, 'heron', 'stuck')], consideredCueIds: [] });
    expect(reading.kind === 'evidence' && reading.summary.stuck).toBe(1);
  });
});

describe('vocab cue declarations', () => {
  it('词形与原句的校验', () => {
    expect(normalizeWord(' River ')).toBe('river');
    expect(normalizeWord("don't")).toBe("don't");
    expect(() => normalizeWord('河流')).toThrow('英文');
    expect(() => normalizeWord('a-b')).toThrow('英文');
    expect(vocabCueDeclareInput({ word: 'heron', state: 'cleared', materialId: 'M' })).toEqual({ word: 'heron', state: 'cleared', materialId: 'M' });
    expect(() => vocabCueDeclareInput({ word: 'heron', state: 'cleared' })).toThrow('材料标识');
    expect(vocabCueDeclareInput({ word: 'heron', state: 'stuck', materialId: 'M', materialRev: 1, offset: 49 })).toEqual({ word: 'heron', state: 'stuck', materialId: 'M', materialRev: 1, offset: 49 });
    expect(() => vocabCueDeclareInput({ word: 'heron', state: 'stuck', materialId: 'M' })).toThrow('材料版本');
    expect(() => vocabCueDeclareInput({ word: 'heron', state: 'stuck', materialId: 'M', materialRev: 1, offset: -1 })).toThrow('位置');
    expect(() => vocabCue({ word: 'heron', state: 'known', materialId: 'M', materialRev: 0, offset: 3 })).toThrow('材料版本');
  });

  it('偏移必须正好落在完整的词上，原句按偏移截取', () => {
    const text = 'The pan is hot. An apple waits.';
    expect(wordAt(text, 'an', 4)).toBe(false);
    expect(wordAt(text, 'pan', 4)).toBe(true);
    expect(wordAt(text, 'An', 16)).toBe(true);
    expect(wordAt(text, 'apple', 19)).toBe(true);
    expect(sentenceAt(text, 'An', 16)).toBe('An apple waits.');
    expect(sentenceAt(text, 'pan', 4)).toBe('The pan is hot.');
    expect(sentenceAt(text, 'n', 17)).toBe('');
  });

  it('同一词形的事实身份与材料版本的槽位键稳定', () => {
    expect(vocabCueFactId('M', 'heron')).toBe(vocabCueFactId('M', 'HERON'));
    expect(vocabCueFactId('M', 'heron')).not.toBe(vocabCueFactId('M', 'otter'));
    expect(vocabCueFactId('M', 'heron')).not.toBe(vocabCueFactId('N', 'heron'));
    expect(vocabCueSlotKey('M', 2)).toBe(JSON.stringify(['M', 2]));
  });
});
