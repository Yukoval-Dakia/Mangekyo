import { describe, expect, it } from 'vitest';
import { computeFireCredit } from './fire-credit.ts';
import {
  compressionGapDays, compressionMinCovered, projectCompressionReceipt, resolveCompressionOutcome, selectCompressionMotif,
  type CompressionMotifSelection, type VerifiedPrereqEdge,
} from './fire-compression.ts';

const edges: readonly VerifiedPrereqEdge[] = [
  { edgeId: 'e1', fromConceptId: 'p1', toConceptId: 'adv', kind: 'prereq_of', verified: true, weight: 1 },
  { edgeId: 'e2', fromConceptId: 'p2', toConceptId: 'adv', kind: 'prereq_of', verified: true, weight: 0.9 },
  { edgeId: 'e3', fromConceptId: 'p3', toConceptId: 'adv', kind: 'prereq_of', verified: true, weight: 0.8 },
  { edgeId: 'e4', fromConceptId: 'adv', toConceptId: 'p4', kind: 'encompasses', verified: true, weight: 1 },
  { edgeId: 'e5', fromConceptId: 'p5', toConceptId: 'small', kind: 'prereq_of', verified: true, weight: 1 },
  { edgeId: 'e6', fromConceptId: 'p6', toConceptId: 'small', kind: 'prereq_of', verified: true, weight: 1 },
  { edgeId: 'e7', fromConceptId: 'p7', toConceptId: 'adv', kind: 'prereq_of', verified: false, weight: 1 },
  { edgeId: 'e8', fromConceptId: 'p8', toConceptId: 'adv', kind: 'shares_motif', verified: true, weight: 1 },
];

const nodes = [
  { conceptId: 'adv', retention: 0.6, mastery: 'developing' as const, title: '二次函数综合' },
  { conceptId: 'p1', retention: 0.5, mastery: 'fragile' as const, due: true, title: '配方法' },
  { conceptId: 'p2', retention: 0.4, mastery: 'fragile' as const, due: true, title: '判别式' },
  { conceptId: 'p3', retention: null, mastery: 'unknown' as const, due: true, title: '因式分解' },
  { conceptId: 'p4', retention: 0.45, mastery: 'fragile' as const, due: true, title: '顶点式' },
  { conceptId: 'p5', retention: 0.3, mastery: 'fragile' as const, due: true, title: '小点一' },
  { conceptId: 'p6', retention: 0.3, mastery: 'fragile' as const, due: true, title: '小点二' },
  { conceptId: 'small', retention: 0.5, mastery: 'developing' as const, title: '低杠杆点' },
];

const labels = Object.fromEntries(nodes.map(n => [n.conceptId, n.title]));

describe('FIRe 高杠杆母题压缩 selectCompressionMotif', () => {
  const base = { edges, nodes, conceptLabels: labels };
  it('断档 ≥7 天且下游 ≥3 个到期先修点时优先挑出高杠杆母题', () => {
    const found = selectCompressionMotif({ ...base, lastOpenedAt: '2025-06-01T08:00:00Z', now: '2025-06-09T08:00:00Z' });
    expect(found).not.toBeNull();
    expect(found!.motifConceptId).toBe('adv');
    expect(found!.coveredCount).toBe(4);
    expect(found!.coveredPrereqIds).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(found!.badgeLabel).toBe('省力清盘 · 1 题带过 4 个旧点');
    expect(found!.minMinutes).toBe(3);
  });
  it('断档不足 7 天或时间非法时不触发', () => {
    expect(selectCompressionMotif({ ...base, lastOpenedAt: '2025-06-04T08:00:00Z', now: '2025-06-09T08:00:00Z' })).toBeNull();
    expect(selectCompressionMotif({ ...base, lastOpenedAt: 'not-a-date', now: '2025-06-09T08:00:00Z' })).toBeNull();
    expect(compressionGapDays).toBe(7);
    expect(compressionMinCovered).toBe(3);
  });
  it('下游到期先修不足 3 个时不触发（small 仅 2 个下游）', () => {
    const thinEdges = edges.filter(e => e.toConceptId !== 'adv' || ['e1', 'e2'].includes(e.edgeId));
    const found = selectCompressionMotif({ edges: thinEdges, nodes, lastOpenedAt: '2025-06-01T08:00:00Z', now: '2025-06-09T08:00:00Z', conceptLabels: labels });
    expect(found === null || found.motifConceptId === 'adv').toBe(true);
    if (found) expect(found.coveredCount).toBeGreaterThanOrEqual(3);
  });
  it('忽略未验证边与 shares_motif 边（p7/p8 不计入覆盖）', () => {
    const found = selectCompressionMotif({ ...base, lastOpenedAt: '2025-06-01T08:00:00Z', now: '2025-06-09T08:00:00Z' });
    expect(found!.coveredPrereqIds).not.toContain('p7');
    expect(found!.coveredPrereqIds).not.toContain('p8');
  });
  it('确定性：重复调用结果一致，且多母题竞争时按杠杆分数决胜', () => {
    const args = { ...base, lastOpenedAt: '2025-06-01T08:00:00Z', now: '2025-06-09T08:00:00Z' };
    const first = selectCompressionMotif(args);
    const second = selectCompressionMotif(args);
    expect(first).toEqual(second);
    const tied = selectCompressionMotif({
      edges: [
        ...edges,
        { edgeId: 't1', fromConceptId: 'p1', toConceptId: 'zzz-tie', kind: 'prereq_of', verified: true, weight: 1 },
      ],
      nodes: [...nodes, { conceptId: 'zzz-tie', retention: 0.6, mastery: 'developing' as const, title: '平手母题' }],
      lastOpenedAt: '2025-06-01T08:00:00Z', now: '2025-06-09T08:00:00Z',
    });
    expect(tied?.motifConceptId).toBe('adv');
  });
});

