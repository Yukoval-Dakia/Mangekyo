import { expect, it } from 'vitest';
import { guardedPath } from '../deletion-watermark';
import { vocabRehearsalId } from '../../../../modules/learner/vocab-rehearsal.ts';
import { studyKey, studyMark, studySentence } from '../../../../modules/learner/study-mark.ts';
import { catalogHead, memorizeCatalogs } from '../../../../modules/content/views/memorize-catalog.ts';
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

it('Wave E: encounter/import-commit 纳入删除水位守卫；会话队列 incorrect 队尾复检一次、零自评', async () => {
  expect(guardedPath('/memorize/encounter')).toBe(true);
  expect(guardedPath('/memorize/import/commit')).toBe(true);
  const { advanceQueue, clozeMatches, effectiveMode, markHint } = await import('./session-model');
  const card = (key: string, mode: 'recognize' | 'cloze' | 'shadow' | 'transfer' = 'recognize') => ({
    key, head: key, lang: 'en' as const, gloss: 'g', origin: 'imported' as const, mode,
    distractors: ['x1', 'x2', 'x3'], example: `We ${key} every day.`, deckId: 'D',
  });
  const queue = [card('apple'), card('berry')];
  const first = advanceQueue(queue, new Map(), 0, 'incorrect');
  expect(first.cards.map(item => item.key)).toEqual(['berry', 'apple']);
  expect(first.next).toBe(0);
  const second = advanceQueue(first.cards, first.progress, 1, 'incorrect');
  expect(second.cards.map(item => item.key)).toEqual(['berry', 'apple']);
  expect(second.next).toBeNull();
  const correct = advanceQueue(queue, new Map(), 0, 'correct');
  expect(correct.cards).toHaveLength(2);
  expect(correct.next).toBe(1);
  expect(markHint(new Map(), card('apple')).get('apple')?.hintUsed).toBe(true);
  expect(clozeMatches(card('apple', 'cloze'), ' Apple ')).toBe(true);
  expect(effectiveMode(card('fig', 'shadow'))).toBe('cloze');
  expect(effectiveMode({ ...card('fig', 'shadow'), audioKey: 'a.mp3' })).toBe('shadow');
  expect(effectiveMode(card('fig', 'transfer'))).toBe('cloze');
  const stage = (await import('./SessionStage.tsx?raw')).default as string;
  for (const banned of ['Again', 'Hard', 'Good', 'Easy', '认识', '模糊', '不认识']) expect(stage).not.toContain(banned);
  expect(stage).not.toMatch(/<details|<summary/);
  expect(stage).toContain('FormulaText');
  expect(stage).toContain('用反例讲清它 · 问同伴');
});

it('背诵主干融合 C: 卡片类型默认回退、安全出处链接、LaTeX 判定与顽固卡/答错唤同伴反例', async () => {
  const { buildCompanionCounterexampleCitation, cardKindMeta, safeSourceContextHref, shouldOfferCompanionCounterexample } = await import('./session-model');
  const { hasFormulaMarkup } = await import('./FormulaText');
  expect(cardKindMeta(undefined)).toEqual({ text: '词汇', tone: 'neutral' });
  expect(cardKindMeta('formula')).toEqual({ text: '公式', tone: 'accent' });
  expect(cardKindMeta('concept_pair').text).toBe('易混对');
  expect(cardKindMeta('fact').text).toBe('要点');
  expect(safeSourceContextHref({ label: '牛顿第二定律', href: '/papers/01ARZ3NDEKTSV4RRFFQ69G5FAV' })).toBe('/papers/01ARZ3NDEKTSV4RRFFQ69G5FAV');
  expect(safeSourceContextHref({ label: '坏链接', href: 'https://evil.example' })).toBeNull();
  expect(hasFormulaMarkup('$F = ma$')).toBe(true);
  expect(hasFormulaMarkup('mitigate')).toBe(false);
  expect(shouldOfferCompanionCounterexample({})).toBe(false);
  expect(shouldOfferCompanionCounterexample({ lapseStreak: 2 })).toBe(true);
  expect(shouldOfferCompanionCounterexample({}, { wrong: true })).toBe(true);
  expect(shouldOfferCompanionCounterexample({}, { revealed: true })).toBe(true);
  const citation = buildCompanionCounterexampleCitation({ head: '$F = ma$', gloss: '合外力等于质量乘加速度', kind: 'formula', sourceContext: { label: '物理模拟卷 · 第3题' }, lapseStreak: 3 });
  expect(citation).toMatchObject({ title: '公式 · $F = ma$', focusLabel: '物理模拟卷 · 第3题' });
  expect(citation.text).toContain('最小反例');
});

it('MAN-7 离线刷卡快照刷新 0 丢失 + stoppingLine 温和早停', async () => {
  const { deserializeSessionSnapshot, resolveMemorizeStoppingLine, serializeSessionSnapshot } = await import('./session-model');
  const cards = [{ key: 'mitigate', head: 'mitigate', lang: 'en' as const, gloss: '减轻', origin: 'personal' as const, mode: 'recognize' as const }];
  const snap = serializeSessionSnapshot({
    cards, progress: new Map([['mitigate', { outcome: 'correct', hintUsed: false, requeued: false }]]),
    index: 0, done: false, day: '2026-12-05', source: { kind: 'today', label: '今日一组' },
    recentAttempts: [{ correct: false, latencyMs: 600 }, { correct: false, latencyMs: 700 }, { correct: false, latencyMs: 500 }],
  });
  const restored = deserializeSessionSnapshot(JSON.parse(JSON.stringify(snap)));
  expect(restored?.cards[0]?.key).toBe('mitigate');
  expect(restored?.progress.get('mitigate')?.outcome).toBe('correct');
  expect(resolveMemorizeStoppingLine(undefined, restored?.recentAttempts)).toMatchObject({ stopRecommended: true, fatigueEarlyStop: true, reason: 'fatigue_early_stop' });
});

it('MAN-49: 64MB 词书上传上限校验与错因微卡 conceptId/dripId 透传', async () => {
  const { VOCAB_IMPORT_MAX_BYTES, previewVocabImport } = await import('./api');
  expect(VOCAB_IMPORT_MAX_BYTES).toBe(64 * 1024 * 1024);
  const oversized = { name: 'huge.apkg', size: VOCAB_IMPORT_MAX_BYTES + 1 } as File;
  await expect(previewVocabImport(oversized)).rejects.toThrow('64MB');
  const dialogSrc = (await import('./AnkiImportDialog.tsx?raw')).default as string;
  expect(dialogSrc).toContain('VOCAB_IMPORT_MAX_BYTES');
  expect(dialogSrc).toContain('64MB');
  const hookSrc = (await import('./useMemorizeSession.ts?raw')).default as string;
  expect(hookSrc).toContain('current.conceptId');
  expect(hookSrc).toContain('current.dripId');
});
