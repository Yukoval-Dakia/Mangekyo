import { expect, it } from 'vitest';
import type { PlanRule } from './views/rules.ts';
import { filterMicroActivities, projectPostExamAutopsy, resolveCampaignState } from './views/campaign-and-micro.ts';
import { planToday } from './derivers/today/schedule.ts';
import { applyMicroFilter, resolveTodayHostView, resolveTomorrowWarmupPreview } from './views/today-extras.ts';
const exam: PlanRule = { kind: 'exam', date: '2026-12-01', scope: ['物理'], weights: [{ topic: '物理', weight: 100 }] };
it('resolves campaign windows and precise one-hand micro filtering', () => {
  expect(resolveCampaignState({ now: '2026-11-24T00:00:00+08:00', rules: [exam] })).toMatchObject({
    phase: 'sprint',
    source: 'deadline',
    daysToExam: 7,
  });
  expect(resolveCampaignState({ now: '2026-12-02T00:00:00+08:00', rules: [exam] }).phase).toBe('decompress');
  expect(resolveCampaignState({ now: '2026-11-24T00:00:00+08:00', rules: [exam], manualOverride: 'steady' }).source).toBe('manual');
  const filtered = filterMicroActivities(
    [
      { id: 'write', minutes: 2, input: 'write' },
      { id: 'tap', minutes: 2, input: 'tap' },
      { id: 'late', minutes: 6, input: 'tap' },
    ],
    { bucket: '3min', inputMode: 'one_hand' },
  );
  expect(filtered.admitted.map(item => item.id)).toEqual(['tap']);
  expect(filtered.filteredOut.map(item => item.reason)).toEqual(['requires_writing', 'over_duration']);
  expect(
    filterMicroActivities([{ id: 'exam', minutes: 1, input: 'tap', kind: 'exam' }], {
      bucket: '3min',
      inputMode: 'any',
      campaignPhase: 'decompress',
    }).filteredOut[0]?.reason,
  ).toBe('paused_by_decompress');
});
it('过期规则不屏蔽未来目标考试、非法时区回退 UTC、桶口径收紧且显式拦截生效', () => {
  const stale: PlanRule = { kind: 'exam', date: '2026-01-01', scope: ['物理'], weights: [{ topic: '物理', weight: 100 }] };
  expect(
    resolveCampaignState({
      now: '2026-11-24T00:00:00+08:00',
      rules: [stale],
      goals: [{ id: 'g1', text: '期末物理 2026-12-01', status: 'active' }],
    }),
  ).toMatchObject({ phase: 'sprint', daysToExam: 7 });
  expect(resolveCampaignState({ now: '2026-11-24T00:00:00+08:00', timeZone: 'Not/AZone', rules: [exam] }).daysToExam).toBe(8);
  expect(resolveCampaignState({ now: 'not-a-date', rules: [exam] }).daysToExam).toBeNull();
  const three = filterMicroActivities(
    [
      { id: 'ok3', minutes: 3, input: 'tap' },
      { id: 'min4', minutes: 4, input: 'tap' },
      { id: 'zero', minutes: 0, input: 'tap' },
      { id: 'nan', minutes: Number.NaN, input: 'tap' },
    ],
    { bucket: '3min', inputMode: 'any' },
  );
  expect([three.admitted.map(item => item.id), three.filteredOut.map(item => item.id)]).toEqual([['ok3'], ['min4', 'zero', 'nan']]);
  expect(
    filterMicroActivities(
      [
        { id: 'frag30', minutes: 30, input: 'tap' },
        { id: 'long50', minutes: 50, input: 'tap' },
      ],
      { bucket: '45min+', inputMode: 'any' },
    ).admitted.map(item => item.id),
  ).toEqual(['long50']);
  expect(
    filterMicroActivities([{ id: 'blocked', minutes: 1, input: 'tap', oneHandFriendly: false }], {
      bucket: '3min',
      inputMode: 'one_hand',
    }).filteredOut[0]?.reason,
  ).toBe('requires_writing');
  expect(
    filterMicroActivities([{ id: 'heavy', minutes: 46, input: 'tap', kind: 'lesson' }], {
      bucket: '45min+',
      inputMode: 'any',
      campaignPhase: 'decompress',
    }).filteredOut[0]?.reason,
  ).toBe('paused_by_decompress');
  expect(
    filterMicroActivities([{ id: 'light', minutes: 15, input: 'tap', kind: 'lesson' }], {
      bucket: '15min',
      inputMode: 'any',
      campaignPhase: 'decompress',
    }).admitted,
  ).toHaveLength(1);
});
it('projects tomorrowWarmup preview respecting paused state and <=3min eligibility', () => {
  const input = {
    now: '2026-11-28T10:00:00Z',
    timeZone: 'Asia/Shanghai',
    constraints: { budget_min: null, locks: [], deadlines: [] },
    candidates: [
      {
        id: 'w1',
        kind: 'review' as const,
        input: 'tap' as const,
        title: '三分钟定义域快检',
        minutes: 3,
        topic: 'math',
        priority: 90,
        open: { kind: 'activity' as const, id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 1 },
        durationBasis: 'fixed',
        reason: 'r',
        evidence: ['01ARZ3NDEKTSV4RRFFQ69G5FAV'],
        delayImpact: 'low',
      },
    ],
  };
  expect(resolveTomorrowWarmupPreview('2026-11-28T10:00:00Z', 'Asia/Shanghai', true, input).state).toBe('unavailable');
  expect(resolveTomorrowWarmupPreview('2026-11-28T10:00:00Z', 'Asia/Shanghai', false, input)).toMatchObject({
    state: 'suggested',
    day: '2026-11-29',
    activityId: 'w1',
    minutes: 3,
  });
});

