import { expect, test } from 'vitest';
import { computeFireCredit, projectFireFreshnessEdges, type SynthesisStepEvidence } from './fire-credit.ts';
import { compressReviewCards, resolveCompressionOutcome, selectCompressionMotif } from './fire-compression.ts';

const edge = (fromConceptId: string, toConceptId: string) => ({
  edgeId: fromConceptId + toConceptId, kind: 'prereq_of', verified: true, fromConceptId, toConceptId,
});
const answer = (conceptId: string, item: string, wrong = false): SynthesisStepEvidence => ({
  submissionId: 's', submissionRev: 1, helpLevel: 'independent', conceptId,
  outcome: wrong ? 'incorrect' : 'correct', stepIds: [item],
});

test('MAN-548 反证先于同卷正例和传播，重复读取、换号与修订不改变结果', () => {
  for (const [low, high] of [['a', 'z'], ['z', 'a']] as const) {
    const options = { edges: [edge(low, high)], pendingReviews: { [low]: 1 } };
    const wrong = answer(low, 'q2', true);
    const items = [answer(high, 'q3'), answer(low, 'q1'), wrong, wrong];
    for (const evidence of [items, [...items].reverse()]) {
      expect(computeFireCredit({ ...options, evidence })).toMatchObject({
        savedReviewCount: 0, credits: [], blockedPrereqIds: [low],
        upwardFailureNotices: [{ stepIds: ['q2'], submissionRev: 1 }],
      });
    }
    const evidence = [wrong, ...items.slice(0, 2).map(row => ({ ...row, submissionRev: 2 }))];
    expect(computeFireCredit({ ...options, evidence }).savedReviewCount).toBe(1);
    const later = { ...answer(low, 'q4'), submissionId: 'b', occurredAt: '2026-03-02' };
    const blocked = [{ ...wrong, occurredAt: '2026-03-01' }, answer(high, 'h'), later, later];
    expect(computeFireCredit({ ...options, evidence: blocked }).savedReviewCount).toBe(0);
    const next = { ...later, submissionId: 'c', occurredAt: '2026-03-03' };
    expect(computeFireCredit({ ...options, evidence: [next, ...blocked] }).savedReviewCount).toBe(1);
  }
});

test('MAN-550 未知与零待办均不折算，多来源不重复抵扣', () => {
  const edges = [edge('p', 'a'), edge('p', 'b')];
  const evidence = [answer('a', 'q1'), answer('a', 'q2'), answer('b', 'q3')];
  const input = { edges, evidence };
  expect(computeFireCredit(input).savedReviewCount).toBe(0);
  expect(computeFireCredit({ ...input, pendingReviews: { p: 0 } }).savedReviewCount).toBe(0);
  const result = computeFireCredit({ ...input, pendingReviews: { p: 1 } });
  expect(result.credits[0]?.sources).toHaveLength(2);
  expect(projectFireFreshnessEdges(result, edges).reduce((n, item) => n + item.savedReviews, 0)).toBe(1);
});

test('MAN-549 先保留全部卡，再逐点按强度核对本轮信用', () => {
  const nodes = ['a', 'b', 'h', 'c'].map(conceptId => ({
    conceptId, title: conceptId, mastery: 'fragile' as const, due: true, retention: null,
  }));
  const edges = ['a', 'b', 'c'].map(p => ({ ...edge(p, 'h'), weight: p === 'a' ? 1 : 0.1 }));
  const selection = selectCompressionMotif({ nodes, edges, now: '2026-03-08', lastOpenedAt: '2026-03-01' })!;
  expect(compressReviewCards(nodes, selection)).toEqual([nodes[2], nodes[0], nodes[1], nodes[3]]);
  const out = resolveCompressionOutcome({
    nodes, edges, selection, submissionId: 's', submissionRev: 1, stepIds: ['h'],
    outcome: 'correct', helpLevel: 'independent',
  });
  expect(out.kind === 'credit' && computeFireCredit(out.fireInput).savedReviewCount).toBe(1);
});
