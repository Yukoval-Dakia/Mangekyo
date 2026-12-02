import { expect, it } from 'vitest';
import { summarizeTodayPlan } from './today-summary.ts';

it('projects scheduled candidates and unknown summaries purely', () => {
  const summary = summarizeTodayPlan({
    now: '2026-12-03T08:00:00.000Z', timeZone: 'UTC',
    constraints: { budget_min: 20, locks: [], deadlines: [] },
    includeBuiltinPacks: false,
    candidates: [{
      id: 'cand/1', title: '二次函数反例', topic: '二次函数', kind: 'probe', minutes: 10,
      durationBasis: 'estimate', input: 'write', open: { kind: 'activity', id: 'act/1', rev: 1 },
      reason: '需要确认边界', evidence: ['ev/1'], delayImpact: '可能遗忘',
      uncertainty: { kind: 'unknown', reason: 'no_attempt', needed: 'independent_probe' },
    }],
  });
  expect(summary.day).toBe('2026-12-03');
  expect(summary.scheduled.map((item) => item.id)).toEqual(['cand/1']);
  expect(summary.unknowns).toEqual([{ candidateId: 'cand/1', topic: '二次函数', reason: 'no_attempt', needed: 'independent_probe' }]);
  expect(summary.unknownTopics).toContain('二次函数');
});
