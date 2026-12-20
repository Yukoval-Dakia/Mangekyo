import { describe, expect, it } from 'vitest';
import { projectRollingLoadSignal, type RollingLoadDay, type RollingLoadInput } from './rolling-load.ts';

const NOW = '2026-12-09T14:00:00.000Z', todayKey = '2026-12-09';
const dayBefore = (back: number) =>
  new Date(Date.parse(`${todayKey}T00:00:00Z`) - back * 86_400_000).toISOString().slice(0, 10);
const makeDay = (back: number, patch: Partial<RollingLoadDay> = {}): RollingLoadDay => ({
  day: dayBefore(back), active: false, activeMinutes: 0, lateNight: false, emptySession: false,
  schoolIngestWeight: 0, skippedItems: 0, totalItems: 0, helpEvents: 0, ...patch,
});
const project = (patch: Partial<RollingLoadInput> = {}) =>
  projectRollingLoadSignal({ now: NOW, timeZone: 'Asia/Shanghai', days: [], inactiveDays: 0, ...patch });
const lateNightStreak = (length: number) =>
  Array.from({ length }, (_, i) => makeDay(i, { active: true, activeMinutes: 40, lateNight: true, totalItems: 4 }));
const schoolSurge = (length: number, lateNight: boolean) => Array.from({ length }, (_, back) => makeDay(back, {
  active: true, activeMinutes: 40, lateNight: back < 3 && lateNight,
  schoolIngestWeight: back < 3 ? 6 : 1, totalItems: 4,
}));

describe('plan/rolling-load-signal@1 compressed（隐性慢性透支轻托日）', () => {
  it('近 7 天同时命中 ≥2 项客观信号时触发 compressed，并给出命中说明', () => {
    const result = project({ days: [...lateNightStreak(3), ...schoolSurge(9, true)] });
    expect([result, result.hits.map(h => h.kind)]).toMatchObject([
      { state: 'compressed', compressed: true, methodVersion: 'plan/rolling-load-signal@1',
        resumeLabel: '按正常强度来', headline: expect.stringContaining('轻一点') },
      expect.arrayContaining(['late_night_streak', 'school_volume_surge']),
    ]);
  });

  it('单一信号绝不误触发 compressed', () => {
    expect([project({ days: lateNightStreak(5) }), project({ days: schoolSurge(8, false) }).state])
      .toMatchObject([{ state: 'steady', compressed: false }, 'steady']);
  });

  it('本人选择按正常强度来时不再自动收轻，但保留客观信号记录', () => {
    const result = project({ days: schoolSurge(6, true), intensity: 'normal' });
    expect([result, result.hits.length >= 2])
      .toMatchObject([{ state: 'steady', compressed: false, overrideActive: true }, true]);
  });
});

describe('plan/rolling-load-signal@1 ramp_up_guard（断档后阶梯复健缓冲）', () => {
  const activeBaseline = () =>
    [5, 6, 7, 8].map(back => makeDay(back, { active: true, activeMinutes: 40, totalItems: 4 }));

  it('断档 ≥5 天后提出 ≥2.5x 日均负荷时输出 ramp_up_guard 与 3 天阶梯', () => {
    const result = project({
      days: [...activeBaseline(), makeDay(0, { active: true, activeMinutes: 120 })],
      inactiveDays: 5, proposedMinutesToday: 120,
    });
    const ramp = result.rampUp!;
    expect(ramp.surgeRatio).toBeCloseTo(3, 1);
    expect([
      result, ramp.steps.length, ramp.steps[0]!.minutesCap < ramp.steps[1]!.minutesCap,
      ramp.steps[1]!.minutesCap < ramp.steps[2]!.minutesCap,
      ramp.steps[2]!.minutesCap >= ramp.proposedMinutes, ramp.note.includes('随时可以加量'),
    ]).toMatchObject([
      { state: 'ramp_up_guard', compressed: false, headline: expect.stringContaining('阶梯') },
      3, true, true, true, true,
    ]);
  });

  it('compressed 优先于 ramp_up_guard（先收轻再谈加量）', () => {
    expect(project({ days: schoolSurge(6, true), inactiveDays: 6, proposedMinutesToday: 200 }))
      .toMatchObject({ state: 'compressed', rampUp: null });
  });
});
