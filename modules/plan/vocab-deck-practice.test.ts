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
    expect(session.slice(0, 2).map(c => c.key)).toEqual(['vocab2500', 'vocab4999']);
    expect(session[0]?.distractors).toHaveLength(3);
    expect(elapsedMs).toBeLessThan(150);
  });
});
