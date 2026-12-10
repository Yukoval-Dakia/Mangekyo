import { describe, expect, it } from 'vitest';
import { factId, type FactId, type ReadContext, type ReadTransaction } from '@mangekyo/kernel';
import { vocabDeckChunkId, vocabDeckType } from '@mangekyo/module-content/views/vocab-deck';
import {
  countStabilizedDripEncounters,
  deriveLapseStreaks,
  mergeMistakeMicrocardRows,
  projectMemorizeEvidenceForCognition,
  readVocabPracticeWords,
} from './views/memorize-read.ts';
import {
  classifyMemorizeCardKind, classifyMemorizeDeck, isQaMemorizeCard, isVocabScheduleDue, vocabEncounter, type VocabEncounter,
} from './views/vocab-encounter.ts';

const enc = (key: string, outcome: 'correct' | 'incorrect' | 'revealed', extra: Partial<VocabEncounter['signal']> = {}, createdAt = '2026-01-01T10:00:00.000Z'): VocabEncounter => ({
  key, lang: 'en', day: createdAt.slice(0, 10), createdAt,
  signal: { outcome, hintUsed: false, latencyMs: 1200, taskMode: 'recognize', sourceOrigin: 'personal', ...extra },
});

describe('projectMemorizeEvidenceForCognition & mistake microcard merge', () => {
  it('规范投影 memory_discrimination 证据，受助与揭晓严格标 hinted/solution_seen 零污染', () => {
    const projected = projectMemorizeEvidenceForCognition([
      { ref: { id: 'e2', rev: 1 }, value: enc('mitigate', 'correct', { hintUsed: true, taskMode: 'cloze' }, '2026-01-02T09:00:00.000Z'), conceptId: 'kc-1' },
      { ref: { id: 'e1', rev: 1 }, value: enc('mitigate', 'correct', { taskMode: 'transfer' }, '2026-01-01T09:00:00.000Z'), conceptId: 'kc-1' },
      { ref: { id: 'e3', rev: 1 }, value: enc('mitigate', 'revealed', { hintUsed: true }, '2026-01-03T09:00:00.000Z'), conceptId: 'kc-1' },
      { ref: { id: 'e1', rev: 1 }, value: enc('mitigate', 'correct', { taskMode: 'transfer' }, '2026-01-01T09:00:00.000Z'), conceptId: 'kc-1' },
    ]);
    expect(projected.nodes).toEqual([{ kc_id: 'kc-1', kli_profile: 'memory_discrimination' }]);
    expect(projected.events.map(e => [e.ref, e.help_level, e.outcome, e.item_novelty, e.context])).toEqual([
      ['e1', 'independent', 'correct', 'transfer', 'memory_discrimination'],
      ['e2', 'hinted', 'correct', 'isomorphic', 'memory_discrimination'],
      ['e3', 'solution_seen', 'incorrect', 'same', 'memory_discrimination'],
    ]);
  });

  it('推导末尾连续遗忘计数，并合并未撤回错题微卡（过滤 revokedIds）', () => {
    const streaks = deriveLapseStreaks([
      enc('a', 'correct', {}, '2026-01-01T08:00:00.000Z'),
      enc('a', 'incorrect', {}, '2026-01-02T08:00:00.000Z'),
      enc('a', 'revealed', {}, '2026-01-03T08:00:00.000Z'),
      enc('b', 'incorrect', {}, '2026-01-01T08:00:00.000Z'),
      enc('b', 'correct', {}, '2026-01-02T08:00:00.000Z'),
    ]);
    expect([streaks.get('a'), streaks.get('b')]).toEqual([2, undefined]);
    const merged = mergeMistakeMicrocardRows([], {
      drips: [
        { dripId: 'drip:att1:kc-m', attemptId: 'att1', questionId: 'q1', conceptId: 'kc-m', conceptTitle: '动量守恒', errorStage: 'modeling' },
        { dripId: 'drip:att2:kc-x', attemptId: 'att2', questionId: 'q2', conceptId: 'kc-x', conceptTitle: '已撤回概念', errorStage: 'reading' },
      ],
      crystals: [{ id: 'cry1', conceptId: 'kc-m', patternKey: 'momentum', rule: '先判合外力是否为零，再列 $p_1=p_2$。', sourceIds: ['att1', 'att3', 'att4'] }],
      revokedIds: new Set(['drip:att2:kc-x']),
      attemptPaperIds: new Map([['att1', 'PAPER1']]),
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      head: '动量守恒', kind: 'formula', conceptId: 'kc-m', dripId: 'drip:att1:kc-m',
      backtrace: ['att1', 'att3', 'att4'],
      sourceContext: { label: '来自近期错题 · 建模错位', href: '/papers/PAPER1' },
    });
  });

  it('vocabEncounter 保留 conceptId 与 dripId，且 countStabilizedDripEncounters 严守独立通过才稳固', () => {
    const parsed = vocabEncounter({
      key: 'domain', lang: 'en', conceptId: 'kc-domain', dripId: 'drip:att1:kc-domain',
      day: '2026-12-08', createdAt: '2026-12-08T08:00:00.000Z',
      signal: { outcome: 'correct', hintUsed: false, latencyMs: 850, taskMode: 'recognize', sourceOrigin: 'personal' },
    });
    expect(parsed).toMatchObject({ key: 'domain', conceptId: 'kc-domain', dripId: 'drip:att1:kc-domain' });
    const hinted = { ...parsed, dripId: 'drip:att2:kc-hint', signal: { ...parsed.signal, hintUsed: true } };
    const lapsed = { ...parsed, createdAt: '2026-12-08T09:00:00.000Z', signal: { ...parsed.signal, outcome: 'incorrect' as const } };
    expect(countStabilizedDripEncounters([parsed, hinted]).get('drip:att1:kc-domain')).toBe(1);
    expect(countStabilizedDripEncounters([parsed, hinted]).get('drip:att2:kc-hint')).toBeUndefined();
    expect(countStabilizedDripEncounters([parsed, lapsed]).get('drip:att1:kc-domain')).toBeUndefined();
  });

  it('5000 词读取 readVocabPracticeWords 为 O(N) 查重且耗时 < 150ms', async () => {
    const deckId = factId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
    const total = 5000;
    const chunks = new Map<FactId, { deckId: string; index: number; entries: { head: string; lang: 'en'; gloss: string; mediaKeys: string[]; tags: string[] }[] }>();
    for (let c = 0; c * 200 < total; c += 1) {
      const entries = Array.from({ length: 200 }, (_, j) => ({
        head: `word${c * 200 + j}`, lang: 'en' as const, gloss: `meaning ${c * 200 + j}`, mediaKeys: [], tags: [],
      }));
      chunks.set(vocabDeckChunkId(String(deckId), c), { deckId: String(deckId), index: c, entries });
    }
    const tx = {
      learner: 'L1',
      query: async (sql: string, params: readonly unknown[] = []) => {
        const types = params.find(Array.isArray) as string[] | undefined;
        if (sql.includes('FROM facts') && types?.includes(vocabDeckType)) return { rows: [{ id: String(deckId) }] };
        return { rows: [] };
      },
    } as unknown as ReadTransaction;
    const read = {
      fact: async (id: FactId) => {
        if (id === deckId) {
          return {
            ref: { learner: 'L1', id: deckId, rev: 1 }, type: vocabDeckType, purpose: ['storage'], accessEpoch: '1',
            value: { title: '5K Deck', lang: 'en', entryCount: total, mediaCount: 0, enabled: true, importedAt: '2026-12-08T00:00:00Z', mediaManifest: [] },
          };
        }
        const chunk = chunks.get(id);
        if (chunk) return { ref: { learner: 'L1', id, rev: 1 }, type: 'content.vocabDeckChunk', purpose: ['storage'], accessEpoch: '1', value: chunk };
        throw new Error('not found');
      },
    } as unknown as ReadContext;
    const start = performance.now();
    const words = await readVocabPracticeWords(tx, read, '2026-12-08');
    const elapsedMs = performance.now() - start;
    expect(words).toHaveLength(total);
    expect(elapsedMs).toBeLessThan(150);
  });

  it('MAN-104: 自动识别理科含公式问答卡 vs 英文词汇卡，且 recall 信号与到期判断正常', () => {
    const physicsEntries = [
      { head: '法拉第电磁感应定律的表达式是什么？', gloss: '$E = -n\\frac{d\\Phi}{dt}$', lang: 'zh' as const },
      { head: '楞次定律的内容是什么？', gloss: '感应电流的磁场总要阻碍引起感应电流的磁通量变化', lang: 'zh' as const },
      { head: '右手定则', gloss: '伸开右手使拇指与四指垂直，磁感线穿掌心，拇指指运动方向', lang: 'zh' as const },
    ];
    expect(classifyMemorizeDeck(physicsEntries)).toBe('qa');
    expect(classifyMemorizeCardKind(physicsEntries[0]!, 'qa')).toBe('formula');
    expect(classifyMemorizeCardKind(physicsEntries[2]!, 'qa')).toBe('fact');
    expect(isQaMemorizeCard({ head: 'mitigate', gloss: 'v. 减轻', lang: 'en', phonetic: '/ˈmɪtɪɡeɪt/' })).toBe(false);
    expect(classifyMemorizeDeck([
      { head: 'mitigate', gloss: 'v. 减轻', lang: 'en' },
      { head: 'alleviate', gloss: 'v. 缓和', lang: 'en' },
      { head: 'take advantage of', gloss: '利用', lang: 'en' },
    ])).toBe('vocab');

    const recallEnc = vocabEncounter({
      key: '法拉第电磁感应定律的表达式是什么', lang: 'zh', day: '2026-12-09', createdAt: '2026-12-09T08:00:00.000Z',
      signal: { outcome: 'correct', hintUsed: false, latencyMs: 1200, taskMode: 'recall', sourceOrigin: 'imported' },
    });
    expect(recallEnc.signal.taskMode).toBe('recall');
    expect(isVocabScheduleDue({ dueDay: '2026-12-10' }, '2026-12-09')).toBe(false);
    expect(isVocabScheduleDue({ dueDay: '2026-12-09' }, '2026-12-09')).toBe(true);

    const mixedHistoryEn = [
      ...Array.from({ length: 10 }, (_, i) => ({ head: `洋务运动第${i + 1}项核心主张是什么？`, gloss: '师夷长技以自强', lang: 'zh' as const })),
      ...Array.from({ length: 15 }, (_, i) => ({ head: `ambiguous${i}`, gloss: 'adj. 模棱两可的', lang: 'en' as const })),
    ];
    expect(classifyMemorizeDeck(mixedHistoryEn)).toBe('mixed');
    expect(classifyMemorizeCardKind(mixedHistoryEn[0]!, 'mixed')).toBe('fact');
    expect(classifyMemorizeCardKind(mixedHistoryEn[12]!, 'mixed')).toBe('vocab');
  });
});
