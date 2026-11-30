import { describe, expect, it } from 'vitest';
import type { FactId, Revision } from '@mangekyo/kernel';
import {
  normalizeWord, projectVocabCueReading, uniqueEnglishWords, vocabCue, vocabCueDeclareInput, vocabCueFactId, vocabCueSlotKey,
  type VocabCueEvidence,
} from './vocab-cue.ts';

const material = { id: 'MATERIAL-A', rev: 1 as Revision, title: '河边', text: 'The river carries cold water past the old mill. Heron waits.' };
const cue = (n: number, word: string, state: 'known' | 'stuck' | 'cleared', sentence = 'Heron waits.'): VocabCueEvidence => ({
  ref: { id: `0000000000000000000000000${String(n).padStart(2, '0')}` as FactId, rev: 1 },
  value: { word, state, materialId: 'MATERIAL-A', materialRev: 1, sentence, title: '河边' },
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
    expect(reading.words.find(word => word.word === 'heron')).toMatchObject({ state: 'stuck', sentence: 'Heron waits.', title: '河边' });

    const cleared = projectVocabCueReading({ material, cues: [...cues.slice(0, 6), cue(7, 'heron', 'cleared')], consideredCueIds: [] });
    expect(cleared.kind === 'evidence' && cleared.summary).toEqual({ known: 6, stuck: 0, unknown: 4 });
  });

  it('没有落在材料里的声明时返回证据不足', () => {
    expect(projectVocabCueReading({ material, cues: [], consideredCueIds: [] })).toMatchObject({ kind: 'insufficient' });
    expect(projectVocabCueReading({ material, cues: [cue(1, 'heron', 'cleared')], consideredCueIds: [] })).toMatchObject({ kind: 'insufficient' });
    expect(projectVocabCueReading({ material, cues: [cue(1, 'otter', 'stuck', '别处的句子')], consideredCueIds: [] }).kind).toBe('insufficient');
    expect(projectVocabCueReading({ material: { ...material, text: '这条河很冷。' }, cues: [cue(1, 'heron', 'stuck')], consideredCueIds: [] }))
      .toMatchObject({ kind: 'insufficient', reason: '这份材料没有可用于统计的英文单词。' });
  });

  it('考虑过的记录集合原样带回，供读取方比较', () => {
    const ids = ['b', 'a', 'c'];
    const reading = projectVocabCueReading({ material, cues: known.map((word, index) => cue(index + 1, word, 'known')), consideredCueIds: ids });
    expect(reading.consideredCueIds).toEqual(['a', 'b', 'c']);
  });

  it('同一词形在多处声明时以后者为准', () => {
    const reading = projectVocabCueReading({ material, cues: [cue(1, 'heron', 'known'), cue(2, 'heron', 'stuck', 'Heron waits.')], consideredCueIds: [] });
    expect(reading.kind === 'evidence' && reading.summary.stuck).toBe(1);
  });
});

describe('vocab cue declarations', () => {
  it('词形与原句的校验', () => {
    expect(normalizeWord(' River ')).toBe('river');
    expect(normalizeWord("don't")).toBe("don't");
    expect(() => normalizeWord('河流')).toThrow('英文');
    expect(() => normalizeWord('a-b')).toThrow('英文');
    expect(vocabCueDeclareInput({ word: 'heron', state: 'cleared' })).toEqual({ word: 'heron', state: 'cleared' });
    expect(vocabCueDeclareInput({ word: 'heron', state: 'stuck', materialId: 'M', materialRev: 1, sentence: 'Heron waits.' }).state).toBe('stuck');
    expect(() => vocabCueDeclareInput({ word: 'heron', state: 'stuck', materialId: 'M' })).toThrow('材料版本');
    expect(() => vocabCue({ word: 'heron', state: 'known', materialId: 'M', materialRev: 0, sentence: 's', title: 't' })).toThrow('材料版本');
  });

  it('同一词形的事实身份与材料版本的槽位键稳定', () => {
    expect(vocabCueFactId('heron')).toBe(vocabCueFactId('HERON'));
    expect(vocabCueFactId('heron')).not.toBe(vocabCueFactId('otter'));
    expect(vocabCueSlotKey('M', 2)).toBe(JSON.stringify(['M', 2]));
  });
});
