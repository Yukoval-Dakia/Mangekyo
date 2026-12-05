import { expect, it } from 'vitest';
import type { PlanRule } from './rules.ts';
import { filterMicroActivities, projectPostExamAutopsy, resolveCampaignState } from './campaign-and-micro.ts';
import { planToday } from './today.ts';
import { applyMicroFilter, resolveTodayHostView, resolveTomorrowWarmupPreview } from './today-host-extras.ts';
const exam: PlanRule = { kind: 'exam', date: '2026-12-01', scope: ['物理'], weights: [{ topic: '物理', weight: 100 }] };
it('resolves campaign windows and precise one-hand micro filtering', () => {
  expect(resolveCampaignState({ now: '2026-11-24T00:00:00+08:00', rules: [exam] })).toMatchObject({ phase: 'sprint', source: 'deadline', daysToExam: 7 });
  expect(resolveCampaignState({ now: '2026-12-02T00:00:00+08:00', rules: [exam] }).phase).toBe('decompress');
  expect(resolveCampaignState({ now: '2026-11-24T00:00:00+08:00', rules: [exam], manualOverride: 'steady' }).source).toBe('manual');
  const filtered = filterMicroActivities([{ id: 'write', minutes: 2, input: 'write' }, { id: 'tap', minutes: 2, input: 'tap' }, { id: 'late', minutes: 6, input: 'tap' }], { bucket: '3min', inputMode: 'one_hand' });
  expect(filtered.admitted.map((item) => item.id)).toEqual(['tap']);
  expect(filtered.filteredOut.map((item) => item.reason)).toEqual(['requires_writing', 'over_duration']);
  expect(filterMicroActivities([{ id: 'exam', minutes: 1, input: 'tap', kind: 'exam' }], { bucket: '3min', inputMode: 'any', campaignPhase: 'decompress' }).filteredOut[0]?.reason).toBe('paused_by_decompress'); });
it('过期规则不屏蔽未来目标考试、非法时区回退 UTC、桶口径收紧且显式拦截生效', () => { const stale: PlanRule = { kind: 'exam', date: '2026-01-01', scope: ['物理'], weights: [{ topic: '物理', weight: 100 }] }; expect(resolveCampaignState({ now: '2026-11-24T00:00:00+08:00', rules: [stale], goals: [{ id: 'g1', text: '期末物理 2026-12-01', status: 'active' }] })).toMatchObject({ phase: 'sprint', daysToExam: 7 }); expect(resolveCampaignState({ now: '2026-11-24T00:00:00+08:00', timeZone: 'Not/AZone', rules: [exam] }).daysToExam).toBe(8); expect(resolveCampaignState({ now: 'not-a-date', rules: [exam] }).daysToExam).toBeNull(); const three = filterMicroActivities([{ id: 'ok3', minutes: 3, input: 'tap' }, { id: 'min4', minutes: 4, input: 'tap' }, { id: 'zero', minutes: 0, input: 'tap' }, { id: 'nan', minutes: Number.NaN, input: 'tap' }], { bucket: '3min', inputMode: 'any' }); expect([three.admitted.map((item) => item.id), three.filteredOut.map((item) => item.id)]).toEqual([['ok3'], ['min4', 'zero', 'nan']]); expect(filterMicroActivities([{ id: 'frag30', minutes: 30, input: 'tap' }, { id: 'long50', minutes: 50, input: 'tap' }], { bucket: '45min+', inputMode: 'any' }).admitted.map((item) => item.id)).toEqual(['long50']); expect(filterMicroActivities([{ id: 'blocked', minutes: 1, input: 'tap', oneHandFriendly: false }], { bucket: '3min', inputMode: 'one_hand' }).filteredOut[0]?.reason).toBe('requires_writing'); expect(filterMicroActivities([{ id: 'heavy', minutes: 46, input: 'tap', kind: 'lesson' }], { bucket: '45min+', inputMode: 'any', campaignPhase: 'decompress' }).filteredOut[0]?.reason).toBe('paused_by_decompress'); expect(filterMicroActivities([{ id: 'light', minutes: 15, input: 'tap', kind: 'lesson' }], { bucket: '15min', inputMode: 'any', campaignPhase: 'decompress' }).admitted).toHaveLength(1); });
it('projects tomorrowWarmup preview respecting paused state and <=3min eligibility', () => {
  const input = { now: '2026-11-28T10:00:00Z', timeZone: 'Asia/Shanghai', constraints: { budget_min: null, locks: [], deadlines: [] }, candidates: [{ id: 'w1', kind: 'review' as const, input: 'tap' as const, title: '三分钟定义域快检', minutes: 3, topic: 'math', priority: 90, open: { kind: 'activity' as const, id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 1 }, durationBasis: 'fixed', reason: 'r', evidence: ['01ARZ3NDEKTSV4RRFFQ69G5FAV'], delayImpact: 'low' }] };
  expect(resolveTomorrowWarmupPreview('2026-11-28T10:00:00Z', 'Asia/Shanghai', true, input).state).toBe('unavailable');
  expect(resolveTomorrowWarmupPreview('2026-11-28T10:00:00Z', 'Asia/Shanghai', false, input)).toMatchObject({ state: 'suggested', day: '2026-11-29', activityId: 'w1', minutes: 3 });
});

