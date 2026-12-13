import { describe, expect, it } from 'vitest';
import { planToday } from './derivers/today/schedule.ts';
import type { RollingLoadProjection } from './views/rolling-load.ts';
import type { PlanCandidate, TodayInput } from './views/today.ts';

const review: PlanCandidate = {
  id: 'light-review', title: '稳手感轻复盘', topic: '力学', kind: 'review', minutes: 12, input: 'tap',
  open: { kind: 'material', id: 'm1', rev: 1 }, reason: '轻复盘', evidence: ['m1@1'],
  durationBasis: '十二分钟', delayImpact: '可顺延', retention: 0.8,
};
const oldConfident: PlanCandidate = {
  id: 'old-confident', title: '高把握旧题', topic: '力学', kind: 'review', minutes: 10, input: 'tap',
  open: { kind: 'activity', id: 'a1', rev: 1 }, reason: '旧题巩固', evidence: ['a1@1'],
  durationBasis: '十分钟', delayImpact: '可顺延', retention: 0.85,
};
const newHardDrill: PlanCandidate = {
  id: 'new-hard', title: '新难题挑战', topic: '电磁', kind: 'probe', minutes: 25, input: 'write',
  open: { kind: 'activity', id: 'a2', rev: 1 }, reason: '新内容', evidence: ['a2@1'],
  durationBasis: '二十五分钟', delayImpact: '可顺延',
};
const longLesson: PlanCandidate = {
  id: 'long-lesson', title: '长课堂', topic: '电磁', kind: 'lesson', minutes: 45, input: 'write',
  open: { kind: 'material', id: 'm2', rev: 1 }, reason: '长课堂', evidence: ['m2@1'],
  durationBasis: '四十五分钟', delayImpact: '可顺延',
};
const timedExam: PlanCandidate = {
  id: 'timed-exam', title: '限时模拟', topic: '力学', kind: 'exam', minutes: 30, input: 'write',
  open: { kind: 'activity', id: 'a3', rev: 1 }, reason: '限时', evidence: ['a3@1'],
  durationBasis: '三十分钟', delayImpact: '可顺延',
};

function compressedProjection(override = false): RollingLoadProjection {
  return {
    methodVersion: 'plan/rolling-load-signal@1',
    state: override ? 'steady' : 'compressed',
    hits: [
      { kind: 'late_night_streak', detail: '连续 3 天深夜打开' },
      { kind: 'school_volume_surge', detail: '卷量 2 倍' },
    ],
    compressed: !override,
    overrideActive: override,
    headline: '这几天节奏有点紧，今天先轻一点，稳住手感就好。',
    resumeLabel: override ? null : '按正常强度来',
    rampUp: null,
  };
}

function input(rollingLoad: RollingLoadProjection | null): TodayInput {
  return {
    now: '2026-12-09T14:00:00Z', timeZone: 'Asia/Shanghai',
    candidates: [review, oldConfident, newHardDrill, longLesson, timedExam],
    constraints: { budget_min: null, deadlines: [], locks: [] },
    rules: [{ kind: 'daily_budget', minutes: 120 }],
    ...(rollingLoad ? { rollingLoad } : {}),
  };
}

describe('MAN-100 planToday · 轻托日执行（compressed）', () => {
  it('compressed 时暂缓新难题、长课堂、限时模拟，只保留轻复盘与旧题，且预算封顶 30 分钟', () => {
    const result = planToday(input(compressedProjection()));
    const scheduledIds = result.items.map(i => i.candidate.id);
    expect(scheduledIds).not.toContain('new-hard');
    expect(scheduledIds).not.toContain('long-lesson');
    expect(scheduledIds).not.toContain('timed-exam');
    expect(result.shortlist).not.toContain('new-hard');
    expect(result.shortlist).not.toContain('long-lesson');
    expect(result.budgetMinutes).toBeLessThanOrEqual(30);
    // 最多 2 项（轻复盘 + 旧题）
    expect(result.items.length).toBeLessThanOrEqual(2);
  });

  it('compressed 时所有入选条目 minutes ≤ 15', () => {
    const result = planToday(input(compressedProjection()));
    for (const item of result.items) expect(item.candidate.minutes).toBeLessThanOrEqual(15);
  });

  it('本人选择按正常强度来（overrideActive）后恢复正常强度', () => {
    const result = planToday(input(compressedProjection(true)));
    const scheduledIds = [...result.items.map(i => i.candidate.id), ...result.shortlist];
    // 恢复后新难题/长课堂重新进入候选
    expect(scheduledIds).toContain('new-hard');
    expect(result.budgetMinutes).toBeGreaterThan(30);
  });

  it('无 rollingLoad（steady）时行为不变', () => {
    const result = planToday(input(null));
    expect(result.shortlist).toContain('new-hard');
    expect(result.shortlist).toContain('long-lesson');
  });
});
