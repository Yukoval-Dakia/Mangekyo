import { expect, it } from 'vitest';
import { resolveCampaignState } from './campaign-and-micro.ts';
import { deriveExamTaper } from './exam-taper.ts';
import type { PlanRule } from './rules.ts';
import { planToday } from '../derivers/today/schedule.ts';
import type { PlanCandidate } from './today.ts';
import { applyMicroFilter, collectTrackCompletionFromFact, resolveTodayHostView } from './today-extras.ts';

const clock = { now: '2026-12-10T15:00:00Z', timeZone: 'Asia/Tokyo' };
const exam = (date: string, title: string, scope: string[] = [title]): PlanRule =>
  ({ kind: 'exam', date, title, scope, weights: [] });
const today = (rules: PlanRule[]) => planToday({
  ...clock, rules, candidates: [], includeBuiltinPacks: false, constraints: { budget_min: null, locks: [], deadlines: [] },
});

it('保留同日考试的录入顺序，取首场待考和末场已考，合并同日范围时按首次出现去重', () => {
  const rules = [
    exam('2026-12-12', 'Z', ['光学', '力学']), exam('2026-12-10', '一'),
    exam('2026-12-12', 'A', ['力学', '电场']), exam('2026-12-10', '二'),
  ];
  const result = today(rules);
  expect(result.examSchedule.entries.map(e => e.title)).toEqual(['一', '二', 'Z', 'A']);
  expect(result.examSchedule.next).toMatchObject({ title: 'Z', daysToExam: 1 });
  expect(result.examSchedule.recent).toMatchObject({ title: '二', daysSinceExam: 1 });
  expect(result.examTaper).toMatchObject({ stage: 'quiet', title: null });
  expect(deriveExamTaper(rules, result.day)?.scope).toEqual(['光学', '力学', '电场']);
  expect(deriveExamTaper([...rules, exam('2026-12-12', '不限', [])], result.day)?.scope).toEqual([]);
});

it('远期下场考试保留今天的考后恢复，但不会让冲刺状态进入减压，已存冲刺仍优先', () => {
  const rules = [exam('2026-12-10', '已考'), exam('2026-12-26', '待考')];
  expect(today(rules).campaign).toBe('recovery');
  expect(resolveCampaignState({ ...clock, rules })).toMatchObject({ phase: 'steady', daysToExam: 15, daysSinceExam: 1 });
  rules.push({ kind: 'campaign', campaign: 'sprint' });
  expect(today(rules).campaign).toBe('sprint');
  expect(resolveCampaignState({ ...clock, rules })).toMatchObject({ phase: 'sprint', source: 'rule' });
});

it('目标和截止日同日按来源优先级及引用顺序选取，保留自定义窗口和人工覆盖', () => {
  const settings = {
    ...clock, goals: [{ id: 'g', status: 'active' as const, text: '2026-12-15' }],
    deadlines: ['z', 'a'].map(ref => ({ ref, at: '2026-12-14T15:00:00Z' })),
    sprintWindowDays: 2,
  };
  expect(resolveCampaignState(settings)).toMatchObject({ phase: 'steady', activeExamRef: 'a', daysToExam: 4 });
  expect(resolveCampaignState({ ...settings, rules: [exam('2026-12-15', '考')] }).activeExamRef).toBe('exam:2026-12-15');
  expect(resolveCampaignState({ ...settings, manualOverride: 'recovery' })).toMatchObject({ phase: 'decompress', source: 'manual' });
});

it('热身锁缺少打开凭据时不能放行，受保护项按输入顺序排在普通项前', () => {
  const rules: PlanRule[] = [{
    kind: 'lock', date: '2026-12-11', activityId: 'missing',
    warmup: { timeZone: clock.timeZone, open: { kind: 'activity', id: 'missing', rev: 1 } },
  }];
  const view = resolveTodayHostView({ ...clock, mode: 'one-hand' }, rules, [], []);
  const kept = applyMicroFilter([
    { id: 'eligible', minutes: 2, input: 'tap' },
    { id: 'missing', minutes: 1, input: 'write' },
    { id: 'busy', minutes: 30, state: 'in-progress' },
    { id: 'done', minutes: 30, state: 'completed', date: '2026-12-11' },
  ], view, rules);
  expect(kept.map(i => i.id)).toEqual(['busy', 'done', 'eligible']);
});

