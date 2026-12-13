import { expect, it } from 'vitest';
import { deriveExamTaper, examTaperReviewTopics, stableExamAssetTopics } from './views/exam-taper.ts';
import { filterCandidatesByC5Refusals, type TodayC5Signals } from './views/today-c5-signals.ts';
import type { PlanRule } from './views/rules.ts';
import { planToday } from './derivers/today/schedule.ts';
import type { PlanCandidate } from './views/today.ts';

const aid: PlanCandidate = {
  id: 'old-aid', title: '回看漏项', topic: '物理', kind: 'review', minutes: 3, input: 'tap',
  open: { kind: 'material', id: 'old', rev: 1 }, reason: '上次遗漏', evidence: ['old@1'],
  durationBasis: '三分钟', delayImpact: '遗漏会再次出现', examPrep: { kind: 'first-aid' },
};
const novel: PlanCandidate = { ...aid, id: 'new-drill', kind: 'probe', examPrep: { kind: 'timed' } };
const inProgress: PlanCandidate = { ...novel, id: 'ongoing', state: 'in-progress' };
const stable: PlanCandidate = { ...aid, id: 'stable', topic: '力学', retention: 0.91 };
const rules: PlanRule[] = [
  { kind: 'exam', date: '2026-12-08', title: '选考', scope: ['物理', '力学'], weights: [] },
  { kind: 'lock', date: '2026-12-05', activityId: novel.id },
  { kind: 'lock', date: '2026-12-07', activityId: novel.id },
  { kind: 'defer', activityId: novel.id, until: '2026-12-08' },
  { kind: 'schoolwork', date: '2026-12-08', minutes: 60, topic: '校内任务' },
];
const plan = (now: string) => planToday({
  now, timeZone: 'Asia/Shanghai', rules, candidates: [aid, novel, stable, inProgress],
  lastOpenedAt: '2026-11-01T08:00:00Z',
  constraints: { budget_min: null, deadlines: [], locks: [] },
});

it('only offers witnessed old review at T-72, even after a long break and with a new drill locked', () => {
  const result = plan('2026-12-04T16:00:00Z');
  expect(result.examTaper?.stage).toBe('steady');
  expect(result.shortlist.sort()).toEqual(['old-aid', 'stable']);
  expect(result.protectedItems.map(item => item.id)).toEqual([novel.id, inProgress.id]);
  expect(result.conflicts[0]?.constraints).toContain(novel.id);
});

it('at T-24 preserves protected work and only offers stable topics', () => {
  const result = plan('2026-12-06T16:00:00Z');
  expect(result.examTaper).toMatchObject({ stage: 'quiet', stableTopics: ['力学'] });
  expect([result.items, result.shortlist, result.actions]).toEqual([[], [], []]);
  expect(result.protectedItems.map(item => item.id)).toEqual([novel.id, inProgress.id]);
  expect(result.conflicts[0]?.constraints).toContain(novel.id);
});

it('exam day admits no new practice and keeps in-progress work', () => {
  expect(plan('2026-12-07T16:00:00Z')).toMatchObject({
    examTaper: { stage: 'exam_day', pocketTopics: [], stableTopics: [] },
    protectedItems: [inProgress], items: [], schoolMinutes: 0, totalMinutes: 3, actions: [],
  });
  expect(plan('2026-12-08T16:00:00Z').examTaper).toBeUndefined();
  expect(plan('2026-12-04T15:59:59Z').examTaper).toBeUndefined();
});

it('MAN-233 keeps the same ordered topics when the offline reader stops before planning', () => {
  const scope = ['电场', '折射', '全反射', '力学', '静电', '光学', '电路', '热学', '波动'];
  const pending = (topic: string, extra: Partial<PlanCandidate> = {}): PlanCandidate => ({
    ...stable, topic, title: topic, id: topic,
    pendingCorrection: { incorrectCount: 1, partialCount: 0, itemIds: ['q'], attemptId: topic, attemptRev: 1 },
    ...extra,
  });
  const signals: TodayC5Signals = {
    carePaused: false, refusedTopics: ['静电'], refusalNotices: ['今天不看静电'],
    preferredFormat: null, preferRoam: false, eveningCutoffHour: null, goalText: null,
    ruleDirectives: [], rubricTopics: [], mistakeCrystals: [], cognitionCues: [],
    optimalStopMinutes: null, fatigueDetected: false, totalEstimatedTokens: 0,
  };
  const candidates = filterCandidatesByC5Refusals([
    pending('静电'),
    pending('全反射', { refused: true }),
    pending('电场', { evidence: [] }),
    pending('核物理'),
    pending('力学'),
    pending('力学', { id: '第二份力学订正' }),
    pending('折射', { retention: 0.1 }),
    pending('热学'),
    pending('电路'),
    pending('波动'),
  ], signals);
  const localRules: PlanRule[] = [
    { kind: 'exam', date: '2026-12-08', scope, weights: [] },
    { kind: 'lock', date: '2026-12-07', activityId: '热学' },
  ];
  const today = planToday({
    now: '2026-12-06T16:00:00Z', timeZone: 'Asia/Shanghai',
    rules: localRules, candidates, c5Signals: signals,
    constraints: { budget_min: null, deadlines: [], locks: [] },
  });
  const topics = examTaperReviewTopics(deriveExamTaper(localRules, '2026-12-07')!, candidates);
  expect(today.protectedItems.map(item => item.id)).toEqual(['热学']);
  expect(topics).toEqual({ pocketTopics: ['力学', '折射', '热学'], stableTopics: ['力学', '热学', '电路'] });
  expect(today.examTaper).toMatchObject(topics);
  expect(examTaperReviewTopics(deriveExamTaper(localRules, '2026-12-08')!, candidates))
    .toEqual({ pocketTopics: [], stableTopics: [] });
});

it('MAN-233 limits fallback to witnessed solid topics in the nearest exam scope', () => {
  const quiet = deriveExamTaper(rules, '2026-12-07')!;
  const topic = { masteryLevel: 'solid', retrievability: 0.9, subject: '物理' };
  const assets = [
    { ...topic, title: '不相关', subject: '化学' },
    { ...topic, title: '缺掌握证据', masteryLevel: 'unknown' },
    { ...topic, title: '力学', subject: '综合' },
    { ...topic, title: '力学' },
    { ...topic, title: '折射' },
    { ...topic, title: '干涉' },
    { ...topic, title: '衍射' },
  ];
  expect(stableExamAssetTopics(quiet, assets)).toEqual(['力学', '折射', '干涉']);
  expect(stableExamAssetTopics(quiet, [])).toEqual([]);
  expect(stableExamAssetTopics(quiet, assets, ['力学'])).not.toContain('力学');
});
