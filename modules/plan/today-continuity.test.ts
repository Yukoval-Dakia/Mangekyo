import { describe, expect, it } from 'vitest';
import { planToday, type PlanCandidate } from './today.ts';
import { buildTodayContinuity } from './today-host-extras.ts';

describe('today builtin start and next-day continuity', () => {
  it('starts an explicitly requested builtin pack when the host enables it', () => {
    const plan = planToday({
      now: '2026-12-01T08:00:00.000Z', timeZone: 'UTC',
      constraints: { budget_min: null, locks: [], deadlines: [] },
      candidates: [], includeBuiltinPacks: true,
    });
    expect(plan.items[0]?.candidate.open).toMatchObject({ kind: 'pack', rev: 1 });
    expect(plan.items[0]?.candidate.id.startsWith('pack/')).toBe(true);
  });

  it('summarizes yesterday and the next task only inside the one-to-twenty-day window', () => {
    const completion = { submittedAt: '2026-11-30T12:00:00.000Z', title: '昨天的复习卷' };
    expect(buildTodayContinuity(1, [completion], '今天的摸底'))
      .toEqual({ completedTitle: '昨天的复习卷', nextTitle: '今天的摸底' });
    expect(buildTodayContinuity(0, [completion], '今天的摸底')).toBeNull();
    expect(buildTodayContinuity(21, [completion], '今天的摸底')).toBeNull();
    expect(buildTodayContinuity(1, [], '今天的摸底')).toBeNull();
    expect(buildTodayContinuity(1, [completion], undefined)).toBeNull();
  });

  it('lets explicit ad-hoc duration/mode override an expired daily window while keeping default strict and rest respected', () => {
    const candidate: PlanCandidate = {
      id: 'concept:phys-1@1', title: '牛顿定律摸底', topic: '力学', kind: 'probe', minutes: 3,
      durationBasis: '估算', input: 'tap', open: { kind: 'activity', id: 'phys-1', rev: 1 },
      reason: '摸底检查', evidence: ['graph/phys-1'], delayImpact: '推迟摸底',
    };
    const base = {
      now: '2026-12-03T13:05:00.000Z', timeZone: 'Asia/Tokyo', includeBuiltinPacks: false,
      constraints: { budget_min: null, locks: [], deadlines: [] },
      rules: [{ kind: 'window' as const, weekday: null, start: 1290, end: 1320 }],
      candidates: [candidate],
    };
    const strict = planToday(base);
    expect(strict.budgetMinutes).toBe(0);
    expect(strict.items).toHaveLength(0);

    const adhoc15 = planToday({ ...base, duration: '15min' });
    expect(adhoc15.budgetMinutes).toBe(15);
    expect(adhoc15.items.map((i) => i.candidate.id)).toEqual(['concept:phys-1@1']);

    const oneHand = planToday({ ...base, mode: 'one-hand' });
    expect(oneHand.budgetMinutes).toBe(3);
    expect(oneHand.items.map((i) => i.candidate.id)).toEqual(['concept:phys-1@1']);

    const rested = planToday({
      ...base, duration: '15min',
      rules: [...base.rules, { kind: 'rest' as const, date: '2026-12-03' }],
    });
    expect(rested.budgetMinutes).toBe(0);
    expect(rested.items).toHaveLength(0);
  });
});
