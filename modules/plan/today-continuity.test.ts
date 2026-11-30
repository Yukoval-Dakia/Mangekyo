import { describe, expect, it } from 'vitest';
import { planToday } from './today.ts';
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
});
