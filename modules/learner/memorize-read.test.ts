import { describe, expect, it } from 'vitest';
import { factId, type FactId, type ReadContext, type ReadTransaction } from '@mangekyo/kernel';
import { vocabDeckChunkId, vocabDeckType } from '@mangekyo/module-content/views/vocab-deck';
import {
  countStabilizedDripEncounters,
  deriveLapseStreaks,
  mergeMistakeMicrocardRows,
  projectMemorizeEvidenceForCognition,
  projectVocabSchedule,
  readMemorizeSessionRows,
  readVocabPracticeWords,
  readVocabScheduleEvidence,
} from './views/memorize-read.ts';
import { vocabEncounter } from './facts/vocabulary/encounter.ts';
import { studyMark } from './facts/vocabulary/study-mark.ts';
import { ERROR_STAGE_META, ERROR_STAGE_ORDER } from './views/mastery.ts';
import { studyMarkType } from './views/study-mark-values.ts';
import {
  classifyMemorizeCardKind, classifyMemorizeDeck, isQaMemorizeCard, isVocabScheduleDue, vocabEncounterType,
  type VocabEncounter,
} from './views/vocab-encounter.ts';

const enc = (key: string, outcome: 'correct' | 'incorrect' | 'revealed', extra: Partial<VocabEncounter['signal']> = {}, createdAt = '2026-01-01T10:00:00.000Z'): VocabEncounter => ({
  key, lang: 'en', day: createdAt.slice(0, 10), createdAt,
  signal: { outcome, hintUsed: false, latencyMs: 1200, taskMode: 'recognize', sourceOrigin: 'personal', ...extra },
});

