import { describe, expect, it } from 'vitest';
import { computeFireCredit, projectFireFreshnessEdges } from './views/fire-credit.ts';
import { projectCrossDomainMotifs } from './views/knowledge-graph-motif.ts';
import {
  groundedMotifPairs,
  selectMotifBreakdownPrompt,
} from './views/motif-breakdown-prompt.ts';

describe('MAN-151 active analogy-breakdown co-creation projection', () => {
  const projection = projectCrossDomainMotifs(
    [
      { id: 'phy', title: 'RC 充放电', entityKind: 'archetype', discipline: '物理', notesCount: 2 },
      { id: 'bio', title: '血糖负反馈', entityKind: 'archetype', discipline: '生物', independentCount: 1 },
      { id: 'empty', title: '未学经济学', entityKind: 'concept', discipline: '经济', notesCount: 0 },
    ],
    [
      {
        id: 'e-ok', kind: 'shares_motif', fromId: 'phy', toId: 'bio',
        motifBridge: { sharedSkeleton: '指数趋近稳态', analogyBreakdown: '生理存在激素饱和阈值', disciplines: ['物理', '生物'] },
      },
      {
        id: 'e-ungrounded', kind: 'shares_motif', fromId: 'phy', toId: 'empty',
        motifBridge: { sharedSkeleton: '均衡', analogyBreakdown: '经济含预期博弈', disciplines: ['物理', '经济'] },
      },
    ],
  );

  it('requires two-sided real learner evidence (preseededCatalogCount === 0) and enforces daily cap <= 1', () => {
    expect(projection.preseededCatalogCount).toBe(0);
    expect(projection.motifs).toHaveLength(1);

    const first = selectMotifBreakdownPrompt(projection.motifs, 'phy', 0);
    expect(first?.edgeId).toBe('e-ok');
    expect(first?.skeletonLine).toContain('指数趋近稳态');
    expect(first?.inviteLine).toContain('反例');
    expect(first?.prompt).toContain('boundary-probe');
    expect(first?.prompt).toContain('不打分');
    expect(first?.prompt).toContain('生理存在激素饱和阈值');
    expect(selectMotifBreakdownPrompt(projection.motifs, 'empty', 0)).toBeNull();
    expect(selectMotifBreakdownPrompt(projection.motifs, 'bio', 1)).toBeNull();
    expect(selectMotifBreakdownPrompt(projection.motifs, 'phy', 2)).toBeNull();
  });

  it('题库挂题不能充当学习证据，同骨架多条边按当前概念精确定位', () => {
    const nodes = [
      { id: 'a', title: '甲', discipline: '甲', notesCount: 1 },
      { id: 'b', title: '乙', discipline: '乙', independentCount: 1 },
      { id: 'c', title: '丙', discipline: '丙', notesCount: 1 },
      { id: 'd', title: '丁', discipline: '丁', questionsCount: 9 },
    ];
    const edges = ['b', 'c', 'd'].map(toId => ({
      id: 'a-' + toId, kind: 'shares_motif', fromId: 'a', toId,
      motifBridge: { sharedSkeleton: '稳态', analogyBreakdown: '外力', disciplines: ['甲', '乙', '丙', '丁'] as const },
    }));
    const pairs = groundedMotifPairs(nodes, edges);
    expect(pairs).toHaveLength(2);
    expect(selectMotifBreakdownPrompt(pairs, 'c', 0)?.edgeId).toBe('a-c');
    expect(selectMotifBreakdownPrompt(pairs, 'd', 0)).toBeNull();
  });

  it('同一学科仅两端各有独立章节时成立，共用一章不算跨章', () => {
    const chapter = (title: string) => ({ id: title, title });
    const node = (id: string, title: string) => ({
      id, title, discipline: '数学', notesCount: 1, chapters: [chapter(title)],
    });
    const edge = {
      id: 'x', kind: 'shares_motif', fromId: 'a', toId: 'b',
      motifBridge: { disciplines: ['数列', '函数'] as const, sharedSkeleton: '递增', analogyBreakdown: '离散不连续' },
    };
    const first = node('a', '数列');
    expect(groundedMotifPairs([first, node('b', '数列')], [edge])).toEqual([]);
    const pairs = groundedMotifPairs([first, node('b', '函数')], [edge]);
    expect(selectMotifBreakdownPrompt(pairs, 'b', 0)?.prompt).toContain('离散不连续');
  });

  it('never propagates FIRe mastery credit across shares_motif edges', () => {
    const edges = [
      { edgeId: 'e-motif', fromConceptId: 'phy', toConceptId: 'bio', kind: 'shares_motif' as const, verified: true, weight: 1 },
    ];
    const fire = computeFireCredit({
      edges, pendingReviews: { bio: 1 },
      evidence: [
        { submissionId: 's1', submissionRev: 1, conceptId: 'phy', outcome: 'correct', stepIds: ['q1'], helpLevel: 'independent' },
      ],
    });
    expect(fire.credits).toHaveLength(0);
    expect(projectFireFreshnessEdges(fire, edges)).toHaveLength(0);
  });
});