it('微练记录以标记日期入轨，解析失败才回落到离线包提交日', () => {
  const record = { day: '2026-12-09', kind: 'fault_microcard', taskId: 'drip:a:b', outcome: 'correct' };
  const track = {};
  const fact = { text: '[micro-drill:v1] ' + JSON.stringify(record), submittedAt: clock.now, offlinePack: { id: 'unknown' } };
  collectTrackCompletionFromFact(track, 'activity.studyRecord', fact, () => '2026-12-11');
  expect(track).toEqual({ memory: '2026-12-09' });
  collectTrackCompletionFromFact(track, 'activity.studyRecord', { ...fact, text: '无标记' }, () => '2026-12-11');
  expect(track).toEqual({ memory: '2026-12-09', fluency: '2026-12-11' });
});

it('无时长桶时只过滤单手输入和考后重任务，保留原顺序及交由计划校验的无效时长', () => {
  const view = resolveTodayHostView(
    { ...clock, mode: 'one-hand', duration: '5min' }, [exam('2026-12-10', '期末')], [], [],
  );
  expect(view.filter?.bucket).toBeUndefined();
  const kept = applyMicroFilter([
    { id: 'invalid', minutes: 0, input: 'tap' },
    { id: 'long', minutes: 21, kind: 'lesson', input: 'tap' },
    { id: 'write', minutes: 1, input: 'write' },
    { id: 'voice', minutes: 6, input: 'voice' },
  ], view);
  expect(kept.map(item => item.id)).toEqual(['invalid', 'voice']);
});

it('同主题作业逐笔占时，按最近期限让位，逾期或暂停目标不能放行', () => {
  const review: PlanCandidate = {
    id: 'a', title: '速度', topic: '力学', kind: 'review', minutes: 3, input: 'tap', durationBasis: '估算',
    open: { kind: 'activity', id: 'a', rev: 1 }, reason: '错题', evidence: ['e'], delayImpact: '', goalId: 'goal',
  };
  const rules: PlanRule[] = [
    { kind: 'schoolwork', date: '2026-12-14', topic: '力学', minutes: 60 },
    { kind: 'schoolwork', date: '2026-12-11', topic: '力学', minutes: 7 },
    { kind: 'schoolwork', date: '2026-12-11', topic: '力学', minutes: 5 },
    { kind: 'progress', topic: '力学', stage: 'preview' },
  ];
  const run = (withDeadline: boolean, status: 'active' | 'paused' = 'active') => planToday({
    ...clock, rules, candidates: [review], includeBuiltinPacks: false,
    goal: { id: 'goal', text: '复习', status },
    constraints: {
      budget_min: 15, locks: [],
      deadlines: [
        { ref: 'a', at: '2026-12-10T14:59:59Z' },
        { ref: 'goal', at: '2026-12-15T00:00:00Z' },
        ...(withDeadline ? [{ ref: 'goal', at: '2026-12-10T15:00:00Z' }] : []),
        { ref: '力学', at: '2026-12-12T00:00:00Z' },
      ],
    },
  });
  expect(run(false)).toMatchObject({ schoolMinutes: 12, items: [], tradeoffs: [{ activityId: 'a' }] });
  expect(run(true)).toMatchObject({
    schoolMinutes: 12, tradeoffs: [],
    items: [{ why: ['错题', '对应当前学习目标。', '衔接当前校内进度或本人预习安排。', '对应期限在七天内。'] }],
  });
  expect(run(true, 'paused')).toMatchObject({ activeGoal: null, items: [], shortlist: [] });
});
