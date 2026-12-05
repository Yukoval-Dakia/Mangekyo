import { describe, expect, it } from 'vitest';
import { classifyLinkCandidate, hasOppositePolarity } from './link-before-create.ts';
import { computeRowStochasticPpr } from './retrieval-graph.ts';

describe('Link-Before-Create write guard & 15-step row-stochastic PPR', () => {
  it('merges same-polarity >= 0.88, disputes opposite >= 0.82, and lets explicit learner declarations win immediately', () => {
    expect(hasOppositePolarity('不要一上来就给公式', '讲解时先给公式')).toBe(true);
    expect(hasOppositePolarity('讲解多举几何反例', '讲概念时举反例')).toBe(false);

    const merged = classifyLinkCandidate({
      incomingText: '讲解概念时先给几何直觉再给公式',
      incomingTier: 'deductive',
      incomingSourceIds: ['src-2'],
      candidates: [{ id: 'f1', rev: 1, type: 'companion.claim', text: '讲解微积分先给几何直觉', similarity: 0.91, sourceIds: ['src-1'] }],
    });
    expect(merged).toMatchObject({ decision: 'merge', targetId: 'f1', reinforcementDelta: 1, mergedSourceIds: ['src-1', 'src-2'] });

    const disputed = classifyLinkCandidate({
      incomingText: '不要先讲推导，直接给结论',
      incomingTier: 'inductive',
      candidates: [{ id: 'f2', rev: 1, type: 'companion.memoryAssertion', text: '偏好先讲推导过程', similarity: 0.85 }],
    });
    expect(disputed).toMatchObject({ decision: 'dispute', targetId: 'f2', cognitiveState: 'disputed', conclusionTier: 'contradiction' });

    const explicitWin = classifyLinkCandidate({
      incomingText: '不要先讲推导，直接给结论',
      incomingTier: 'explicit',
      candidates: [{ id: 'f2', rev: 1, type: 'companion.memoryAssertion', text: '偏好先讲推导过程', similarity: 0.85 }],
    });
    expect(explicitWin).toMatchObject({ decision: 'supersede_win', targetId: 'f2', winner: 'incoming', conclusionTier: 'explicit' });

    const created = classifyLinkCandidate({
      incomingText: '物理力学题容易漏掉摩擦力',
      incomingTier: 'inductive',
      candidates: [{ id: 'f3', rev: 1, type: 'companion.memoryAssertion', text: '数学数列求和', similarity: 0.32 }],
    });
    expect(created).toMatchObject({ decision: 'create', conclusionTier: 'inductive' });
  });

  it('maintains strict row-stochastic conservation across 15 PPR steps including dangling nodes and cognitive fragility weights', () => {
    const ppr = computeRowStochasticPpr(
      ['c1', 'c2', 'c3', 'dangling'],
      [
        { from: 'c1', to: 'c2', kind: 'prereq_of' },
        { from: 'c2', to: 'c3', kind: 'addresses_pitfall' },
      ],
      ['c1', 'c3'],
      { cognitiveWeights: new Map([['c1', 0.5], ['c3', 2.0]]) },
    );
    expect(ppr.steps).toBe(15);
    expect(ppr.damping).toBe(0.85);
    expect(ppr.maxRowSumError).toBeLessThan(1e-12);
    expect(ppr.massSum).toBeCloseTo(1, 10);
    expect(ppr.scores.get('c3')!).toBeGreaterThan(ppr.scores.get('c1')!);
    for (const v of ppr.scores.values()) expect(Number.isFinite(v) && v >= 0).toBe(true);
  });
});
