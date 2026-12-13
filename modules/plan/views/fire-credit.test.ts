import { describe, expect, it } from 'vitest';
import { computeFireCredit, type VerifiedPrereqEdge } from './fire-credit.ts';

describe('FIRe 1-hop implicit prerequisite credit calculator', () => {
  it('credits verified 1-hop prerequisites, caps deductions, and filters assisted or invalid inputs', () => {
    const edges: readonly VerifiedPrereqEdge[] = [
      { edgeId: 'e1', fromConceptId: 'p1', toConceptId: 'adv', kind: 'prereq_of', verified: true, weight: 0.8 },
      { edgeId: 'e2', fromConceptId: 'p2', toConceptId: 'adv', kind: 'prereq_of', verified: true, weight: 1 },
      { edgeId: 'e-hop2', fromConceptId: 'grand', toConceptId: 'p1', kind: 'prereq_of', verified: true, weight: 1 },
      { edgeId: 'e-unv', fromConceptId: 'p3', toConceptId: 'adv', kind: 'prereq_of', verified: false, weight: 1 }, { edgeId: 'e-self', fromConceptId: 'adv', toConceptId: 'adv', kind: 'prereq_of', verified: true, weight: 1 },
    ];
    const res = computeFireCredit({ edges, conceptLabels: { p1: '一元二次方程', p2: '因式分解' }, pendingReviews: { p1: 1, p2: 2 }, evidence: [
      {
        submissionId: 's1', submissionRev: 3, conceptId: 'adv', conceptLabel: '二次函数综合',
        outcome: 'correct', helpLevel: 'independent', stepIds: ['配方法', '判别式'],
      },
      {
        submissionId: 's2', submissionRev: 2, conceptId: 'adv', conceptLabel: '二次函数综合',
        outcome: 'correct', helpLevel: 'independent', stepIds: ['配方法'],
      },
      { submissionId: 's-hint', submissionRev: 1, conceptId: 'adv', outcome: 'correct', helpLevel: 'hinted', stepIds: ['配方法'] },
      { submissionId: 's-empty', submissionRev: 1, conceptId: 'adv', outcome: 'correct', helpLevel: 'independent', stepIds: [] },
    ] });
    expect([res.savedReviewCount, res.headline, res.skippedEvidenceIds, res.credits.map(c => [c.prereqConceptId, c.implicitCredit, c.savedReviews, c.beliefEffect, c.promotesToObserved, c.rationale.includes('二次函数综合')])]).toEqual([3, '今天为你省掉 3 道基础复习', ['s-empty', 's-hint'], [['p1', 1, 1, 'implicit_fire', false, true], ['p2', 1, 2, 'implicit_fire', false, true]]]);
    expect(res.credits.map(c => c.sources.map(s => [s.submissionId, s.submissionRev]))).toEqual([
      [['s1', 3], ['s2', 2]], [['s1', 3], ['s2', 2]],
    ]);
    expect(computeFireCredit({
      edges,
      evidence: [
        { submissionId: 's-bad', submissionRev: 1, conceptId: 'adv', outcome: 'partial', helpLevel: 'independent', stepIds: ['配方法'] },
      ],
    })).toMatchObject({ savedReviewCount: 0, headline: '今日暂无可抵扣的基础复习', credits: [] });
    const bi = computeFireCredit({
      edges: [{ edgeId: 'enc1', fromConceptId: 'adv', toConceptId: 'p1', kind: 'encompasses', verified: true, weight: 0.9 }],
      evidence: [
        { submissionId: 'miss-p1', submissionRev: 3, conceptId: 'p1', outcome: 'incorrect', helpLevel: 'independent', stepIds: ['基础'] },
        {
          submissionId: 'slow-adv', submissionRev: 1, conceptId: 'adv', outcome: 'correct',
          helpLevel: 'independent', stepIds: ['综合'], effectiveDurationMs: 120_000, speedGateMs: 90_000,
        },
      ],
    });
    expect(bi.upwardFailureNotices?.[0]).toMatchObject({
      prereqConceptId: 'p1', higherConceptId: 'adv', submissionId: 'miss-p1', submissionRev: 3,
    });
    expect(bi.savedReviewCount).toBe(0);
  });

  it('MAN-91 双向同权边只取最小标识，先修失误按作答处理顺序阻断后续信用', () => {
    const independent = { helpLevel: 'independent', stepIds: ['建模', ' 建模 '], submissionRev: 1 } as const;
    const summary = computeFireCredit({
      edges: [
        { edgeId: 'z', fromConceptId: 'b', toConceptId: 'c', kind: 'encompasses', verified: true },
        { edgeId: 'x', fromConceptId: 'c', toConceptId: 'b', kind: 'prereq_of', verified: true },
        { edgeId: 'y', fromConceptId: 'a', toConceptId: 'b', kind: 'prereq_of', verified: true },
      ],
      evidence: [
        { ...independent, submissionId: 's3', conceptId: 'c', outcome: 'incorrect' },
        { ...independent, submissionId: 's2', conceptId: 'b', outcome: 'correct', scoreNorm: 0.85 },
        { ...independent, submissionId: 's2', conceptId: 'b', outcome: 'incorrect' },
        { ...independent, submissionId: 's1', conceptId: 'a', outcome: 'incorrect' },
      ],
    });
    expect(summary.credits).toMatchObject([{ prereqConceptId: 'c', sources: [{ edgeId: 'x', stepIds: ['建模'] }] }]);
    expect(summary.skippedEvidenceIds).toEqual(['s1', 's3']);
    expect(summary.blockedPrereqIds).toEqual(['a']);
    expect(summary.upwardFailureNotices?.map(n => n.edgeId)).toEqual(['y', 'x']);
  });
});