it('preserves validated today warmup locks through 45min+ and one-hand micro filtering', () => {
  const open = { kind: 'activity' as const, id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 1 };
  const warmupCandidate = {
    id: 'paper@1',
    kind: 'review' as const,
    input: 'write' as const,
    title: '单题自编热身',
    minutes: 3,
    topic: 'math',
    open,
    durationBasis: '按每题约 3 分钟估算。',
    reason: '已保存自编练习',
    evidence: ['paper@1'],
    delayImpact: 'low',
  };
  const validRule: PlanRule = { kind: 'lock', date: '2026-11-29', activityId: 'paper@1', warmup: { timeZone: 'Asia/Shanghai', open } };
  const baseSettings = { now: '2026-11-29T02:00:00Z', timeZone: 'Asia/Shanghai', day: '2026-11-29' };

  const longView = resolveTodayHostView({ ...baseSettings, duration: '45min+' }, [validRule], [], []);
  const longCandidates = applyMicroFilter([warmupCandidate], longView, [validRule]);
  expect(longCandidates.map(c => c.id)).toEqual(['paper@1']);
  expect(
    planToday({
      now: baseSettings.now,
      timeZone: baseSettings.timeZone,
      duration: '45min+',
      includeBuiltinPacks: false,
      rules: [validRule],
      candidates: longCandidates,
      constraints: { budget_min: null, locks: [], deadlines: [] },
    }).warmup,
  ).toBe('paper@1');

  const oneHandView = resolveTodayHostView({ ...baseSettings, mode: 'one-hand' }, [validRule], [], []);
  const oneHandCandidates = applyMicroFilter([warmupCandidate], oneHandView, [validRule]);
  expect(oneHandCandidates.map(c => c.id)).toEqual(['paper@1']);
  expect(
    planToday({
      now: baseSettings.now,
      timeZone: baseSettings.timeZone,
      mode: 'one-hand',
      includeBuiltinPacks: false,
      rules: [validRule],
      candidates: oneHandCandidates,
      constraints: { budget_min: null, locks: [], deadlines: [] },
    }).warmup,
  ).toBe('paper@1');

  const staleOpenRule: PlanRule = {
    kind: 'lock',
    date: '2026-11-29',
    activityId: 'paper@1',
    warmup: { timeZone: 'Asia/Shanghai', open: { ...open, rev: 2 } },
  };
  const wrongZoneRule: PlanRule = { kind: 'lock', date: '2026-11-29', activityId: 'paper@1', warmup: { timeZone: 'UTC', open } };
  expect(applyMicroFilter([warmupCandidate], longView, [staleOpenRule])).toEqual([]);
  expect(applyMicroFilter([warmupCandidate], longView, [wrongZoneRule])).toEqual([]);
});

