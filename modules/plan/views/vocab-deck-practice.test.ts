import { describe, expect, it } from 'vitest';
import {
  composeMemorizeSession,
  memorizeDistractors,
  projectVocabDeckPractice,
  type EnrichedSessionRow,
} from './vocab-deck-practice.ts';

const row = (key: string, head: string, extra: Partial<EnrichedSessionRow> = {}): EnrichedSessionRow => ({
  key, head, lang: 'en', gloss: `gloss:${head}`, origin: 'imported', ...extra,
});

describe('memorizeDistractors & composeMemorizeSession', () => {
  it('优先使用知识图谱易混邻居，不足 3 个再按同主题与同语种补齐且排除自身', () => {
    const pool = [
      row('affect', 'affect', { topic: 'usage', conceptId: 'kc-affect' }),
      row('accept', 'accept', { topic: 'usage' }),
      row('adapt', 'adapt', { topic: 'usage' }),
      row('apple', 'apple', { topic: 'fruit' }),
      row('动量', '动量', { lang: 'zh', topic: 'physics' }),
    ];
    const confusableMap = new Map<string, readonly string[]>([
      ['kc-affect', ['effect', 'affect', 'infect']],
      ['effect', ['affect']],
    ]);
    const dist = memorizeDistractors(pool, 'affect', 'en', confusableMap, pool[0]);
    expect(dist).toHaveLength(3);
    expect(dist.slice(0, 2)).toEqual(['effect', 'infect']);
    expect(['accept', 'adapt']).toContain(dist[2]);
    expect(dist).not.toContain('affect');
    expect(dist).not.toContain('动量');
  });

  it('向后兼容旧签名，同时透传 lapseStreak、sourceContext 与图谱干扰项', () => {
    const pool = [
      row('mitigate', 'mitigate', { kind: 'concept_pair', sourceContext: { label: '湿地阅读', href: '/papers/P1' }, backtrace: ['m1'] }),
      row('alleviate', 'alleviate'),
      row('aggravate', 'aggravate'),
      row('escalate', 'escalate'),
    ];
    const schedules = new Map([['mitigate', { level: 0, dueDay: '2026-01-01', lapseStreak: 3 }]]);
    const legacy = composeMemorizeSession(pool, schedules, '2026-01-01', 4);
    expect(legacy[0]).toMatchObject({ key: 'mitigate', mode: 'recognize', lapseStreak: 3, sourceContext: { label: '湿地阅读', href: '/papers/P1' } });
    const withGraph = composeMemorizeSession(pool, schedules, '2026-01-01', 4, { confusableMap: new Map([['mitigate', ['militate']]]) });
    expect(withGraph[0]?.distractors?.[0]).toBe('militate');
    expect(withGraph[0]?.distractors).toHaveLength(3);
  });

  it('plan=today 消费 contextHits 优先排入命中的英汉词汇，并透传 conceptId 与 dripId', () => {
    const pool: EnrichedSessionRow[] = [
      row('apple', 'apple'),
      row('banana', 'banana'),
      row('antidote', 'antidote', { conceptId: 'kc-anti', dripId: 'drip:att1:kc-anti' }),
      row('circulation', 'circulation'),
      row('synthword9', 'synthword9'),
      row('synthword999', 'synthword999'),
      row('动量守恒', '动量守恒', { lang: 'zh', conceptId: 'kc-mom', dripId: 'drip:att2:kc-mom' }),
    ];
    const cards = composeMemorizeSession(pool, new Map(), '2026-12-08', 4, {
      plan: 'today',
      contextHits: ['There is no known antidote. Mentioned synthword999 and 动量守恒 in review.'],
    });
    expect(cards.slice(0, 3).map(c => c.key)).toEqual(['antidote', 'synthword999', '动量守恒']);
    expect(cards.map(c => c.key)).not.toContain('synthword9');
    expect(cards[0]).toMatchObject({ conceptId: 'kc-anti', dripId: 'drip:att1:kc-anti' });
  });

  it.each([
    { name: '到期且连续遗忘两次', dueDay: '2026-12-08', lapseStreak: 2, contextHits: [] },
    { name: '未到期但命中上下文', dueDay: '2026-12-09', lapseStreak: 0, contextHits: ['An ANT.'] },
  ])('九词中 ant $name 时，计划与首组都优先选入', ({ dueDay, lapseStreak, contextHits }) => {
    const day = '2026-12-08';
    const rows = ['ibis', 'hen', 'goat', 'fox', 'elk', 'dog', 'cat', 'bee', 'ant'].map(key => row(key, key));
    const schedules = new Map(rows.map(({ key }) => [key, {
      level: 0, dueDay: key === 'ant' ? dueDay : day, lapseStreak: key === 'ant' ? lapseStreak : 0,
    }]));
    const words = rows.map(r => ({ ...r, schedule: schedules.get(r.key)! }));
    const keys = composeMemorizeSession(rows, schedules, day, 8, { contextHits }).map(c => c.key);
    expect(keys).toEqual(['ant', 'ibis', 'hen', 'goat', 'fox', 'elk', 'dog', 'cat']);
    expect(projectVocabDeckPractice({ words, contextHits, day })?.evidence).toEqual(keys);
    if (dueDay > day) {
      expect(projectVocabDeckPractice({ words: words.slice(-3), contextHits: [], day })).toBeUndefined();
    }
  });

  it('命中组内先到期，保持率差优先于遗忘次数，新词不足再补到期词', () => {
    const day = '2026-12-08';
    const rows = ['later', 'lapses', 'urgent', 'hit', 'cat', 'dog', 'elk', 'fox', 'new'].map(k => row(k, k));
    const schedules = new Map(rows.slice(0, -1).map(({ key }) => [key, {
      level: 1, dueDay: key === 'later' ? '2026-12-09' : day, lapseStreak: key === 'lapses' ? 3 : 0,
      rLong: key === 'urgent' ? 0.3 : 0.7, rMrr: 0.7,
    }]));
    const contextHits = ['Later hit.'];
    const words = rows.map(r => schedules.has(r.key) ? { ...r, schedule: schedules.get(r.key)! } : r);
    const expected = ['hit', 'later', 'urgent', 'lapses', 'cat', 'dog', 'new', 'elk'];
    expect(projectVocabDeckPractice({ words, contextHits, day })?.evidence).toEqual(expected);
    expect(composeMemorizeSession(rows, schedules, day, 8, { contextHits }).map(c => c.key)).toEqual(expected);
  });

  it('MAN-114: 混合来源词组的标题与理由分别标明总数 8 和阅读/错题命中数 3', () => {
    const words = Array.from({ length: 8 }, (_, index) => ({ key: `word${index}`, head: `word${index}`, lang: 'en' as const, origin: 'imported' }));
    const today = projectVocabDeckPractice({ words, contextHits: ['word0 word1 word2'], day: '2026-12-09' });
    expect(today?.title).toBe('背 8 个词（含 3 个刚在阅读/错题里遇到的）');
    expect(today?.reason).toBe('3 个词刚出现在你的阅读或错题里。');
  });

  it('5000 词 Today 聚合与会话组卷耗时 < 150ms（消除 O(N²) 干扰项与正则开销）', () => {
    const words = Array.from({ length: 5000 }, (_, i) => ({
      key: `vocab${i}`, head: `vocab${i}`, lang: 'en' as const, origin: 'imported',
      ...(i % 3 === 0 ? { dueLevel: 1 } : {}),
    }));
    const rows: EnrichedSessionRow[] = words.map(w => row(w.key, w.head));
    const schedules = new Map(words.filter(w => w.dueLevel !== undefined).map(w => [w.key, { level: 1, dueDay: '2026-12-08' }]));
    const contextHits = ['In today reading we saw vocab4999 and vocab2500 clearly.'];
    const start = performance.now();
    const today = projectVocabDeckPractice({ words, contextHits, day: '2026-12-08' });
    const session = composeMemorizeSession(rows, schedules, '2026-12-08', 8, { plan: 'today', contextHits });
    const elapsedMs = performance.now() - start;
    expect(today?.evidence.slice(0, 2)).toEqual(['vocab2500', 'vocab4999']);
    expect(session).toHaveLength(8);
    expect(today?.evidence).toEqual(session.map(c => c.key));
    expect(session.slice(0, 2).map(c => c.key)).toEqual(['vocab2500', 'vocab4999']);
    expect(session[0]?.distractors).toHaveLength(3);
    expect(elapsedMs).toBeLessThan(150);
  });

  it('MAN-104: 理科含 LaTeX 问答卡自动走 recall（零干扰项、不倒置）且今日编排不统称词汇记忆；英文词汇卡零回退', () => {
    const physicsRows: EnrichedSessionRow[] = [
      row('法拉第电磁感应定律的表达式是什么', '法拉第电磁感应定律的表达式是什么？', { lang: 'zh', gloss: '$E = -n\\frac{d\\Phi}{dt}$', kind: 'formula' }),
      row('楞次定律的内容是什么', '楞次定律的内容是什么？', { lang: 'zh', gloss: '感应电流的磁场总是阻碍引起感应电流的磁通量变化', kind: 'fact' }),
      row('安培力公式', '安培力公式', { lang: 'zh', gloss: '$F = BIL\\sin\\theta$', kind: 'formula' }),
      row('左手定则与右手定则的区别', '左手定则与右手定则的区别？', { lang: 'zh', gloss: '左手判受力，右手判感应电流方向', kind: 'fact' }),
    ];
    const physicsSession = composeMemorizeSession(physicsRows, new Map(), '2026-12-09', 4);
    expect(physicsSession).toHaveLength(4);
    expect(physicsSession.every(c => c.mode === 'recall')).toBe(true);
    expect(physicsSession.every(c => c.distractors === undefined)).toBe(true);

    const physicsToday = projectVocabDeckPractice({
      words: physicsRows.map(r => ({ key: r.key, head: r.head, lang: 'zh' as const, origin: 'imported', deckKind: 'qa' as const, deckTitle: '高二物理电磁学' })),
      contextHits: [], day: '2026-12-09',
    });
    expect(physicsToday?.topic).toBe('高二物理电磁学');
    expect(physicsToday?.topic).not.toBe('词汇记忆');
    expect(physicsToday?.title).toContain('4 张记忆卡');

    const vocabToday = projectVocabDeckPractice({
      words: [
        { key: 'mitigate', head: 'mitigate', lang: 'en', origin: 'imported', deckKind: 'vocab', deckTitle: 'TOEFL' },
        { key: 'alleviate', head: 'alleviate', lang: 'en', origin: 'imported', deckKind: 'vocab', deckTitle: 'TOEFL' },
        { key: 'aggravate', head: 'aggravate', lang: 'en', origin: 'imported', deckKind: 'vocab', deckTitle: 'TOEFL' },
      ],
      contextHits: [], day: '2026-12-09',
    });
    expect(vocabToday?.topic).toBe('词汇记忆');
    expect(vocabToday?.title).toContain('3 个词');
  });
});
