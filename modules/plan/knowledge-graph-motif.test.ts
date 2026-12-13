import { describe, expect, it } from 'vitest';
import { factId, learnerId, type FactId, type FactSnapshot, type Json, type Revision, type Tick } from '@mangekyo/kernel';
import { foldArchetypeClusters } from '@mangekyo/module-content/views/archetype-folding';
import { foldingInputsFromSnapshots } from './views/archetype-folding-input.ts';
import { computeFireCredit, projectFireFreshnessEdges } from './views/fire-credit.ts';
import {
  applyStrategicBlankDimming,
  projectCrossDomainMotifs,
  projectExamDayDecay,
  projectKnowledgeGraphHubs,
} from './views/knowledge-graph-motif.ts';

const id = (tail: string): FactId => factId(`01KMAN11P000000000000000${tail}`);
const learner = learnerId('01KMAN11000000000000000099');
const snap = (fid: FactId, type: string, value: Json): FactSnapshot => ({
  ref: { learner, id: fid, rev: 1 as Revision },
  type,
  value,
  purpose: ['teaching'],
  accessEpoch: '0' as Tick,
});
describe('MAN-11 plan: preserved passthrough, FIRe encompasses, motif hub & exam decay', () => {
  it('preserves archetype invariants from snapshots into foldArchetypeClusters', () => {
    const [archId, q1, q2, e1, e2] = [id('01'), id('02'), id('03'), id('04'), id('05')];
    const use = (fid: FactId) => ({ id: fid, rev: 1, accessEpoch: '0' });
    const snapshots = new Map<string, FactSnapshot>([
      [
        archId,
        snap(archId, 'content.asset', {
          kind: 'archetype',
          title: '动量守恒母题',
          aliases: [],
          merged_into: null,
          tags: ['invariant:合外力为零'],
          blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '不变条件：系统动量矢量守恒' } }],
        }),
      ],
      [
        q1,
        snap(q1, 'content.asset', {
          kind: 'question',
          title: '弹性碰撞旧作',
          promptBlockId: 'p1',
          blocks: [{ id: 'p1', parentId: null, body: { kind: 'text', text: '两球弹性碰撞' } }],
        }),
      ],
      [
        q2,
        snap(q2, 'content.asset', {
          kind: 'question',
          title: '完全非弹性碰撞旧作',
          promptBlockId: 'p1',
          blocks: [{ id: 'p1', parentId: null, body: { kind: 'text', text: '两球粘连共速' } }],
        }),
      ],
      [
        e1,
        snap(e1, 'content.knowledgeEdge', {
          kind: 'instance_of',
          from: { kind: 'question', sourceUse: use(q1) },
          to: { kind: 'archetype', sourceUse: use(archId) },
          sourceUses: [use(q1), use(archId)],
          scope: '归属',
        }),
      ],
      [
        e2,
        snap(e2, 'content.knowledgeEdge', {
          kind: 'variant_of',
          from: { kind: 'question', sourceUse: use(q1) },
          to: { kind: 'question', sourceUse: use(q2) },
          sourceUses: [use(q1), use(q2)],
          scope: '对照',
          variant: {
            familyId: 'mom',
            relation: 'single_condition',
            preserved: ['水平光滑无外力'],
            changed: ['动能是否守恒'],
            spoilsNext: 'none',
          },
        }),
      ],
    ]);
    const folded = foldArchetypeClusters(foldingInputsFromSnapshots(snapshots));
    expect(folded.cards[0]?.preservedInvariants).toEqual(['合外力为零', '水平光滑无外力', '系统动量矢量守恒']);
    expect(folded.contrastPairs?.[0]?.changedCondition).toBe('动能是否守恒');
  });
  it('propagates FIRe credit on encompasses only (never shares_motif, never promotes to observed)', () => {
    const edges = [
      { edgeId: 'e-enc', fromConceptId: 'adv', toConceptId: 'base', kind: 'encompasses' as const, verified: true, weight: 0.8 },
      { edgeId: 'e-motif', fromConceptId: 'adv', toConceptId: 'bio', kind: 'shares_motif' as const, verified: true, weight: 1 },
    ];
    const summary = computeFireCredit({
      edges,
      pendingReviews: { base: 1, bio: 1 },
      evidence: [
        { submissionId: 's1', submissionRev: 3, conceptId: 'adv', outcome: 'correct', helpLevel: 'independent', stepIds: ['建模'] },
      ],
    });
    expect(summary.credits.map(c => [c.prereqConceptId, c.promotesToObserved])).toEqual([['base', false]]);
    expect(projectFireFreshnessEdges(summary, edges)).toMatchObject([
      { edgeId: 'e-enc', kind: 'encompasses', promotesToObserved: false },
    ]);
  });
  it('enforces cross-domain motif gates, hub filters, exam decay calm shield, and strategic blank dimming', () => {
    const hubs = projectKnowledgeGraphHubs(
      [
        { id: 'c1', entityKind: 'concept' as const },
        { id: 'a1', entityKind: 'archetype' as const },
        { id: 'm1', entityKind: 'method' as const },
      ],
      'archetype',
    );
    expect([hubs.counts, hubs.nodes.map(n => n.id)]).toEqual([{ all: 3, concept: 1, archetype: 1, method: 1 }, ['a1']]);

    const motifs = projectCrossDomainMotifs(
      [
        { id: 'phy', title: 'RC 充放电', entityKind: 'archetype', discipline: '物理', notesCount: 2 },
        { id: 'bio', title: '血糖负反馈', entityKind: 'archetype', discipline: '生物', independentCount: 1 },
        { id: 'empty', title: '未学经济学', entityKind: 'concept', discipline: '经济', notesCount: 0 },
      ],
      [
        {
          id: 'ok',
          kind: 'shares_motif',
          fromId: 'phy',
          toId: 'bio',
          motifBridge: { sharedSkeleton: '指数趋近稳态', analogyBreakdown: '生理存在激素饱和阈值', disciplines: ['物理', '生物'] },
        },
        {
          id: 'no-break',
          kind: 'shares_motif',
          fromId: 'phy',
          toId: 'bio',
          motifBridge: { sharedSkeleton: '稳态', analogyBreakdown: ' ', disciplines: ['物理', '生物'] },
        },
        {
          id: 'ungrounded',
          kind: 'shares_motif',
          fromId: 'phy',
          toId: 'empty',
          motifBridge: { sharedSkeleton: '均衡', analogyBreakdown: '经济含预期博弈', disciplines: ['物理', '经济'] },
        },
      ],
    );
    expect([motifs.preseededCatalogCount, motifs.motifs.length, motifs.rejected.map(r => [r.edgeId, r.reason])]).toEqual([
      0,
      1,
      [
        ['no-break', 'missing_analogy_breakdown'],
        ['ungrounded', 'insufficient_grounded_disciplines'],
      ],
    ]);

    const decay = projectExamDayDecay(
      [
        { id: 'n1', title: '导数', status: 'steady', retrievability: 0.9, crossingAt: '2026-12-10T00:00:00Z' },
        { id: 'n2', title: '未测', status: 'unknown', retrievability: null },
        { id: 'n3', title: '压轴放弃', status: 'fragile', retrievability: 0.4, strategicState: 'capped' },
      ],
      '2026-12-15T00:00:00Z',
      '2026-12-05T00:00:00Z',
    );
    expect([decay.calmShieldActive, decay.crossingBeforeTargetCount, decay.nodes[1]?.projectedRetrievability]).toEqual([
      false,
      1,
      null,
    ]);
    const shield = projectExamDayDecay(
      [{ id: 'n1', title: '导数', status: 'fading', retrievability: 0.65 }],
      '2026-12-06T12:00:00Z',
      '2026-12-05T00:00:00Z',
    );
    expect([shield.calmShieldActive, shield.alertTone]).toEqual([true, 'calm']);
    const dimmed = applyStrategicBlankDimming([{ id: 'n3' }, { id: 'n1' }], [{ scopeId: 'n3', tier: 'capped' }]);
    expect(dimmed).toMatchObject([
      { visualRole: 'strategic_blank', dimmed: true, strategicLabel: '战略留白' },
      { visualRole: 'active', dimmed: false },
    ]);
  });
});

