import { describe, expect, it } from 'vitest';
import { factId, type FactId } from '@mangekyo/kernel';
import { foldArchetypeClusters, projectPastWorkContrastPairs } from './views/archetype-folding.ts';
import { KnowledgeEdgeCycleError, knowledgeEdgeLabels, parseKnowledgeEdge } from './views/knowledge-edge.ts';

const id = (tail: string): FactId => factId(`01KMAN11C000000000000000${tail}`);
const use = (fid: FactId) => ({ id: fid, rev: 1, accessEpoch: '0' });

describe('MAN-11 content: edge semantics and preserved contrast', () => {
  it('validates encompasses and shares_motif hard gates on knowledge edges', () => {
    const [a, b] = [id('01'), id('02')];
    expect([knowledgeEdgeLabels.encompasses, knowledgeEdgeLabels.shares_motif]).toEqual(['涵盖/包含', '共享母题']);
    const enc = parseKnowledgeEdge({
      kind: 'encompasses',
      from: { kind: 'concept', sourceUse: use(a) },
      to: { kind: 'concept', sourceUse: use(b) },
      sourceUses: [use(a), use(b)],
      scope: '力学综合涵盖牛顿第二定律',
      weight: 0.9,
    });
    expect(enc.kind).toBe('encompasses');
    expect(() =>
      parseKnowledgeEdge({
        kind: 'encompasses',
        from: { kind: 'concept', sourceUse: use(a) },
        to: { kind: 'concept', sourceUse: use(a) },
        sourceUses: [use(a)],
        scope: '自环',
      }),
    ).toThrow(KnowledgeEdgeCycleError);
    const motif = parseKnowledgeEdge({
      kind: 'shares_motif',
      from: { kind: 'archetype', sourceUse: use(a) },
      to: { kind: 'archetype', sourceUse: use(b) },
      sourceUses: [use(a), use(b)],
      scope: '跨学科稳态平衡',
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
      expect(() =>
        parseKnowledgeEdge({
          kind: 'shares_motif',
          from: { kind: 'archetype', sourceUse: use(a) },
          to: { kind: 'archetype', sourceUse: use(b) },
          sourceUses: [use(a), use(b)],
          scope: '非法桥接',
          motifBridge: bad,
        }),
      ).toThrow();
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
        {
          kind: 'variant_of',
          fromId: q1,
          toId: q2,
          relation: 'single_condition',
          preserved: ['重力分解方向'],
          changed: ['静摩擦系数'],
        },
      ],
    });
    expect(out.cards[0]?.preservedInvariants).toEqual(['斜面倾角固定', '重力分解方向']);
    const pairs = projectPastWorkContrastPairs({
      archetypes: [{ id: arch, title: '斜面受力母题' }],
      questions: [
        { id: q1, title: '旧作A', conclusion: '静止' },
        { id: q2, title: '旧作B', conclusion: '加速' },
      ],
      edges: [
        { kind: 'instance_of', fromId: q1, toId: arch },
        {
          kind: 'variant_of',
          fromId: q1,
          toId: q2,
          relation: 'single_condition',
          preserved: ['质点模型'],
          changed: ['摩擦系数'],
        },
      ],
    });
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({
      mode: 'silent_read_only',
      generatedVariantCount: 0,
      requiresTimedQuiz: false,
      changedCondition: '摩擦系数',
    });
  });
});

it('keeps equidistant variants standalone and ignores withdrawn anchors before tracing families', () => {
  const [a, b, left, mid, right, extra, withdrawn] = [id('20'), id('21'), id('22'), id('23'), id('24'), id('25'), id('26')];
  const questions = [left, mid, right, extra].map(key => ({ id: key, title: key }));
  const edges = [
    { kind: 'instance_of', fromId: left, toId: a },
    { kind: 'instance_of', fromId: right, toId: b },
    { kind: 'variant_of', fromId: left, toId: mid, changed: ['左'] },
    { kind: 'variant_of', fromId: mid, toId: right, changed: ['右'] },
    { kind: 'variant_of', fromId: right, toId: extra, changed: ['条件'] },
    { id: withdrawn, kind: 'instance_of', fromId: mid, toId: a },
    { id: withdrawn, kind: 'instance_of', fromId: mid, toId: a, retracted: true },
  ] as const;
  const projected = foldArchetypeClusters({ questions, edges });
  expect(projected.standaloneQuestionIds).toEqual([mid]);
  expect(projected.cards.map(card => [card.archetypeId, card.coveredQuestionIds, card.variationDimensions]))
    .toEqual([[b, [right, extra], ['条件']], [a, [left], []]]);
  expect(foldArchetypeClusters({ questions, edges: [...edges].reverse() })).toEqual(projected);
});

it('propagates a tied family through unanchored variants until a conflicting anchor is revoked', () => {
  const [a, b, left, right, x, y, tail] = [id('30'), id('31'), id('32'), id('33'), id('34'), id('35'), id('36')];
  const questions = [left, right, x, y, tail].map(key => ({ id: key, title: key }));
  const edges = [
    { kind: 'instance_of', fromId: left, toId: a },
    { kind: 'instance_of', fromId: right, toId: b },
    { kind: 'variant_of', fromId: left, toId: right, familyId: 'F' },
    { kind: 'variant_of', fromId: x, toId: y, familyId: ' F ' },
    { kind: 'variant_of', fromId: y, toId: tail },
  ] as const;
  expect(foldArchetypeClusters({ questions, edges }).standaloneQuestionIds).toEqual([x, y, tail]);
  const resolved = foldArchetypeClusters({ questions, edges, revokedIds: new Set([b]) });
  expect(resolved.cards).toMatchObject([{ archetypeId: a, coveredQuestionIds: [left, right, x, y, tail] }]);
  expect(resolved.cards[0]?.coveredQuestions[0]?.via).toBe('instance_of');
});
