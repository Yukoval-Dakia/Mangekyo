import { describe, expect, it } from 'vitest';
import { composeMemorizeSession, memorizeDistractors, type EnrichedSessionRow } from './vocab-deck-practice.ts';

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
});