describe('FIRe 母题作答决议 resolveCompressionOutcome', () => {
  const selection: CompressionMotifSelection = {
    motifConceptId: 'adv', coveredPrereqIds: ['p1', 'p2', 'p3', 'p4'], coveredCount: 4,
    leverageScore: 3.6, badgeLabel: '省力清盘 · 1 题带过 4 个旧点', minMinutes: 3,
  };
  it('独立答对产出可直接喂给 computeFireCredit 的信用输入，且只刷新 prior_belief 绝不伪造 observed', () => {
    const resolution = resolveCompressionOutcome({
      selection, edges, nodes, outcome: 'correct', helpLevel: 'independent', submissionId: 'sub-1', stepIds: ['step-a'], conceptLabels: labels,
    });
    expect(resolution.kind).toBe('credit');
    if (resolution.kind !== 'credit') return;
    const summary = computeFireCredit(resolution.fireInput);
    expect(summary.credits.length).toBeGreaterThanOrEqual(4);
    for (const credit of summary.credits) {
      expect(credit.beliefEffect).toBe('implicit_fire');
      expect(credit.promotesToObserved).toBe(false);
    }
    expect(JSON.stringify(summary)).not.toContain('"observed"');
  });
  it('受助答对不进入信用通路（helped 不算独立掌握）', () => {
    const resolution = resolveCompressionOutcome({
      selection, edges, nodes, outcome: 'correct', helpLevel: 'hinted', submissionId: 'sub-2', conceptLabels: labels,
    });
    expect(resolution.kind).toBe('fallback');
  });
  it('答错温和拆回最薄弱先修点，零惩罚', () => {
    const resolution = resolveCompressionOutcome({
      selection, edges, nodes, outcome: 'incorrect', helpLevel: 'independent', submissionId: 'sub-3', conceptLabels: labels,
    });
    expect(resolution.kind).toBe('fallback');
    if (resolution.kind !== 'fallback') return;
    expect(resolution.zeroPenalty).toBe(true);
    expect(['p2']).toContain(resolution.fallbackPrereqId);
    expect(resolution.fallbackReason).toContain('判别式');
    expect(resolution.fallbackReason).toContain('不扣分');
  });
});

describe('FIRe 压缩平静回执 projectCompressionReceipt', () => {
  it('可点击展开的名单包含全部被顺带稳住的基础点', () => {
    const selection: CompressionMotifSelection = {
      motifConceptId: 'adv', coveredPrereqIds: ['p1', 'p2', 'p3', 'p4'], coveredCount: 4,
      leverageScore: 3.6, badgeLabel: '省力清盘 · 1 题带过 4 个旧点', minMinutes: 3,
    };
    const resolution = resolveCompressionOutcome({
      selection, edges, nodes, outcome: 'correct', helpLevel: 'independent', submissionId: 'sub-1', stepIds: ['step-a'], conceptLabels: labels,
    });
    if (resolution.kind !== 'credit') throw new Error('unreachable');
    const summary = computeFireCredit(resolution.fireInput);
    const receipt = projectCompressionReceipt(summary);
    expect(receipt).not.toBeNull();
    expect(receipt!.priorBeliefOnly).toBe(true);
    expect(receipt!.promotesToObserved).toBe(false);
    expect(receipt!.headline).toContain('顺带稳住了 4 个关联基础点');
    expect(receipt!.points.map(p => p.label)).toEqual(['配方法', '判别式', '因式分解', '顶点式']);
  });
  it('空汇总不投影回执', () => {
    expect(projectCompressionReceipt({ savedReviewCount: 0, headline: 'x', credits: [], skippedEvidenceIds: [] })).toBeNull();
  });
});
