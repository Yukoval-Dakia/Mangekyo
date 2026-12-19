import { expect, it } from 'vitest';
import { classifyLinkCandidate, type Proposition } from '../link-before-create.ts';
import { cosineSimilarity, rankRetrieval, utilizationPrior } from '../ranking.ts';

const incoming: Proposition = {
  subject: 'self', predicate: 'vocabulary', polarity: 'affirm', scope: 'morning', condition: 'weekday',
};
const candidate = {
  id: 'existing', rev: 2, type: 'learner.preference', text: '我喜欢早上背单词', similarity: 0.99, sourceIds: ['a'],
};
const query = {
  incomingText: '我偏好晨间背单词', incomingTier: 'deductive', incomingSourceIds: ['a', 'b'],
  candidates: [candidate],
} as const;

it('requires a pairwise semantic witness and preserves the exact linked revision', () => {
  const match = { ...candidate, id: 'confirmed', similarity: 0.91 };
  const result = classifyLinkCandidate({
    ...query, candidates: [candidate, match],
    judge: (_, row) => row.id === match.id ? { incoming, existing: { ...incoming } } : undefined,
  });
  expect(result).toMatchObject({
    decision: 'merge', targetId: match.id, targetRev: 2, mergedSourceIds: ['a', 'b'],
  });
  for (const incomingText of ['我不喜欢早晨背单词', '只有下雨才背单词', '只在晚上背单词']) {
    expect(classifyLinkCandidate({ ...query, incomingText }).decision).toBe('create');
  }
});

it('clamps cosine roundoff against real[] without accepting invalid scores', () => {
  const raw = Array.from({ length: 512 }, (_, i) => i + 3);
  const norm = Math.hypot(...raw);
  const vector = raw.map(x => x / norm);
  const cosine = cosineSimilarity(vector, vector.map(Math.fround));
  expect(cosine).toBeGreaterThan(1);
  const classify = (similarity: number) => classifyLinkCandidate({
    ...query, candidates: [{ ...candidate, similarity }], judge: () => ({ incoming, existing: incoming }),
  });
  expect(classify(cosine)).toMatchObject({ decision: 'merge', similarity: 1 });
  for (const score of [NaN, Infinity, -1]) {
    expect(classify(score)).toMatchObject({ decision: 'create', similarity: 0 });
  }
});

it('limits explicit replacement to the same proposition, subject, condition and scope', () => {
  const classify = (change: Partial<Proposition>, tier: 'deductive' | 'explicit' = 'explicit') =>
    classifyLinkCandidate({
      ...query, incomingTier: tier, judge: () => ({ incoming, existing: { ...incoming, ...change } }),
    }).decision;
  expect(classify({ polarity: 'deny' }, 'deductive')).toBe('dispute');
  expect(classify({ polarity: 'deny' })).toBe('supersede_win');
  for (const change of [{ subject: 'peer' }, { predicate: 'math' }, { condition: 'holiday' }, { scope: 'night' }]) {
    expect(classify(change)).toBe('create');
    expect(classify({ ...change, polarity: 'deny' })).toBe('create');
  }
});

it('ranks stronger authorized signals monotonically and cools smoothly across consecutive misses', () => {
  const base = {
    id: 'x', summary: 'x', tier: 'warm' as const, concepts: [], occurredAt: 0, importanceFloor: 0,
    pedagogicalValue: 0.5, hits: 1, misses: 4, missStreak: 4,
  };
  const score = (change: Partial<import('../ranking.ts').RankingCandidate>) => rankRetrieval({
    R1: [], R2: [{ ...base, ...change }], R3: [], R4: [],
  }, false, 86400000)[0]!.score;
  for (const signal of [{ lexical: 1 }, { semantic: 1 }, { occurredAt: 86400000 }, { hits: 2 }] as const) {
    expect(score(signal)).toBeGreaterThan(score({}));
  }
  expect(score({ conclusionTier: 'explicit' })).toBeGreaterThan(score({ conclusionTier: 'inductive' }));
  expect(score({ stale: true })).toBeLessThan(score({}));
  for (const n of [1, 4, 5, 6]) expect(utilizationPrior(2, 6, n)).toBeLessThan(utilizationPrior(2, 6, n - 1));
});