it('two-clock post-exam autopsy groups staggered returns, windows 48h from actual return, and gates exposure on consent', () => {
  const examDates = [{ date: '2026-12-01', ref: 'exam:2026-12-01' }];
  const receipts = [
    { materialId: 'm1', originalHref: '/materials/saved/m1', returnedAt: '2026-12-02T09:00:00+08:00', teachingAuthorized: false },
    { materialId: 'm2', originalHref: '/materials/saved/m2', returnedAt: '2026-12-03T15:00:00+08:00', teachingAuthorized: true },
  ];
  const corrections = [{ materialId: 'm2', title: '物理卷 · 错题订正', href: '/papers/p1?item=q1' }];
  const inWindow = projectPostExamAutopsy({ now: '2026-12-04T10:00:00+08:00', examDates, receipts, corrections });
  expect(inWindow).toMatchObject({ state: 'window', examDate: '2026-12-01', returnedCount: 2, exposure: 'consented' });
  expect(inWindow.latestReturnedAt).toBe(new Date('2026-12-03T15:00:00+08:00').toISOString());
  expect(inWindow.correction?.href).toBe('/papers/p1?item=q1');
  // save_only / no consent: zero OCR, zero grading, zero teaching exposure.
  const saveOnly = projectPostExamAutopsy({ now: '2026-12-03T10:00:00+08:00', examDates, receipts: [receipts[0]!], corrections });
  expect(saveOnly).toMatchObject({ state: 'window', exposure: 'none', correction: null });
  // 48h measured from the actual return (D+3), not the exam date: still open at exam+4d, closed after return+48h.
  const late = projectPostExamAutopsy({ now: '2026-12-06T10:00:00+08:00', examDates, receipts, corrections });
  expect(late.state).toBe('archived');
  expect(projectPostExamAutopsy({ now: '2026-12-04T10:00:00+08:00', examDates, receipts: [], corrections }).state).toBe('none');
});

it('MAN-87 自动切换考前四阶段、覆盖过期日常规则、保留休息日并按掌握度生成返学分组', () => {
  const examRule: PlanRule = {
    kind: 'exam',
    date: '2026-12-20',
    title: '期末物理',
    scope: ['物理'],
    weights: [{ topic: '物理', weight: 100 }],
  };
  const staleSteady: PlanRule = { kind: 'campaign', campaign: 'steady' };
  const satRest: PlanRule = { kind: 'rest_weekday', weekday: 6 };

  expect(resolveCampaignState({ now: '2026-12-01T08:00:00+08:00', rules: [examRule] })).toMatchObject({
    phase: 'steady',
    label: '日常稳步',
    daysToExam: 19,
  });
  expect(resolveCampaignState({ now: '2026-12-10T08:00:00+08:00', rules: [examRule] })).toMatchObject({
    phase: 'sprint',
    label: '考前聚焦',
    daysToExam: 10,
  });
  expect(resolveCampaignState({ now: '2026-12-17T08:00:00+08:00', rules: [examRule, staleSteady] })).toMatchObject({
    phase: 'sprint',
    label: '考前减量',
    daysToExam: 3,
    policy: { maxNewLoad: 'paused', suppressHeavyNewTasks: true },
  });
  expect(resolveCampaignState({ now: '2026-12-19T08:00:00+08:00', rules: [examRule, staleSteady] })).toMatchObject({
    phase: 'sprint',
    label: '考前安静夜',
    daysToExam: 1,
    policy: { maxNewLoad: 'paused', suppressHeavyNewTasks: true },
  });

  // Saturday rest_weekday yields resting=true and budgetMinutes=0 with zero todo items.
  const satPlan = planToday({
    now: '2026-12-12T09:00:00+08:00',
    timeZone: 'Asia/Shanghai',
    rules: [satRest],
    candidates: [],
    constraints: { budget_min: 60, locks: [], deadlines: [] },
  });
  expect(satPlan.resting).toBe(true);
  expect(satPlan.budgetMinutes).toBe(0);
  expect(satPlan.items).toEqual([]);

  // 9-day reentry populates likelyStillSolid & likelyFaded from masteryLevel when retrievability is null.
  const hostView = resolveTodayHostView(
    { now: '2026-12-25T09:00:00+08:00', timeZone: 'Asia/Shanghai', day: '2026-12-25', lastOpenedAt: '2026-12-16T09:00:00+08:00' },
    [],
    [],
    [
      { id: 'c1', title: '牛顿第二定律', retrievability: null, masteryLevel: 'solid' },
      { id: 'c2', title: '电磁感应', retrievability: null, masteryLevel: 'fading' },
      { id: 'c3', title: '动量守恒', retrievability: null, masteryLevel: 'unknown' },
    ],
  );
  expect(hostView.reentryPlan.triggered).toBe(true);
  expect(hostView.reentryPlan.buckets.likelyStillSolid.map(c => c.title)).toEqual(['牛顿第二定律']);
  expect(hostView.reentryPlan.buckets.likelyFaded.map(c => c.title)).toEqual(['电磁感应']);
  expect(hostView.reentryPlan.buckets.uncertainNeedsProbe.map(c => c.title)).toEqual(['动量守恒']);
});

