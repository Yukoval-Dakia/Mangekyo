import { expect, it } from 'vitest';
import { cosineSimilarity, lexicalNgramDice, rankRetrieval, type RankingCandidate } from './ranking.ts';
import { computeRowStochasticPpr, deriveCognitivePprWeights } from './retrieval-graph.ts';

const now = Date.UTC(2026, 11, 2);
const candidate = (id: string, concept: string): RankingCandidate => ({
  id, concepts: [concept], summary: `复合函数求导常见误区 ${id}`, tier: 'hot', occurredAt: now,
  pedagogicalValue: 0.9, importanceFloor: 0.35, hits: 0, misses: 0, missStreak: 0,
});

it('fuses channels and limits one concept to two points even when five similar faults dominate', () => {
  const duplicates = Array.from({ length: 5 }, (_, index) => candidate(`chain-${index}`, 'chain'));
  const related = ['derivative', 'integral', 'limit', 'continuity'].map(id => candidate(id, id));
  const result = rankRetrieval({ R1: duplicates, R2: [...duplicates, ...related], R3: duplicates, R4: related }, true, now);
  expect(result).toHaveLength(6);
  expect(result[0]?.candidate.id).toBe('chain-0');
  expect(result[0]?.channels[0]).toBe('R1');
  expect(result.filter(entry => entry.candidate.concepts.includes('chain'))).toHaveLength(2);
});

it('prefers lexical or semantic hits for an open query and handles invalid vectors', () => {
  const graph = candidate('graph', 'g'), lexical = candidate('lexical', 'l');
  const lanes = { R1: [graph], R2: [lexical], R3: [], R4: [] };
  expect(rankRetrieval(lanes, false, now, 1)[0]?.candidate).toBe(lexical);
  expect(rankRetrieval(lanes, true, now, 1)[0]?.candidate).toBe(graph);
  expect(cosineSimilarity([0, 0], [1, 2])).toBe(0);
  expect(cosineSimilarity([1, 2], [2, 4])).toBeCloseTo(1);
  expect(lexicalNgramDice('链式求导', '链式法则')).toBeGreaterThan(0);
});

it('differentiates half-lives, applies ACT-R lastUsedAt boost, and relaxes single-concept MMR cap', () => {
  const day = 86_400_000;
  const crystal: RankingCandidate = { ...candidate('c-old', 'c1'), memoryType: 'companion.mistakeCrystal', occurredAt: now - 30 * day, importanceFloor: 0.05 };
  const attempt: RankingCandidate = { ...candidate('a-old', 'c2'), memoryType: 'activity.workbookAttempt', occurredAt: now - 30 * day, importanceFloor: 0.05 };
  const used: RankingCandidate = { ...attempt, id: 'a-used', concepts: ['c3'], lastUsedAt: now - day, hits: 3 };
  const ranked = rankRetrieval({ R1: [attempt, crystal, used], R2: [], R3: [], R4: [] }, false, now, 3);
  expect(ranked.find(e => e.candidate.id === 'c-old')!.score).toBeGreaterThan(ranked.find(e => e.candidate.id === 'a-old')!.score);
  expect(ranked.find(e => e.candidate.id === 'a-used')!.score).toBeGreaterThan(ranked.find(e => e.candidate.id === 'a-old')!.score);
  const focus = rankRetrieval({ R1: Array.from({ length: 5 }, (_, i) => candidate(`f-${i}`, 'chain')), R2: [], R3: [], R4: [] }, true, now, 6, { singleConceptFocus: true });
  expect(focus).toHaveLength(4);
});

it('MAN-50: 15-step cognitive PPR consumes cognitiveWeights in transitions while preserving row-stochasticity', () => {
  const weights = deriveCognitivePprWeights([
    {
      kind: 'value',
      value: {
        method_version: 'cognition@6.1',
        beliefs_v2: [
          { kc_id: 'solid', state: 'observed', probability: 0.94, r_now: 0.92, control_state: { cramming_risk: false, exam_urgency: 0 } },
          {
            kc_id: 'fragile', state: 'observed', probability: 0.35, r_now: 0.28,
            control_state: { cramming_risk: true, exam_urgency: 0.7 },
          },
        ],
      },
    },
  ]);
  expect(weights.get('fragile')!).toBeGreaterThan(weights.get('solid')! * 3);
  const edges = [
    { from: 'anchor', to: 'solid', kind: 'encompasses' },
    { from: 'anchor', to: 'fragile', kind: 'encompasses' },
  ];
  const uniform = computeRowStochasticPpr(['anchor', 'solid', 'fragile'], edges, ['anchor']);
  expect(uniform.scores.get('solid')).toBeCloseTo(uniform.scores.get('fragile')!, 8);

  const weighted = computeRowStochasticPpr(['anchor', 'solid', 'fragile'], edges, ['anchor'], { cognitiveWeights: weights });
  expect(weighted.steps).toBe(15);
  expect(weighted.maxRowSumError).toBeLessThan(1e-12);
  expect(weighted.massSum).toBeCloseTo(1, 9);
  expect(weighted.scores.get('fragile')!).toBeGreaterThan(weighted.scores.get('solid')! * 2.5);
});
