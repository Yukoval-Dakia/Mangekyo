import { expect, it } from 'vitest';
import { guardedPath } from '../deletion-watermark';
import { vocabRehearsalId } from '../../../../modules/learner/vocab-rehearsal.ts';
import { studyKey, studyMark, studySentence } from '../../../../modules/learner/study-mark.ts';
import { catalogHead, memorizeCatalogs } from '../../../../modules/content/memorize-catalog.ts';
import { answerLabel, sourceLabel } from './answer-label';

it('P0-1/P1-2/D2: 水印守卫覆盖 memorize 写入口，回执键含修订号，归并与高亮按每处偏移', () => {
  for (const path of ['/today/submit', '/memorize/marks', '/memorize/marks/withdraw', '/memorize/complete']) expect(guardedPath(path)).toBe(true);
  expect(guardedPath('/memorize/overview')).toBe(false);
  expect(vocabRehearsalId('CUE', 1, '2026-12-01')).not.toBe(vocabRehearsalId('CUE', 2, '2026-12-01'));
  expect(studyKey('en', '  Mitigate ')).toBe('mitigate');
  expect(studyKey('zh', ' 舞幽壑之潜蛟，')).toBe('舞幽壑之潜蛟');
  const english = studySentence('A heron waits by the river.', 2, 7);
  expect(english.sentence.slice(english.wordIndex, english.wordIndex + 5)).toBe('heron');
  const chinese = studySentence('清风徐来，水波不兴。舞幽壑之潜蛟。', 10, 16);
  expect(chinese.sentence.slice(chinese.wordIndex, chinese.wordIndex + 6)).toBe('舞幽壑之潜蛟');
  expect(studyMark({ kind: 'material', materialId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', materialRev: 1, language: 'zh', region: 'passage', head: '潜蛟', start: 14, end: 16 }).key).toBe('潜蛟');
});

it('D1/D7/S3: 内置词书与语文包从空历史可读，无释义不伪造，作答胶囊如实', () => {
  const english = memorizeCatalogs.find(catalog => catalog.language === 'en')!, classics = memorizeCatalogs.find(catalog => catalog.language === 'zh')!;
  expect(english.entries).toHaveLength(100);
  expect(english.entries.every(entry => entry.language === 'en' && entry.definition && entry.example.toLowerCase().includes(entry.word.toLowerCase()))).toBe(true);
  expect(classics.entries.length).toBeGreaterThanOrEqual(20);
  expect(classics.entries.every(entry => entry.language === 'zh' && entry.miss.length > 0)).toBe(true);
  expect(catalogHead(english, 'mitigate')).toBeUndefined();
  expect(catalogHead(english, 'the')).toMatchObject({ word: 'the' });
  expect(answerLabel({ state: 'unsubmitted', text: null })?.text).toBe('当时未交卷');
  expect(answerLabel({ state: 'incorrect', text: 'B' })?.tone).toBe('warn');
  expect(sourceLabel({ id: 'X', rev: 1, sentence: 's', wordIndex: 0, title: '模拟卷二', text: 's', mark: { kind: 'question', language: 'en', key: 'k', head: 'h', region: 'stem', start: 0, end: 1, questionId: 'q24' }, questionTitle: '第 24 题' })).toBe('模拟卷二 · 第 24 题');
});