it('MAN-132 考后减压覆盖过期冲刺规则，显式手动切换仍优先', () => {
  const pastExam: PlanRule = {
    kind: 'exam',
    date: '2026-12-20',
    title: '期末考',
    scope: ['大学物理·波动光学'],
    weights: [{ topic: '大学物理·波动光学', weight: 100 }],
  };
  const staleSprint: PlanRule = { kind: 'campaign', campaign: 'sprint' };

  expect(resolveCampaignState({ now: '2026-12-21T09:00:00+08:00', rules: [pastExam, staleSprint] })).toMatchObject({
    phase: 'decompress',
    source: 'deadline',
    daysToExam: null,
    daysSinceExam: 1,
  });
  expect(
    resolveCampaignState({ now: '2026-12-21T09:00:00+08:00', rules: [pastExam, staleSprint], manualOverride: 'sprint' }),
  ).toMatchObject({
    phase: 'sprint',
    source: 'manual',
    daysToExam: null,
    daysSinceExam: 1,
  });

  const postExamPlan = planToday({
    now: '2026-12-21T09:00:00+08:00',
    timeZone: 'Asia/Shanghai',
    rules: [pastExam, staleSprint],
    candidates: [],
    constraints: { budget_min: 60, locks: [], deadlines: [] },
  });
  expect(postExamPlan.campaign).toBe('recovery');
  expect(postExamPlan.examSchedule.recent?.scope).toEqual(['大学物理·波动光学']);
});

const savedSprint: PlanRule = { kind: 'campaign', campaign: 'sprint' };

it.each([
  [1, 'decompress', 'deadline'],
  [2, 'decompress', 'deadline'],
  [3, 'steady', 'default'],
  [6, 'steady', 'default'],
  [28, 'steady', 'default'],
] as const)('MAN-288 考后第 %i 天不会复活过期冲刺规则', (daysSinceExam, phase, source) => {
  const now = `2026-12-${String(1 + daysSinceExam).padStart(2, '0')}T09:00:00+08:00`;
  const rules = [exam, savedSprint];
  expect(resolveCampaignState({ now, rules })).toMatchObject({ phase, source, daysToExam: null, daysSinceExam });
  expect(
    planToday({
      now,
      timeZone: 'Asia/Shanghai',
      rules,
      candidates: [],
      constraints: { budget_min: 60, locks: [], deadlines: [] },
    }).campaign,
  ).toBe(phase === 'decompress' ? 'recovery' : phase);
});

it('MAN-288 下一场考试进入 14 天窗口仍冲刺，未登记任何考试时保留规则', () => {
  const now = '2026-12-07T09:00:00+08:00';
  const next = { ...exam, date: '2026-12-21' };
  for (const rules of [
    [exam, next],
    [exam, savedSprint, next],
  ]) {
    expect(resolveCampaignState({ now, rules })).toMatchObject({
      phase: 'sprint',
      daysSinceExam: 6,
      daysToExam: 14,
      activeExamDate: next.date,
    });
  }
  expect(resolveCampaignState({ now, rules: [savedSprint] })).toMatchObject({ phase: 'sprint', source: 'rule' });
});
