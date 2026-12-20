import { describe, expect, it } from 'vitest';
import type { AssembledLearnerContext } from '@mangekyo/kernel';
import { planToday } from './derivers/today/schedule.ts';
import { projectFirstWeekArc, type FirstWeekTrace } from './views/first-week-arc.ts';
import { binaryEntropy, practicePosterior } from './views/practice-value.ts';
import { isRoamModeActive, parseStormDeclaration, StormDeclarationError } from './views/school-copilot.ts';
import { projectPendingCorrectionCandidates, type PlanCandidate } from './views/today.ts';
import {
  extractTodaySignalsFromC5, filterCandidatesByC5Refusals, matchesC5Refusal,
} from './views/today-c5-signals.ts';
import { buildTodayContinuity, resolveTodayHostView } from './views/today-extras.ts';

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
  it('MAN-675 ranks by posterior information, forecast risk and spacing after hard exclusions', () => {
    const now = '2026-12-15T04:00:00Z';
    const recent = { correct: 1, total: 2, lastAtMs: Date.parse(now) };
    const precise = { ...recent, correct: 50, total: 100 };
    const old = { ...recent, lastAtMs: Date.parse('2026-12-01') };
    const prior = practicePosterior({ ...recent, correct: 0, total: 0 });
    expect(prior.gain).toBeCloseTo(1 - 0.5 / Math.LN2, 10);
    expect(binaryEntropy(0) + binaryEntropy(1)).toBe(0);
    expect(practicePosterior(precise).variance).toBeLessThan(practicePosterior(recent).variance);
    const first = (a: typeof recent, b: typeof recent, retention = 0.8) => planToday({
      now, timeZone: 'UTC', includeBuiltinPacks: false,
      constraints: { budget_min: 5, locks: [], deadlines: [] },
      practice: { a, b },
      candidates: [
        mk('a', 'review', 5, { retention: 0.8 }), mk('b', 'review', 5, { retention }),
        mk('excluded', 'review', 5, { refused: true, information: 1, retention: 0 }),
      ],
    }).items.map(item => item.candidate.id);
    expect(first(precise, recent)).toEqual(['b']);
    expect(first(recent, precise)).toEqual(['a']);
    expect(first(recent, recent, 0.2)).toEqual(['b']);
    expect(first(recent, old)).toEqual(['b']);
  });

  it('MAN-375 boosts only the exact available day-two action and keeps unrelated reasons and order', () => {
    const clock = { now: '2026-12-15T04:00:00Z', timeZone: 'Asia/Shanghai' };
    const source = { kind: 'workbook', paperId: 'p', attemptId: 'a', itemId: 'q' } as const;
    const trace: FirstWeekTrace = { id: 'a:q', at: '2026-12-14T04:00:00Z', title: '速度', outcome: 'partial',
      conceptId: 'c', source, minutes: 7 };
    const arc = (record: FirstWeekTrace) => projectFirstWeekArc({ ...clock, accountAgeDays: 1, traces: [record] });
    const [review] = projectPendingCorrectionCandidates([{ paperId: 'p', paperRev: 1, attemptId: 'a', attemptRev: 1,
      submittedAt: trace.at, title: '速度练习', items: [{ itemId: 'q', outcome: 'partial', corrected: false, source: 'attempt', evidenceRef: 'a@1' }] }]);
    const concept = mk('concept:c@1', 'review', 6, { title: '速度', linkedQuestionCount: 2, open: { kind: 'activity', id: 'c', rev: 1 } });
    const other = mk('concept:d@1', 'review', 5, { title: '平均速度', open: { kind: 'activity', id: 'd', rev: 1 }, information: 1 });
    const base = { ...clock, candidates: [concept, other, review!], includeBuiltinPacks: false,
      constraints: { budget_min: 15, locks: [], deadlines: [] } };
    const firstWeekArc = arc(trace);
    const items = planToday({ ...base, firstWeekArc }).items;
    expect(items.map(i => i.candidate.id)).toEqual([review!.id, other.id, concept.id]);
    expect(firstWeekArc.active && firstWeekArc.day2?.workMinutes).toBe(trace.minutes);
    expect(items[0]!.candidate.minutes).toBe(3);
    expect(items.slice(1).every(i => i.why[0] === i.candidate.reason)).toBe(true);
    const noMatch = { ...base, candidates: [other, mk('p', 'review', 3), { ...concept, open: { kind: 'pack' as const, id: 'c', rev: 1 } }] };
    for (const record of [trace, { id: 'missing', at: trace.at, title: trace.title, outcome: 'incorrect' as const }]) {
      expect(planToday({ ...noMatch, firstWeekArc: arc(record) }).items).toEqual(planToday(noMatch).items);
    }
    const conceptOnly = arc({ id: 'x', at: trace.at, title: trace.title, conceptId: 'c', outcome: 'incorrect' });
    const practice = planToday({ ...base, firstWeekArc: conceptOnly }).items[0]!;
    expect(practice.candidate.id).toBe(concept.id);
    expect(practice.candidate.minutes).toBe(concept.minutes);
    expect(conceptOnly.active && conceptOnly.day2?.workMinutes).toBeUndefined();
    expect(planToday({ ...base, firstWeekArc: arc({ ...trace, purpose: ['storage'] }) }).items).toEqual(planToday(base).items);
    const constrained = planToday({ ...base, firstWeekArc, constraints: { ...base.constraints, budget_min: 5 },
      rules: [{ kind: 'defer', until: '2026-12-16', activityId: review!.id }] });
    expect(constrained.items.map(i => i.candidate.id)).toEqual([other.id]);
    expect(constrained.items[0]?.why[0]).toBe(other.reason);
    const locked = planToday({ ...base, firstWeekArc, constraints: { ...base.constraints, locks: [review!.id] } });
    expect(locked.protectedItems).toEqual([review]);
    const win = { ...trace, id: 'win', outcome: 'correct' as const, at: '2026-12-15T01:00:00Z' };
    const later = (accountAgeDays: number, now: string) =>
      projectFirstWeekArc({ ...clock, now, accountAgeDays, traces: [trace, win] });
    expect(later(3, '2026-12-17T04:00:00Z')).toMatchObject({ day2: null, day4: { day: 4 } });
    expect(later(6, '2026-12-20T04:00:00Z')).toMatchObject({ day2: null, day7: { day: 7 } });
  });

  it('keeps balanced budgets with or without a goal and gives personal settings priority', () => {
    const settings = { now: '2026-12-14T01:00:00Z' };
    const goals = [{ id: 'g', text: '我的学习目标', status: 'active' as const }];
    const base = resolveTodayHostView(settings, [], [], []).asymmetricRecipe;
    expect(base.totalBudgetMinutes).toBe(45);
    expect(base.tracks.map(t => [t.track, t.maxMinutes])).toEqual([
      ['memory', 10], ['fluency', 15], ['construction', 15], ['context_input', 10],
    ]);
    const active = resolveTodayHostView(settings, [], goals, []).asymmetricRecipe;
    expect(active).toMatchObject({ tracks: base.tracks, totalBudgetMinutes: 45, subjectLabel: expect.stringContaining(goals[0]!.text) });
    const recipe = { ...base, recipeId: 'mine', subjectLabel: '个人配置', totalBudgetMinutes: 30 };
    expect(resolveTodayHostView(settings, [{ kind: 'recipe', recipe }], goals, []).asymmetricRecipe).toEqual(recipe);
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
});