it('preserves validated today warmup locks through 45min+ and one-hand micro filtering', () => {
  const open = { kind: 'activity' as const, id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 1 };
  const warmupCandidate={id:'paper@1',kind:'review'as const,input:'write'as const,title:'单题自编热身',minutes:3,topic:'math',open,durationBasis:'按每题约 3 分钟估算。',reason:'已保存自编练习',evidence:['paper@1'],delayImpact:'low',};
  const validRule:PlanRule={kind:'lock',date:'2026-11-29',activityId:'paper@1',warmup:{timeZone:'Asia/Shanghai',open},};
  const baseSettings = { now: '2026-11-29T02:00:00Z', timeZone: 'Asia/Shanghai', day: '2026-11-29' };

  const longView = resolveTodayHostView({ ...baseSettings, duration: '45min+' }, [validRule], [], []);
  const longCandidates = applyMicroFilter([warmupCandidate], longView, [validRule]);
  expect(longCandidates.map(c => c.id)).toEqual(['paper@1']);
  expect(planToday({now:baseSettings.now,timeZone:baseSettings.timeZone,duration:'45min+',includeBuiltinPacks:false,rules:[validRule],candidates:longCandidates,constraints:{budget_min:null,locks:[],deadlines:[]},}).warmup).toBe('paper@1');

  const oneHandView = resolveTodayHostView({ ...baseSettings, mode: 'one-hand' }, [validRule], [], []);
  const oneHandCandidates = applyMicroFilter([warmupCandidate], oneHandView, [validRule]);
  expect(oneHandCandidates.map(c => c.id)).toEqual(['paper@1']);
  expect(planToday({now:baseSettings.now,timeZone:baseSettings.timeZone,mode:'one-hand',includeBuiltinPacks:false,rules:[validRule],candidates:oneHandCandidates,constraints:{budget_min:null,locks:[],deadlines:[]},}).warmup).toBe('paper@1');

  const staleOpenRule:PlanRule={kind:'lock',date:'2026-11-29',activityId:'paper@1',warmup:{timeZone:'Asia/Shanghai',open:{...open,rev:2}},};
  const wrongZoneRule:PlanRule={kind:'lock',date:'2026-11-29',activityId:'paper@1',warmup:{timeZone:'UTC',open},};
  expect(applyMicroFilter([warmupCandidate], longView, [staleOpenRule])).toEqual([]);
  expect(applyMicroFilter([warmupCandidate], longView, [wrongZoneRule])).toEqual([]);
});

it('two-clock post-exam autopsy groups staggered returns, windows 48h from actual return, and gates exposure on consent', () => {
  const examDates = [{ date: '2026-12-01', ref: 'exam:2026-12-01' }];
  const receipts = [
    { materialId: 'm1', returnedAt: '2026-12-02T09:00:00+08:00', teachingAuthorized: false },
    { materialId: 'm2', returnedAt: '2026-12-03T15:00:00+08:00', teachingAuthorized: true },
  ];
  const correction = { id: 'correction:p@1', title: '物理卷 · 错题订正', minutes: 6, open: { kind: 'activity', id: 'p1', rev: 1 } };
  const inWindow = projectPostExamAutopsy({ now: '2026-12-04T10:00:00+08:00', examDates, receipts, approvedCorrection: correction });
  expect(inWindow).toMatchObject({ state: 'window', examDate: '2026-12-01', returnedCount: 2, exposure: 'consented' });
  expect(inWindow.latestReturnedAt).toBe(new Date('2026-12-03T15:00:00+08:00').toISOString());
  expect(inWindow.correction?.id).toBe('correction:p@1');
  // save_only / no consent: zero OCR, zero grading, zero teaching exposure.
  const saveOnly = projectPostExamAutopsy({ now: '2026-12-03T10:00:00+08:00', examDates, receipts: [receipts[0]!], approvedCorrection: correction });
  expect(saveOnly).toMatchObject({ state: 'window', exposure: 'none', correction: null });
  // 48h measured from the actual return (D+3), not the exam date: still open at exam+4d, closed after return+48h.
  const late = projectPostExamAutopsy({ now: '2026-12-06T10:00:00+08:00', examDates, receipts, approvedCorrection: correction });
  expect(late.state).toBe('archived');
  expect(projectPostExamAutopsy({ now: '2026-12-04T10:00:00+08:00', examDates, receipts: [], approvedCorrection: correction }).state).toBe('none');
});
