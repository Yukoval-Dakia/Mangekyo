import { describe, expect, it } from 'vitest';
import { buildLongBreakReentryPlan, projectExamPacingReview, type ExamPacingResultLike } from './exam-pacing-and-reentry.ts';
const result: ExamPacingResultLike = { method_version: 'plan/exam-pacing@1', attempts: [{ id: 'a', kind: 'observed', effective_duration_ms: 100, score: { earned: 1, maximum: 2 }, score_rate: .5, paper_key: 'p', scale_key: 's' }, { id: 'b', kind: 'observed', effective_duration_ms: 80, score: { earned: 2, maximum: 2 }, score_rate: 1, paper_key: 'p', scale_key: 's' }], within_attempt: [{ attempt_ref: { id: 'a', rev: 1 }, process: { kind: 'observed', items: [{ item_id: 'hard', position: 1, evidence_ref: { id: 'i1', rev: 1 }, occurred_at: '2026-01-01', effective_duration_ms: 200, estimated_duration_ms: 100, over_estimate: true, later_score_context: 'overrun-with-later-shortfall' }, { item_id: 'skip', position: 2, evidence_ref: { id: 'i2', rev: 1 }, occurred_at: '2026-01-01', skipped: true, later_score_context: 'timely-skip-with-later-credit' }] }, later_scores: { kind: 'observed', items: [{ item_id: 'later', position: 3, evidence_ref: { id: 'i3', rev: 1 }, occurred_at: '2026-01-01', score: { earned: 0, maximum: 1 } }, { item_id: 'later2', position: 4, evidence_ref: { id: 'i4', rev: 1 }, occurred_at: '2026-01-01', score: { earned: 1, maximum: 1 } }] } }], strategy: { kind: 'observed', comparisons: [{ slower_attempt_id: 'a', faster_attempt_id: 'b', extra_duration_ms: 20, score_rate_gap: -.5 }] } };
describe('W5 考场节奏与长假回归', () => {
  it('识别卷内瓶颈、及时跳过和跨次取舍', () => { const review = projectExamPacingReview(result); expect(review.status).toBe('ready'); expect(review.bottleneckItems[0]?.itemId).toBe('hard'); expect(review.positiveStrategyExamples[0]?.itemId).toBe('skip'); expect(review.crossAttemptTradeoffs[0]?.slowerAttemptId).toBe('a'); });
  it('缺少有效时长时诚实降级', () => { const review = projectExamPacingReview({ method_version: 'plan/exam-pacing@1', attempts: [{ id: 'u', kind: 'unknown', missing: ['effective_duration_ms'] }], strategy: { kind: 'unknown', reason: 'insufficient-comparable-attempts' } }); expect(review.status).toBe('unknown'); expect(review.missingFields).toEqual(['effective_duration_ms']); });
  it('折叠长假欠账并封顶摸底题', () => { const concepts = [{ conceptId: 'solid', title: '稳', retentionProbability: .8 }, { conceptId: 'faded', title: '淡', retentionProbability: .2 }, { conceptId: 'refused', title: '拒', retentionProbability: .1, refused: true }, ...Array.from({ length: 6 }, (_, i) => ({ conceptId: `u${i}`, title: `疑${i}`, retentionProbability: i === 0 ? null : .5, examWeight: 10 - i, overdueReviewCount: 35 }))]; const plan = buildLongBreakReentryPlan({ inactiveDays: 21, maxProbeCount: 10, totalOverdueCount: 200, lockedActivityIds: ['a', 'a', 'b'], concepts }); expect(plan.triggered).toBe(true); expect(plan.probeItems).toHaveLength(5); expect(plan.maxProbeCount).toBe(5); expect(plan.filteredRefusedCount).toBe(1); expect(plan.lockedActivityIds).toEqual(['a', 'b']); expect(plan.suppressedOverdueCount).toBe(205); expect(buildLongBreakReentryPlan({ inactiveDays: 21, concepts }).probeItems).toHaveLength(4); const idle = buildLongBreakReentryPlan({ inactiveDays: 3, totalOverdueCount: 200, concepts }); expect(idle.triggered).toBe(false); expect(idle.probeItems).toEqual([]); expect(idle.suppressedOverdueCount).toBe(0); });
});

it('MAN-152 优先为最需回温的概念找个人图钉，再找核心段；不泄漏已拒绝的概念', () => {
  const concepts = [
    { conceptId: 'solid', title: '能量守恒', retentionProbability: 0.9 },
    { conceptId: 'faded', title: '动量守恒', retentionProbability: 0.4 },
    { conceptId: 'refused', title: '冲量', retentionProbability: 0.4, refused: true },
  ];
  const core = { kind: 'core', pageId: 'p', blockId: 'core', conceptId: 'faded' } as const;
  const pin = { ...core, kind: 'thoughtPin', blockId: 'pin' } as const;
  const input = { inactiveDays: 14, concepts, anchors: [{ ...pin, conceptId: 'solid' }, core] };
  const plan = buildLongBreakReentryPlan(input);
  expect(plan.buckets.likelyStillSolid.map(item => item.title)).toEqual(['能量守恒']);
  expect(plan.warmStartAnchor).toEqual({ ...core, minutes: 2 });
  expect(buildLongBreakReentryPlan({ ...input, anchors: [...input.anchors, pin] }).warmStartAnchor).toEqual({ ...pin, minutes: 2 });
  expect(buildLongBreakReentryPlan({ ...input, anchors: [{ ...pin, conceptId: 'refused' }] }).warmStartAnchor)
    .toEqual({ kind: 'shelf', minutes: 2 });
  expect(buildLongBreakReentryPlan({ ...input, inactiveDays: 1 }).warmStartAnchor).toBeNull();
});
