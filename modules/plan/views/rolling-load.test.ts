import { describe, expect, it } from 'vitest';
import { projectRollingLoadSignal, type RollingLoadDay, type RollingLoadInput } from './rolling-load.ts';

const NOW = '2026-12-09T14:00:00.000Z';
function activeDay(back: number, patch: Partial<RollingLoadDay> = {}): RollingLoadDay {
  return {
    day: new Date(Date.parse(NOW) - back * 86_400_000).toISOString().slice(0, 10),
    active: true,
    activeMinutes: 40,
    lateNight: false,
    emptySession: false,
    schoolIngestWeight: 0,
    skippedItems: 0,
    totalItems: 4,
    helpEvents: 0,
    ...patch,
  };
}

function signal(days: RollingLoadDay[], patch: Partial<RollingLoadInput> = {}) {
  return projectRollingLoadSignal({ now: NOW, timeZone: 'Asia/Shanghai', days, inactiveDays: 0, ...patch });
}

function week(lateNight: boolean, surge: boolean) {
  return Array.from({ length: 9 }, (_, back) => activeDay(back, {
    lateNight: back < 3 && lateNight,
    schoolIngestWeight: surge && back < 3 ? 6 : 1,
  }));
}

describe('plan/rolling-load-signal@1 compressed（隐性慢性透支轻托日）', () => {
  it('只在深夜连学与校内负荷激增同时命中时收轻', () => {
    for (const days of [week(true, false), week(false, true)]) {
      expect(signal(days)).toMatchObject({ state: 'steady', compressed: false });
    }
    const result = signal(week(true, true));
    expect(result).toMatchObject({ state: 'compressed', compressed: true });
    expect(result.hits.map(h => h.kind)).toEqual(expect.arrayContaining(['late_night_streak', 'school_volume_surge']));
  });

  it('本人选择按正常强度来时不再自动收轻，但保留客观信号记录', () => {
    const result = signal(week(true, true), { intensity: 'normal' });
    expect(result).toMatchObject({ state: 'steady', compressed: false, overrideActive: true });
    expect(result.hits.length).toBeGreaterThanOrEqual(2);
  });
});

describe('plan/rolling-load-signal@1 ramp_up_guard（断档后阶梯复健缓冲）', () => {
  it('断档 ≥5 天后提出 ≥2.5x 日均负荷时输出 ramp_up_guard 与 3 天阶梯', () => {
    const days = [5, 6, 7, 8].map(back => activeDay(back));
    days.push(activeDay(0, { activeMinutes: 120, totalItems: 0 }));
    const result = signal(days, { inactiveDays: 5, proposedMinutesToday: 120 });
    expect(result).toMatchObject({ state: 'ramp_up_guard', compressed: false });
    const ramp = result.rampUp!;
    expect(ramp.surgeRatio).toBeCloseTo(3, 1);
    expect(ramp.steps).toHaveLength(3);
    expect(ramp.steps[0]!.minutesCap).toBeLessThan(ramp.steps[1]!.minutesCap);
    expect(ramp.steps[1]!.minutesCap).toBeLessThan(ramp.steps[2]!.minutesCap);
    expect(ramp.steps[2]!.minutesCap).toBeGreaterThanOrEqual(ramp.proposedMinutes);
  });

  it('compressed 优先于 ramp_up_guard（先收轻再谈加量）', () => {
    const result = signal(week(true, true), { inactiveDays: 6, proposedMinutesToday: 200 });
    expect(result).toMatchObject({ state: 'compressed', rampUp: null });
  });
});
