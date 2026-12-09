import { expect, it } from 'vitest';
import type { PlanRule } from './views/rules.ts';
import { planToday, type PlanCandidate } from './views/today.ts';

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
