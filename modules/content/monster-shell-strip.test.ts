import { describe, expect, it } from 'vitest';
import { factId, type FactId } from '@mangekyo/kernel';
import { foldArchetypeClusters, projectPastWorkContrastPairs } from './archetype-folding.ts';
import { KnowledgeEdgeCycleError, knowledgeEdgeLabels, parseKnowledgeEdge } from './knowledge-edge.ts';
import { projectMonsterShellStrip } from './monster-shell-strip.ts';

const id = (tail: string): FactId => factId(`01KMAN11C000000000000000${tail}`);
const use = (fid: FactId) => ({ id: fid, rev: 1, accessEpoch: '0' });
describe('MAN-11 content: edge semantics, preserved contrast, monster shell-strip', () => {
  it('validates encompasses and shares_motif hard gates on knowledge edges', () => {
    const [a, b] = [id('01'), id('02')];
    expect([knowledgeEdgeLabels.encompasses, knowledgeEdgeLabels.shares_motif]).toEqual(['涵盖/包含', '共享母题']);
    const enc = parseKnowledgeEdge({
      kind: 'encompasses', from: { kind: 'concept', sourceUse: use(a) }, to: { kind: 'concept', sourceUse: use(b) },
      sourceUses: [use(a), use(b)], scope: '力学综合涵盖牛顿第二定律', weight: 0.9,
    });
    expect(enc.kind).toBe('encompasses');
    expect(() => parseKnowledgeEdge({
      kind: 'encompasses', from: { kind: 'concept', sourceUse: use(a) }, to: { kind: 'concept', sourceUse: use(a) },
      sourceUses: [use(a)], scope: '自环',
    })).toThrow(KnowledgeEdgeCycleError);
    const motif = parseKnowledgeEdge({
      kind: 'shares_motif', from: { kind: 'archetype', sourceUse: use(a) }, to: { kind: 'archetype', sourceUse: use(b) },
      sourceUses: [use(a), use(b)], scope: '跨学科稳态平衡',
      motifBridge: {
        sharedSkeleton: '负反馈收敛到稳态平衡点',
        analogyBreakdown: '生物体存在阈值失代偿，而理想线性电路保持线性响应',
        disciplines: ['物理', '生物', '物理'],
      },
    });
    expect(motif.motifBridge?.disciplines).toEqual(['物理', '生物']);
    for (const bad of [
      { sharedSkeleton: '负反馈', analogyBreakdown: '   ', disciplines: ['物理', '生物'] },
      { sharedSkeleton: '负反馈', analogyBreakdown: '边界不同', disciplines: ['物理'] },
    ]) {
      expect(() => parseKnowledgeEdge({
        kind: 'shares_motif', from: { kind: 'archetype', sourceUse: use(a) }, to: { kind: 'archetype', sourceUse: use(b) },
        sourceUses: [use(a), use(b)], scope: '非法桥接', motifBridge: bad,
      })).toThrow();
    }
  });
  it('restores preserved invariants and produces silent past-work contrast pairs', () => {
    const [q1, q2, arch] = [id('11'), id('12'), id('19')];
    const out = foldArchetypeClusters({
      archetypes: [{ id: arch, title: '斜面受力母题', preserved: ['斜面倾角固定'] }],
      questions: [
        { id: q1, title: '期中第8题', sourcePaperTitle: '高一期中', conclusion: '物块静止' },
        { id: q2, title: '月考第12题', sourcePaperTitle: '高一月考', conclusion: '物块下滑' },
      ],
      edges: [
        { kind: 'instance_of', fromId: q1, toId: arch },
        { kind: 'variant_of', fromId: q1, toId: q2, relation: 'single_condition', preserved: ['重力分解方向'], changed: ['静摩擦系数'] },
      ],
    });
    expect(out.cards[0]?.preservedInvariants).toEqual(['斜面倾角固定', '重力分解方向']);
    const pairs = projectPastWorkContrastPairs({
      archetypes: [{ id: arch, title: '斜面受力母题' }],
      questions: [{ id: q1, title: '旧作A', conclusion: '静止' }, { id: q2, title: '旧作B', conclusion: '加速' }],
      edges: [{ kind: 'instance_of', fromId: q1, toId: arch }, { kind: 'variant_of', fromId: q1, toId: q2, relation: 'single_condition', preserved: ['质点模型'], changed: ['摩擦系数'] }],
    });
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ mode: 'silent_read_only', generatedVariantCount: 0, requiresTimedQuiz: false, changedCondition: '摩擦系数' });
  });
  it('strips monster shell non-destructively and keeps honest null links when absent', () => {
    const prompt = '某新能源物流企业在山区测试无人机配送。已知无人机质量 m=2kg，满足合力方程 F-mg=ma，求最小升力。';
    const res = projectMonsterShellStrip({
      questionId: id('21'), title: '无人机压轴题', prompt, preservedInvariants: ['合力方程'],
      archetypeRef: { id: id('22'), title: '竖直牛二母题', href: '/graph?focus=arch22' },
    });
    expect(res.segments.map(s => s.text).join('')).toBe(prompt);
    expect(res.surfaceShellSegments.length).toBeGreaterThan(0);
    expect(res.coreSkeletonSegments.length).toBeGreaterThan(0);
    expect([res.archetypeRef?.title, res.archivedClassroomRef, res.defaultStripped, res.generatedVariantCount, res.requiresTimedQuiz])
      .toEqual(['竖直牛二母题', null, false, 0, false]);
  });
});
