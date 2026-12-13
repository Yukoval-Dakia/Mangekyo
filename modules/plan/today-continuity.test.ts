import { describe, expect, it } from 'vitest';
import { planToday } from './derivers/today/schedule.ts';
import type { PlanCandidate } from './views/today.ts';
import { createEmptyTriagePolicy, upsertTriageEntry } from './views/triage-policy.ts';
import { buildTodayContinuity, projectPostExamLossAttribution } from './views/today-extras.ts';

const mk = (id: string, kind: PlanCandidate['kind'], minutes: number, extra?: Partial<PlanCandidate>): PlanCandidate => ({
  id,
  title: id,
  topic: `topic-${id}`,
  kind,
  minutes,
  durationBasis: '估算',
  input: 'tap',
  open: { kind: 'activity', id, rev: 1 },
  reason: 'r',
  evidence: ['e1'],
  delayImpact: 'd',
  ...extra,
});

describe('today builtin start and next-day continuity', () => {
  it('starts an explicitly requested builtin pack when the host enables it', () => {
    const plan = planToday({
      now: '2026-12-01T08:00:00.000Z',
      timeZone: 'UTC',
      constraints: { budget_min: null, locks: [], deadlines: [] },
      candidates: [],
      includeBuiltinPacks: true,
    });
    expect(plan.items[0]?.candidate.open).toMatchObject({ kind: 'pack', rev: 1 });
    expect(plan.items[0]?.candidate.id.startsWith('pack/')).toBe(true);
  });

  it('summarizes yesterday and the next task only inside the one-to-twenty-day window', () => {
    const completion = { submittedAt: '2026-11-30T12:00:00.000Z', title: '昨天的复习卷' };
    expect(buildTodayContinuity(1, [completion], '今天的摸底')).toEqual({ completedTitle: '昨天的复习卷', nextTitle: '今天的摸底' });
    expect(buildTodayContinuity(0, [completion], '今天的摸底')).toBeNull();
    expect(buildTodayContinuity(21, [completion], '今天的摸底')).toBeNull();
    expect(buildTodayContinuity(1, [], '今天的摸底')).toBeNull();
    expect(buildTodayContinuity(1, [completion], undefined)).toBeNull();
  });

  it('keeps an expired 19:30 window closed by default, but breaks through when learner explicitly picks duration', () => {
    const candidate = mk('adhoc-12', 'review', 12);
    const base = {
      now: '2026-12-03T11:35:00.000Z',
      timeZone: 'Asia/Shanghai',
      includeBuiltinPacks: false,
      constraints: { budget_min: null, locks: [], deadlines: [] },
      rules: [{ kind: 'window' as const, weekday: null, start: 1110, end: 1170 }],
      candidates: [candidate],
    };
    for (const preset of [{}, { mode: 'one-hand' as const }]) {
      expect(planToday({ ...base, ...preset })).toMatchObject({ budgetMinutes: 0, items: [] });
    }
    const adhoc = planToday({ ...base, duration: '15min' });
    expect(adhoc.budgetMinutes).toBe(15);
    expect(adhoc.items.map(i => i.candidate.id)).toEqual(['adhoc-12']);
    expect(adhoc.budgetBasis).toContain('临时加练');

    const rested = planToday({
      ...base,
      duration: '15min',
      rules: [...base.rules, { kind: 'rest' as const, date: '2026-12-03' }],
    });
    expect(rested).toMatchObject({ budgetMinutes: 0, items: [] });
  });

  it('aligns 3min one-hand (tap+voice), 30min+ deep/bundled budgets, explicit pack retention, and exam schedule projection', () => {
    const base = {
      now: '2026-12-03T02:00:00.000Z',
      timeZone: 'Asia/Shanghai',
      includeBuiltinPacks: false,
      constraints: { budget_min: null, locks: [], deadlines: [] },
    };

    const oneHand3 = planToday({
      ...base,
      mode: 'one-hand',
      duration: '3min',
      candidates: [
        mk('v3', 'review', 3, { input: 'voice' }),
        mk('w3', 'review', 3, { input: 'write' }),
        mk('t8', 'review', 8, { input: 'tap' }),
      ],
    });
    expect(oneHand3.items.map(i => i.candidate.id)).toEqual(['v3']);

    const deepSingle = planToday({
      ...base,
      duration: '30min+',
      candidates: [mk('deep35', 'review', 35), mk('short5', 'review', 5)],
    });
    expect(deepSingle.budgetMinutes).toBeGreaterThanOrEqual(60);
    expect(deepSingle.items[0]?.candidate.id).toBe('deep35');

    const deepBundle = planToday({
      ...base,
      duration: '30min+',
      candidates: [mk('m12', 'review', 12), mk('m15', 'review', 15)],
    });
    expect(deepBundle.items.map(i => i.candidate.id).sort()).toEqual(['m12', 'm15']);

    const withPack = planToday({
      ...base,
      candidates: [
        mk('normal-6', 'review', 6),
        mk('pack/custom', 'review', 3, { open: { kind: 'pack', id: 'pack/reading', rev: 1 } }),
      ],
    });
    expect(withPack.items.map(i => i.candidate.id)).toContain('pack/custom');

    const withExams = planToday({
      ...base,
      rules: [
        { kind: 'exam', date: '2026-12-01', title: '月考', scope: ['函数'], weights: [{ topic: '函数', weight: 40 }] },
        { kind: 'exam', date: '2026-12-08', title: '期末数学', scope: ['导数'], weights: [{ topic: '导数', weight: 60 }] },
      ],
      candidates: [mk('drv', 'review', 6, { topic: '导数' })],
    });
    expect(withExams.examSchedule.next).toMatchObject({ date: '2026-12-08', title: '期末数学', daysToExam: 5 });
    expect(withExams.examSchedule.recent).toMatchObject({ date: '2026-12-01', title: '月考', daysSinceExam: 2 });
    expect(withExams.examSchedule.entries.map(e => [e.date, e.status])).toEqual([
      ['2026-12-01', 'recent_past'],
      ['2026-12-08', 'upcoming'],
    ]);

    let policy = createEmptyTriagePolicy();
    policy = upsertTriageEntry(policy, { scopeId: 'conic', label: '圆锥曲线压轴', tier: 'parked', updatedAt: '2026-12-01T00:00:00Z' }).policy;
    policy = upsertTriageEntry(policy, { scopeId: 'func', label: '函数单调性', tier: 'core', updatedAt: '2026-12-01T00:00:00Z' }).policy;
    const attribution = projectPostExamLossAttribution(
      [
        { scopeId: 'conic', label: '圆锥曲线压轴' },
        { scopeId: 'func', label: '函数单调性' },
      ],
      policy,
    );
    expect(attribution.plannedConcessions).toHaveLength(1);
    expect(attribution.plannedConcessions[0]).toMatchObject({ scopeId: 'conic', guiltFree: true, label: '计划内放行' });
    expect(attribution.unexpectedGaps).toHaveLength(1);
    expect(attribution.unexpectedGaps[0]).toMatchObject({ scopeId: 'func', guiltFree: false, label: '核心盘失分' });
  });
});

