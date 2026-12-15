import { describe, expect, it } from 'vitest';
import { projectRollingLoadSignal, type RollingLoadDay, type RollingLoadInput } from './rolling-load.ts';

const NOW = '2026-12-09T14:00:00.000Z';
const ZONE = 'Asia/Shanghai';
const todayKey = '2026-12-09';

function emptyDay(day: string, patch: Partial<RollingLoadDay> = {}): RollingLoadDay {
  return {
    day,
    active: false,
    activeMinutes: 0,
    lateNight: false,
    emptySession: false,
    schoolIngestWeight: 0,
    skippedItems: 0,
    totalItems: 0,
    helpEvents: 0,
    ...patch,
  };
}

function dayBefore(baseDay: string, back: number): string {
  return new Date(Date.parse(`${baseDay}T00:00:00Z`) - back * 86_400_000).toISOString().slice(0, 10);
}

function input(patch: Partial<RollingLoadInput> = {}): RollingLoadInput {
  return { now: NOW, timeZone: ZONE, days: [], inactiveDays: 0, ...patch };
}

function lateNightStreak(length: number): RollingLoadDay[] {
  return Array.from({ length }, (_, i) =>
    emptyDay(dayBefore(todayKey, i), { active: true, activeMinutes: 40, lateNight: true, totalItems: 4, skippedItems: 0 }),
  );
}

function schoolSurge(length: number, lateNight: boolean): RollingLoadDay[] {
  // 近 3 天校内卷入量远高于此前基线
  return Array.from({ length }, (_, back) =>
    emptyDay(dayBefore(todayKey, back), {
      active: true,
      activeMinutes: 40,
      lateNight: back < 3 && lateNight,
      schoolIngestWeight: back < 3 ? 6 : 1,
      totalItems: 4,
    }),
  );
}

describe('plan/rolling-load-signal@1 compressed（隐性慢性透支轻托日）', () => {
  it('近 7 天同时命中 ≥2 项客观信号时触发 compressed，并给出命中说明', () => {
    const days = [...lateNightStreak(3), ...schoolSurge(9, true)];
    const result = projectRollingLoadSignal(input({ days }));
    expect(result.state).toBe('compressed');
    expect(result.compressed).toBe(true);
    expect(result.methodVersion).toBe('plan/rolling-load-signal@1');
    const kinds = result.hits.map(h => h.kind);
    expect(kinds).toContain('late_night_streak');
    expect(kinds).toContain('school_volume_surge');
    expect(result.resumeLabel).toBe('按正常强度来');
    expect(result.headline).toContain('轻一点');
  });

  it('单一信号绝不误触发 compressed', () => {
    const onlyLateNight = projectRollingLoadSignal(input({ days: lateNightStreak(5) }));
    expect(onlyLateNight.state).toBe('steady');
    expect(onlyLateNight.compressed).toBe(false);

    const onlySchoolSurge = projectRollingLoadSignal(input({ days: schoolSurge(8, false) }));
    expect(onlySchoolSurge.state).toBe('steady');
  });

  it('本人选择按正常强度来时不再自动收轻，但保留客观信号记录', () => {
    const days = schoolSurge(6, true);
    const result = projectRollingLoadSignal(input({ days, intensity: 'normal' }));
    expect(result.state).toBe('steady');
    expect(result.compressed).toBe(false);
    expect(result.overrideActive).toBe(true);
    expect(result.hits.length).toBeGreaterThanOrEqual(2);
  });
});

describe('plan/rolling-load-signal@1 ramp_up_guard（断档后阶梯复健缓冲）', () => {
  function activeBaseline(): RollingLoadDay[] {
    // 14 天窗口内 4 个活跃日、日均 40 分钟，之后断档
    return [5, 6, 7, 8].map(back =>
      emptyDay(dayBefore(todayKey, back), { active: true, activeMinutes: 40, totalItems: 4 }),
    );
  }

  it('断档 ≥5 天后提出 ≥2.5x 日均负荷时输出 ramp_up_guard 与 3 天阶梯', () => {
    const result = projectRollingLoadSignal(
      input({
        days: [...activeBaseline(), emptyDay(todayKey, { active: true, activeMinutes: 120 })],
        inactiveDays: 5, proposedMinutesToday: 120,
      }),
    );
    expect(result.state).toBe('ramp_up_guard');
    expect(result.compressed).toBe(false);
    const ramp = result.rampUp!;
    expect(ramp.surgeRatio).toBeCloseTo(3, 1);
    expect(ramp.steps).toHaveLength(3);
    expect(ramp.steps[0]!.minutesCap).toBeLessThan(ramp.steps[1]!.minutesCap);
    expect(ramp.steps[1]!.minutesCap).toBeLessThan(ramp.steps[2]!.minutesCap);
    expect(ramp.steps[2]!.minutesCap).toBeGreaterThanOrEqual(ramp.proposedMinutes);
    expect(ramp.note).toContain('随时可以加量');
    expect(result.headline).toContain('阶梯');
  });

  it('compressed 优先于 ramp_up_guard（先收轻再谈加量）', () => {
    const days = schoolSurge(6, true);
    const result = projectRollingLoadSignal(input({ days, inactiveDays: 6, proposedMinutesToday: 200 }));
    expect(result.state).toBe('compressed');
    expect(result.rampUp).toBeNull();
  });
});