describe('projectMemorizeEvidenceForCognition & mistake microcard merge', () => {
  it('按教学用途一次读取排程，时间相同时按见证 ID 排序，跳过残缺记录', async () => {
    const calls: unknown[][] = [];
    const rows = [
      { id: 'a', data: enc('word', 'correct') },
      { id: 'b', data: enc('word', 'revealed') },
      { id: 'c', data: { key: 'missing' } },
    ];
    const tx = {
      learner: 'L1',
      query: async (_sql: string, params: unknown[]) => {
        calls.push(params);
        return { rows: rows.map(row => ({ ...row, value: row.data })) };
      },
    } as unknown as ReadTransaction;
    const evidence = await readVocabScheduleEvidence(tx, '2025-12-01T10:00:00.000Z');
    expect(evidence?.slice.as_of_at).toBe('2026-01-01T10:00:00.000Z');
    expect(evidence?.slice.events.map(e => e.ref)).toEqual(['a', 'b']);
    const { schedules } = projectVocabSchedule(evidence, null);
    expect([...schedules]).toEqual([['word', expect.objectContaining({ level: 0, encounters: 2, lapseStreak: 1 })]]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContainEqual(['teaching', 'all']);
  });

  it.each([
    { name: '同优先级新词', history: [] },
    { name: 'ant 到期且连续遗忘两次', history: [enc('ant', 'incorrect'), enc('ant', 'revealed')] },
    { name: 'ant 未到期也保留排程供上下文匹配', history: [enc('ant', 'correct', {}, '2026-12-08T10:00:00.000Z')] },
  ])('九词按最近修改优先，计划与实际背诵候选一致 · $name', async ({ history }) => {
    const paperId = factId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
    const words = ['ant', 'bee', 'cat', 'dog', 'elk', 'fox', 'goat', 'hen', 'ibis', 'withdrawn', 'missing', 'changed', 'denied'];
    const marks = words.map((head, index) => ({
      id: factId(`01ARZ3NDEKTSV4RRFFQ69G5FA${index.toString(16).toUpperCase()}`),
      purpose: ['storage', 'teaching'],
      data: studyMark({
        kind: 'question', paperId, paperRev: 1, questionId: head, region: 'stem',
        ...(head === 'denied' && { attemptId: '01ARZ3NDEKTSV4RRFFQ69G5FAA' }),
        language: 'en', head, start: 0, end: head.length, withdrawn: head === 'withdrawn',
      }),
    }));
    const tx = {
      learner: 'L1',
      query: async (sql: string, params: unknown[]) => {
        const types = params.find(Array.isArray);
        if (types?.includes(vocabEncounterType)) return { rows: history.map((data, i) => ({ id: String(i), data })) };
        if (!types?.includes(studyMarkType)) return { rows: [] };
        return { rows: sql.includes('f.changed_tick DESC') ? marks.toReversed() : marks };
      },
    } as unknown as ReadTransaction;
    const read = {
      fact: async (id: FactId) => {
        if (id === paperId) return { value: { materialId: null } };
        return { ref: { id, rev: 1 }, type: studyMarkType, value: marks.find(m => m.id === id)?.data };
      },
    } as unknown as ReadContext;
    const questionSource = async (_id: string, _rev: number, text: string) =>
      text === 'missing' ? undefined : { title: '试卷', text: text === 'changed' ? 'edited' : text };
    const readers = { material: read, question: { fact: read.fact, questionSource } };
    const { schedules } = projectVocabSchedule(await readVocabScheduleEvidence(tx), null);
    const plan = await readVocabPracticeWords(tx, readers, read, async () => undefined, '2026-12-08', schedules);
    const session = await readMemorizeSessionRows(tx, readers, read, async () => undefined);
    const keys = session?.rows.map(row => row.key);
    expect(keys).toEqual(['ibis', 'hen', 'goat', 'fox', 'elk', 'dog', 'cat', 'bee', 'ant']);
    expect(plan.map(word => word.key)).toEqual(keys);
    expect(plan.at(-1)?.schedule).toEqual(schedules.get('ant'));
    expect(plan.at(-1)?.schedule?.encounters ?? 0).toBe(history.length);
    expect(plan.at(-1)?.dueLevel).toBe(history.length === 2 ? 0 : undefined);
  });

  it('指定词书可单独复习已停用的书，且不打开其他词书或分块', async () => {
    const selected = factId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
    const other = factId('01ARZ3NDEKTSV4RRFFQ69G5FAW');
    const opened: FactId[] = [];
    const tx = {
      learner: 'L1',
      query: async (_sql: string, params: unknown[]) => ({
        rows: params.find(Array.isArray)?.includes(vocabDeckType) ? [{ id: other }, { id: selected }] : [],
      }),
    } as unknown as ReadTransaction;
    const read = {
      fact: async (id: FactId) => {
        opened.push(id);
        if (id === selected || id === other) return {
          ref: { id, rev: 1 }, type: vocabDeckType,
          value: {
            title: id, lang: 'en', entryCount: 1, mediaCount: 0, enabled: id === other,
            importedAt: '2026-01-01T00:00:00Z', mediaManifest: [],
          },
        };
        return { value: { entries: [{ head: 'word', lang: 'en', gloss: '词', mediaKeys: [] }] } };
      },
    } as unknown as ReadContext;
    const session = await readMemorizeSessionRows(tx, { material: read, question: read }, read, async () => undefined, selected);
    expect(session?.rows.map(row => row.deckId)).toEqual([selected]);
    expect(opened).toEqual([selected, vocabDeckChunkId(selected, 0)]);
  });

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
      sourceContext: { label: '来自近期错题 · 概念与建模', href: '/papers/PAPER1' },
    });
  });

  it('MAN-243 近期错题微卡复用权威短名，未知阶段仅保留错题来源', () => {
    const card = (errorStage: string) => mergeMistakeMicrocardRows([], {
      drips: [{ dripId: 'd1', attemptId: 'a1', questionId: 'q1', conceptId: 'c1', conceptTitle: '动量守恒', errorStage }],
    })[0];
    for (const stage of ERROR_STAGE_ORDER) {
      const { shortLabel } = ERROR_STAGE_META[stage];
      expect(card(stage)?.gloss).toContain(`（${shortLabel}）`);
      expect(card(stage)?.sourceContext?.label).toBe(`来自近期错题 · ${shortLabel}`);
    }
    expect(card('comprehension')).toEqual(card('reading'));
    expect(card('unknown_slug')).toMatchObject({
      gloss: '近期错题易错点：先核对适用条件再作答。',
      sourceContext: { label: '来自近期错题' },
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
    expect(countStabilizedDripEncounters([lapsed, parsed]).get('drip:att1:kc-domain')).toBeUndefined();
  });

  it('MAN-122: 练习词投影原样透传 cognition@6.1 的 R(t) 与最近复习时间，供积压态判定', async () => {
    const deckId = factId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
    const entries = [
      { head: 'sweet', lang: 'en' as const, gloss: '甜区', mediaKeys: [], tags: [] },
      { head: 'ice', lang: 'en' as const, gloss: '冰盒', mediaKeys: [], tags: [] },
    ];
    const tx = {
      learner: 'L1',
      query: async (sql: string, params: readonly unknown[] = []) => {
        const types = params.find(Array.isArray) as string[] | undefined;
        return sql.includes('FROM facts') && types?.includes(vocabDeckType) ? { rows: [{ id: String(deckId) }] } : { rows: [] };
      },
    } as unknown as ReadTransaction;
    const read = {
      fact: async (id: FactId) => {
        if (id === deckId) return {
          ref: { id: deckId, rev: 1 }, type: vocabDeckType,
          value: { title: 'MAN-122', lang: 'en', entryCount: entries.length, mediaCount: 0, enabled: true, importedAt: '2026-12-08T00:00:00Z', mediaManifest: [] },
        };
        if (id === vocabDeckChunkId(String(deckId), 0)) return {
          ref: { id, rev: 1 }, type: 'content.vocabDeckChunk', value: { deckId: String(deckId), index: 0, entries },
        };
        return undefined;
      },
    } as unknown as ReadContext;
    const schedules = new Map([
      ['sweet', { key: 'sweet', lang: 'en' as const, level: 1 as const, dueDay: '2026-12-01', lastOutcome: 'correct' as const, updatedAt: '2026-12-04T10:00:00.000Z', encounters: 3, rLong: 0.62, rMrr: 0.8 }],
      ['ice', { key: 'ice', lang: 'en' as const, level: 1 as const, dueDay: '2026-12-01', lastOutcome: 'incorrect' as const, updatedAt: '2026-12-04T10:00:00.000Z', encounters: 4, rLong: 0.1, rMrr: 0.8 }],
    ]);
    const words = await readVocabPracticeWords(
      tx, { material: read, question: read }, read, async () => undefined, '2026-12-08', schedules,
    );
    const byKey = new Map(words.map(word => [word.key, word]));
    expect(byKey.get('sweet')?.schedule).toMatchObject({ rLong: 0.62, updatedAt: '2026-12-04T10:00:00.000Z' });
    expect(byKey.get('ice')?.schedule).toMatchObject({ rLong: 0.1 });
    expect(byKey.get('sweet')?.dueLevel).toBe(1);
    expect(byKey.get('ice')?.dueLevel).toBe(1);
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
    const readers = { material: read, question: read };
    const words = await readVocabPracticeWords(tx, readers, read, async () => undefined, '2026-12-08', new Map());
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