describe('MAN-619 structured C5 signals and storm verification', () => {
  const ids = [1, 2, 3, 4, 5, 6, 7].map(n => `01KFS4AAA0000000000000000${n}`);
  const [pId, rId, cA, cB, dId, ruleId, careId] = ids as string[];
  const mkC5 = (blocks: AssembledLearnerContext['blocks']): AssembledLearnerContext => ({
    version: 1, surface: 'today', privacyProfile: 'standard', blocks, witnesses: [],
    omissions: [], staleFallbackUsed: false, watermark: [], digest: 'd', totalEstimatedTokens: 0,
  });
  const blk = (id: 'B0' | 'B2' | 'B3', items: [string, string, string][]) => ({
    id, cache: 'dynamic' as const, provenance: 'learner_declared' as const, renderedText: '', estimatedTokens: 0,
    items: items.map(([factId, text, sourceLabel]) => ({
      factId, rev: 1, text, sourceLabel, surfacesVisible: ['today' as const],
    })),
  });
  const refClaim = (refusal: Record<string, unknown>) => ({
    version: 1, category: 'refusal', authority: 'directive', action: 'remember', scope: { kind: 'general' }, refusal,
  });
  it('enforces verified B0/B2/B3 signals, stable IDs, conservative fallbacks, and MAN-73 rest days', () => {
    const prose = extractTodaySignalsFromC5(
      mkC5([blk('B2', [[pId!, '每周六彻底休息，只听不考，音频，21点截止，40分钟止损', '学习偏好']])]),
      [{ factId: pId!, rev: 1, type: 'learner.preference', data: { text: '每周六休息', tags: [], scope: {} } }],
    );
    expect(prose).toMatchObject({
      preferredFormat: null, preferRoam: false, eveningCutoffHour: null, optimalStopMinutes: null, restWeekdays: [],
    });
    const ok = extractTodaySignalsFromC5(mkC5([
      blk('B0', [[rId!, '不要推关怀暂停示例', '明确拒绝边界']]),
      blk('B2', [[pId!, '偏好', '学习偏好']]),
      blk('B3', [[ruleId!, '每周休整日：周六', '计划规则']]),
    ]), [
      { factId: rId!, rev: 1, type: 'companion.claim',
        data: refClaim({ goal: 'g', intent_key: 'k', target_ids: [cA, dId] }),
        refusal: { active: true, targetIds: [cA!, dId!], unscoped: false } },
      { factId: pId!, rev: 1, type: 'learner.preference', data: { text: '偏好', tags: [], scope: {},
        signals: { preferredFormat: 'audio', preferRoam: true, eveningCutoffHour: 21, optimalStopMinutes: 40 } } },
      { factId: ruleId!, rev: 1, type: 'plan.rule', data: { kind: 'rest_weekday', weekday: 6 } },
    ]);
    expect(ok).toMatchObject({
      carePaused: false, preferredFormat: 'audio', preferRoam: true,
      eveningCutoffHour: 21, optimalStopMinutes: 40, restWeekdays: [6],
    });
    expect(isRoamModeActive([], '2026-12-19', null, ok)).toMatchObject({ active: false, suggested: true });
    expect(planToday({
      now: '2026-12-19T08:00:00Z', timeZone: 'UTC', includeBuiltinPacks: false,
      rules: [{ kind: 'rest_weekday', weekday: 6 }], candidates: [mk(cB!, 'review', 10)],
      constraints: { budget_min: 30, locks: [], deadlines: [] },
    })).toMatchObject({ resting: true, budgetMinutes: 0 });
    const [candA, candB] = [cA!, cB!].map(id => mk(id, 'review', 10, { title: '同名', topic: '物理', conceptIds: [id] }));
    const scope = ok.refusalScope!;
    expect([candA!, candB!, mk('x', 'review', 10, { disciplineIds: [dId!] })].map(c => matchesC5Refusal(c, scope)))
      .toEqual([true, false, true]);
    const legacy = extractTodaySignalsFromC5(
      mkC5([blk('B0', [[rId!, '不要推物理', '明确拒绝边界'], [careId!, '歇会儿', '关怀暂停']])]),
      [
        { factId: rId!, rev: 1, type: 'companion.claim', data: refClaim({ goal: '不要推物理', intent_key: 'skip' }) },
        { factId: careId!, rev: 1, type: 'companion.carePause', data: { reason: '歇会儿' } },
      ],
    );
    expect(legacy).toMatchObject({ carePaused: true, refusalScope: { unscoped: true } });
    const kept = filterCandidatesByC5Refusals([{ ...candB!, state: 'in-progress' }, candA!], legacy);
    expect(kept.map(c => c.id)).toEqual([cB]);
  });
  it('rejects ambiguous storm inputs and commits only verified explicit ranges', () => {
    const base = {
      appliesToLearner: true, severity: 'overload', date: '2026-12-18', until: '2026-12-18', sentence: '作业多',
    };
    for (const [bad, field] of [
      [{ ...base, severity: undefined, sentence: '本周没有缺课' }, 'severity'],
      [{ ...base, appliesToLearner: false, severity: 'missed_class', sentence: '同桌请假' }, 'appliesToLearner'],
      [{ ...base, date: undefined }, 'date'], [{ ...base, until: undefined }, 'until'],
      [{ ...base, date: '2026-12-20', until: '2026-12-18' }, 'until'], [{ ...base, note: '冲突说明' }, 'sentence'],
    ] as const) expect(() => parseStormDeclaration(bad)).toThrow(expect.objectContaining({ field }));
    expect(StormDeclarationError).toBeDefined();
    expect(parseStormDeclaration({ ...base, sentence: '本周缺课三天但只是今天作业多' }).rule)
      .toMatchObject({ kind: 'storm', severity: 'overload', date: '2026-12-18', until: '2026-12-18' });
    expect(parseStormDeclaration({ ...base, severity: 'missed_class', until: '2026-12-20', sentence: '跨日补课' }).rule)
      .toMatchObject({ kind: 'storm', severity: 'missed_class', date: '2026-12-18', until: '2026-12-20' });
  });
});