describe('7–14d zero-debt re-entry (MAN-34)', () => {
  const mkReentry = (id: string, kind: PlanCandidate['kind'], minutes: number, extra?: Partial<PlanCandidate>): PlanCandidate =>
    mk(id, kind, minutes, { topic: '力学', ...extra });
  const base = {
    now: '2026-12-10T08:00:00.000Z',
    timeZone: 'UTC',
    includeBuiltinPacks: false,
    constraints: { budget_min: 30, locks: [], deadlines: [] },
    lastOpenedAt: '2026-11-30T08:00:00.000Z',
  };
  it('triggers at 7+ days and constrains the first normal day to at most 1 actionable ≤8min extra item with one-tap rest', () => {
    const short = mkReentry('s1', 'review', 6);
    const long = mkReentry('l1', 'review', 20);
    const probe = mkReentry('p1', 'probe', 3);
    const plan = planToday({ ...base, candidates: [short, long, probe] });
    expect(plan.returning).toBe(true);
    expect(plan.reentryConstraint).toMatchObject({
      active: true,
      maxExtraItems: 1,
      maxMinutes: 8,
      restOffered: true,
      suppressedOverdueCount: 0,
    });
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]?.candidate.id).toBe('s1');
    expect(plan.items[0]?.candidate.minutes).toBeLessThanOrEqual(8);
    const brief = planToday({ ...base, candidates: [mkReentry('fallback', 'review', 9)], reducedPressure: true });
    expect([brief.items, brief.manualItems[0]?.candidate.minutes, brief.reentryConstraint?.maxMinutes]).toEqual([[], 9, 9]);
    // Probe never becomes the forced first-day item without explicit opt-in.
    const probeOnly = planToday({ ...base, candidates: [probe, long] });
    expect(probeOnly.items.every(i => i.candidate.kind !== 'probe')).toBe(true);
    // 6 days: not yet returning, regular multi-item scheduling resumes.
    const normal = planToday({
      ...base,
      lastOpenedAt: '2026-12-05T08:00:00.000Z',
      candidates: [short, { ...mkReentry('s2', 'review', 6), topic: '电磁' }, { ...mkReentry('s3', 'review', 6), topic: '热学' }],
    });
    expect(normal.returning).toBe(false);
    expect(normal.reentryConstraint).toBeNull();
    expect(normal.items.length).toBeGreaterThan(1);
    // Hard locks / in-progress stay protected above the cap.
    const lockedPlan = planToday({ ...base, candidates: [{ ...mkReentry('w1', 'review', 15), state: 'in-progress' as const }, short] });
    expect(lockedPlan.protectedItems.map(c => c.id)).toContain('w1');
    expect(lockedPlan.items).toHaveLength(1);
    expect(lockedPlan.items[0]?.candidate.id).toBe('s1');
    // When the protected item honestly consumes the budget, zero extras appear (never debt-masked).
    const exhausted = planToday({ ...base, candidates: [{ ...mkReentry('w2', 'review', 28), state: 'in-progress' as const }, short] });
    expect(exhausted.items).toHaveLength(0);
  });

  it('respects recurring rest_weekday and flexible daily_budget without hardcoded 19:30 window (MAN-71)', () => {
    const c = mkReentry('c1', 'review', 15);
    const rules = [{ kind: 'daily_budget' as const, minutes: 60 }, { kind: 'rest_weekday' as const, weekday: 6 }];
    const friNight = planToday({
      now: '2026-11-13T13:30:00.000Z', timeZone: 'Asia/Shanghai', includeBuiltinPacks: false,
      constraints: { budget_min: null, locks: [], deadlines: [] }, rules, candidates: [c],
    });
    expect(friNight.resting).toBe(false);
    expect(friNight.budgetMinutes).toBe(60);
    expect(friNight.items).toHaveLength(1);
    const sat = planToday({
      now: '2026-11-14T11:30:00.000Z', timeZone: 'Asia/Shanghai', includeBuiltinPacks: false,
      constraints: { budget_min: null, locks: [], deadlines: [] }, rules, candidates: [c],
    });
    expect(sat.resting).toBe(true);
    expect(sat.budgetMinutes).toBe(0);
    expect(sat.items).toHaveLength(0);
  });
});