describe('MAN-221 exam threshold evidence', () => {
  const asOf = '2026-12-01T10:00:00Z';
  const exam = '2026-12-04T10:00:00Z';
  const node = { id: 'one', title: '力学', status: 'steady', retrievability: 0.75 } as const;

  it('does not turn a stability scalar or a status label into a future percentage', () => {
    const result = projectExamDayDecay([{ ...node, stabilityDays: 2 }], exam, asOf);
    expect(result.nodes[0]).toMatchObject({
      currentRetrievability: 0.75,
      projectedRetrievability: null,
      projectedStatus: 'unknown',
      willCrossBeforeTarget: null,
    });
    expect(result.crossingBeforeTargetCount).toBeNull();
    expect(result.unknownCount).toBe(1);
  });

  it('distinguishes a current observation at 0.60 from a future projection', () => {
    const result = projectExamDayDecay(
      [...[0.5999, 0.6, 0.6001, 0.72].map(retrievability => ({ ...node, retrievability })), { ...node, status: 'fading' }],
      asOf,
      asOf,
    );
    expect(result.nodes.map(n => n.projectedStatus)).toEqual(['fading', 'fading', 'fading', 'steady', 'fading']);
    expect(result.nodes.map(n => n.willCrossBeforeTarget)).toEqual([true, true, false, false, false]);
    expect(result.crossingBeforeTargetCount).toBe(2);
  });

  it('keeps the exact crossing instant, ignores suppressed nodes, and never recovers a decay curve from it', () => {
    const result = projectExamDayDecay(
      [
        { ...node, crossingAt: exam },
        { ...node, crossingAt: '2026-12-04T10:00:00.001Z' },
        { ...node, crossingAt: exam, strategicState: 'parked' },
        { ...node, status: 'unknown', crossingAt: exam },
        { ...node, crossingAt: 'invalid' },
        { ...node, crossingAt: '2026-11-30T00:00:00Z' },
      ],
      exam,
      asOf,
    );
    expect(result.nodes.map(n => n.willCrossBeforeTarget)).toEqual([true, false, true, null, null, null]);
    expect(result.nodes.every(n => n.projectedRetrievability === null)).toBe(true);
    expect(result.crossingBeforeTargetCount).toBe(1);
    expect(result.unknownCount).toBe(3);
  });

  it('keeps invalid probabilities, dates and prior-only evidence unknown', () => {
    for (const retrievability of [Number.NaN, -1, 1.1, null]) {
      const result = projectExamDayDecay([{ ...node, retrievability, crossingAt: exam }], exam, asOf);
      expect(result.nodes[0]?.willCrossBeforeTarget).toBeNull();
    }
    expect(projectExamDayDecay([node], 'invalid', asOf).nodes[0]?.projectedRetrievability).toBeNull();
    expect(projectExamDayDecay([node], exam, 'invalid').nodes[0]?.willCrossBeforeTarget).toBeNull();
  });
});
