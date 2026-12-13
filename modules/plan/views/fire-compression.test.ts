import { describe, expect, it } from 'vitest';
import { computeFireCredit, type VerifiedPrereqEdge } from './fire-credit.ts';
import {
  compressionGapDays, compressionMinCovered, compressReviewCards, projectCompressionReceipt,
  resolveCompressionOutcome, selectCompressionMotif, type CompressionMotifSelection,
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


describe('FIRe 高杠杆母题压缩 selectCompressionMotif', () => {
  const base = { edges, nodes };
  it('断档 ≥7 天且下游 ≥3 个到期先修点时优先挑出高杠杆母题', () => {
    const found = selectCompressionMotif({ ...base, lastOpenedAt: '2025-06-01T08:00:00Z', now: '2025-06-09T08:00:00Z' });
    expect(found).not.toBeNull();
    expect(found!.motifConceptId).toBe('adv');
    expect(found!.coveredCount).toBe(4);
    expect(found!.coveredPrereqIds).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(found!.badgeLabel).toBe('省力清盘 · 1 题带过 4 个旧点');
    expect(found!.minMinutes).toBe(3);
  });
  it('只在母卡已入选时压缩当前组，保留无关卡片顺序', () => {
    const found = selectCompressionMotif({ ...base, lastOpenedAt: '2025-06-01T08:00:00Z', now: '2025-06-09T08:00:00Z' })!;
    const cards = ['p1', 'other', 'adv', 'p2', 'p3', 'last'].map(conceptId => ({ conceptId }));
    expect(compressReviewCards(cards, found).map(card => card.conceptId)).toEqual(['adv', 'other', 'last']);
    const without = cards.filter(card => card.conceptId !== 'adv');
    expect(compressReviewCards(without, found)).toBe(without);
  });
  it('断档不足 7 天或时间非法时不触发', () => {
    expect(selectCompressionMotif({ ...base, lastOpenedAt: '2025-06-04T08:00:00Z', now: '2025-06-09T08:00:00Z' })).toBeNull();
    expect(selectCompressionMotif({ ...base, lastOpenedAt: 'not-a-date', now: '2025-06-09T08:00:00Z' })).toBeNull();
    expect(compressionGapDays).toBe(7);
    expect(compressionMinCovered).toBe(3);
  });
  it('下游到期先修不足 3 个时不触发（small 仅 2 个下游）', () => {
    const thinEdges = edges.filter(e => ['e1', 'e2', 'e5', 'e6'].includes(e.edgeId));
    const found = selectCompressionMotif({
      edges: thinEdges, nodes, lastOpenedAt: '2025-06-01T08:00:00Z', now: '2025-06-09T08:00:00Z',
    });
    expect(found).toBeNull();
  });
  it('忽略未验证边与 shares_motif 边（p7/p8 不计入覆盖）', () => {
    const found = selectCompressionMotif({ ...base, lastOpenedAt: '2025-06-01T08:00:00Z', now: '2025-06-09T08:00:00Z' });
    expect(found!.coveredPrereqIds).not.toContain('p7');
    expect(found!.coveredPrereqIds).not.toContain('p8');
  });
  it('确定性：重复调用结果一致，且多母题竞争时按杠杆分数决胜', () => {
    const args = { ...base, lastOpenedAt: '2025-06-01T08:00:00Z', now: '2025-06-09T08:00:00Z' };
    const first = selectCompressionMotif(args);
    const second = selectCompressionMotif({ ...args, edges: [...edges].reverse() });
    expect(first).toEqual(second);
    const tied = selectCompressionMotif({
      edges: [
        ...edges,
        ...edges.slice(0, 4).map(e => ({
          ...e, edgeId: 'tie-' + e.edgeId,
          ...(e.kind === 'encompasses' ? { fromConceptId: 'zzz-tie' } : { toConceptId: 'zzz-tie' }),
        })),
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
      selection, edges, nodes, outcome: 'correct', helpLevel: 'independent',
      submissionId: 'sub-1', submissionRev: 3, stepIds: ['step-a'],
    });
    expect(resolution).toMatchObject({ kind: 'credit', beliefState: 'prior_belief' });
    if (resolution.kind !== 'credit') return;
    const summary = computeFireCredit(resolution.fireInput);
    expect(summary.credits.length).toBeGreaterThanOrEqual(4);
    for (const credit of summary.credits) {
      expect(credit.beliefEffect).toBe('implicit_fire');
      expect(credit.promotesToObserved).toBe(false);
      expect(credit.sources).toMatchObject([{ submissionId: 'sub-1', submissionRev: 3 }]);
    }
    expect(JSON.stringify(summary)).not.toContain('"observed"');
  });
  it('受助答对不进入信用通路（helped 不算独立掌握）', () => {
    const resolution = resolveCompressionOutcome({
      selection, edges, nodes, outcome: 'correct', helpLevel: 'hinted', submissionId: 'sub-2', submissionRev: 1,
    });
    expect(resolution.kind).toBe('fallback');
  });
  it('答错温和拆回最薄弱先修点，零惩罚', () => {
    const resolution = resolveCompressionOutcome({
      selection, edges, nodes, outcome: 'incorrect', helpLevel: 'independent', submissionId: 'sub-3', submissionRev: 1,
    });
    expect(resolution.kind).toBe('fallback');
    if (resolution.kind !== 'fallback') return;
    expect(resolution.zeroPenalty).toBe(true);
    expect(resolution.fallbackPrereqId).toBe('p2');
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
      selection, edges, nodes, outcome: 'correct', helpLevel: 'independent',
      submissionId: 'sub-1', submissionRev: 1, stepIds: ['step-a'],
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

it('MAN-124 同一先修点去重，未知且无到期依据或未授权的节点不参与压缩', () => {
  const base = {
    edges: [...edges, ...edges], lastOpenedAt: '2025-06-01T08:00:00Z', now: '2025-06-08T08:00:00Z',
  };
  const partial = nodes.filter(node => node.conceptId !== 'p4');
  expect(selectCompressionMotif({ ...base, nodes: partial })?.coveredCount).toBe(3);
  const missing = partial.map(node => node.conceptId === 'p3' ? { ...node, due: false } : node);
  expect(selectCompressionMotif({ ...base, nodes: missing })).toBeNull();
  expect(selectCompressionMotif({ ...base, nodes: nodes.filter(node => node.conceptId !== 'adv') })).toBeNull();
});

it('MAN-124 信用不足一次抵扣时不宣称已稳住', () => {
  const summary = computeFireCredit({
    edges: [{ ...edges[0]!, weight: 0.4 }],
    evidence: [{ conceptId: 'adv', submissionId: 's', submissionRev: 1, outcome: 'correct', helpLevel: 'independent', stepIds: ['a'] }],
  });
  expect(summary.credits).toHaveLength(1);
  expect(projectCompressionReceipt(summary)).toBeNull();
});