describe('today FIRe compression reentry priority (MAN-124)', () => {
  it('断档回归时优先呈上带「省力清盘」压缩母题候选，而非散列的原子复习', () => {
    const compression = mk('concept-motif', 'review', 8, {
      compression: { coveredPrereqCount: 4, badgeLabel: '省力清盘 · 1 题带过 4 个旧点', motifConceptId: 'concept-motif' },
    });
    const atomic = mk('atomic-a', 'review', 5);
    const atomicB = mk('atomic-b', 'review', 5);
    const plan = planToday({
      now: '2026-12-08T08:00:00.000Z',
      timeZone: 'UTC',
      includeBuiltinPacks: false,
      constraints: { budget_min: null, locks: [], deadlines: [] },
      candidates: [atomic, compression, atomicB],
      lastOpenedAt: '2026-11-20T08:00:00.000Z',
    });
    expect(plan.returning).toBe(true);
    expect(plan.reentryConstraint?.active).toBe(true);
    expect(plan.items.length).toBeGreaterThan(0);
    expect(plan.items[0]?.candidate.id).toBe('concept-motif');
    expect(plan.items[0]?.candidate.compression?.badgeLabel).toBe('省力清盘 · 1 题带过 4 个旧点');
    expect(plan.items[0]?.why.some(w => w.includes('省力清盘'))).toBe(true);
  });

  it('非断档日常不触发压缩加权', () => {
    const compression = mk('concept-motif', 'review', 8, {
      compression: { coveredPrereqCount: 4, badgeLabel: '省力清盘 · 1 题带过 4 个旧点', motifConceptId: 'concept-motif' },
    });
    const plan = planToday({
      now: '2026-12-08T08:00:00.000Z',
      timeZone: 'UTC',
      includeBuiltinPacks: false,
      constraints: { budget_min: null, locks: [], deadlines: [] },
      candidates: [compression],
      lastOpenedAt: '2026-12-05T08:00:00.000Z',
    });
    expect(plan.returning).toBe(false);
    expect(plan.items[0]?.why.some(w => w.includes('省力清盘'))).toBe(false);
  });
});
