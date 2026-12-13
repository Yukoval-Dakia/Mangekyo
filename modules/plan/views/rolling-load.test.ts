import { describe, expect, it } from 'vitest';
import { projectRollingLoadSignal, type RollingLoadDay, type RollingLoadInput } from './rolling-load.ts';

const NOW = '2026-12-09T14:00:00.000Z';
const ZONE = 'Asia/Shanghai';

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

function lateNightStreak(todayKey: string, length: number): RollingLoadDay[] {
  return Array.from({ length }, (_, i) =>
    emptyDay(dayBefore(todayKey, i), { active: true, activeMinutes: 40, lateNight: true, totalItems: 4, skippedItems: 0 }),
  );
}

describe('plan/rolling-load-signal@1 compressed（隐性慢性透支轻托日）', () => {
  it('当天尚无记录时仍采用截至昨晚的连续三天信号', () => {
    const days = [1, 2, 3].map(back => emptyDay(dayBefore('2026-12-09', back), {
      active: true, lateNight: true, totalItems: 2, skippedItems: 1,
    }));
    const result = projectRollingLoadSignal(input({ now: '2026-12-09T01:00:00Z', days }));
    expect(result.state).toBe('compressed');
    expect(result.hits.map(hit => hit.kind)).toEqual(['late_night_streak', 'abandon_help_surge']);
  });

  it('近 7 天同时命中 ≥2 项客观信号时触发 compressed，并给出命中说明', () => {
    const todayKey = '2026-12-09';
    const days: RollingLoadDay[] = [
      ...lateNightStreak(todayKey, 3),
      // 近 3 天校内卷入量远高于此前基线
      ...[0, 1, 2].map(back =>
        emptyDay(dayBefore(todayKey, back), {
          active: true, activeMinutes: 40, lateNight: true, schoolIngestWeight: 6, totalItems: 4,
        }),
      ),
      ...[3, 4, 5, 6, 7, 8].map(back =>
        emptyDay(dayBefore(todayKey, back), { active: true, activeMinutes: 40, schoolIngestWeight: 1, totalItems: 4 }),
      ),
    ];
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
    const todayKey = '2026-12-09';
    const onlyLateNight = projectRollingLoadSignal(input({ days: lateNightStreak(todayKey, 5) }));
    expect(onlyLateNight.state).toBe('steady');
    expect(onlyLateNight.compressed).toBe(false);

    const onlySchoolSurge = projectRollingLoadSignal(
      input({
        days: [
          ...[0, 1, 2].map(back =>
            emptyDay(dayBefore(todayKey, back), { active: true, activeMinutes: 40, schoolIngestWeight: 6, totalItems: 4 }),
          ),
          ...[3, 4, 5, 6, 7].map(back =>
            emptyDay(dayBefore(todayKey, back), { active: true, activeMinutes: 40, schoolIngestWeight: 1, totalItems: 4 }),
          ),
        ],
      }),
    );
    expect(onlySchoolSurge.state).toBe('steady');
  });

  it('打开未动笔即退出（emptySession）也可计入深夜连续信号', () => {
    const todayKey = '2026-12-09';
    const days: RollingLoadDay[] = [
      ...[0, 1, 2].map(back =>
        emptyDay(dayBefore(todayKey, back), {
          active: true, activeMinutes: 20, emptySession: true, schoolIngestWeight: 6, totalItems: 4,
        }),
      ),
      ...[3, 4, 5].map(back =>
        emptyDay(dayBefore(todayKey, back), { active: true, activeMinutes: 20, schoolIngestWeight: 1, totalItems: 4 }),
      ),
    ];
    const result = projectRollingLoadSignal(input({ days }));
    expect(result.state).toBe('compressed');
    expect(result.hits.some(h => h.kind === 'late_night_streak')).toBe(true);
  });

  it('本人选择按正常强度来时不再自动收轻，但保留客观信号记录', () => {
    const todayKey = '2026-12-09';
    const days: RollingLoadDay[] = [
      ...[0, 1, 2].map(back =>
        emptyDay(dayBefore(todayKey, back), {
          active: true, activeMinutes: 40, lateNight: true, schoolIngestWeight: 6, totalItems: 4,
        }),
      ),
      ...[3, 4, 5].map(back =>
        emptyDay(dayBefore(todayKey, back), { active: true, activeMinutes: 40, schoolIngestWeight: 1, totalItems: 4 }),
      ),
    ];
    const result = projectRollingLoadSignal(input({ days, intensity: 'normal' }));
    expect(result.state).toBe('steady');
    expect(result.compressed).toBe(false);
    expect(result.overrideActive).toBe(true);
    expect(result.hits.length).toBeGreaterThanOrEqual(2);
  });
});

describe('plan/rolling-load-signal@1 ramp_up_guard（断档后阶梯复健缓冲）', () => {
  function activeBaseline(todayKey: string): RollingLoadDay[] {
    // 14 天窗口内 4 个活跃日、日均 40 分钟，之后断档
    return [5, 6, 7, 8].map(back =>
      emptyDay(dayBefore(todayKey, back), { active: true, activeMinutes: 40, totalItems: 4 }),
    );
  }

  it('断档 ≥5 天后提出 ≥2.5x 日均负荷时输出 ramp_up_guard 与 3 天阶梯', () => {
    const todayKey = '2026-12-09';
    const result = projectRollingLoadSignal(
      input({
        days: [...activeBaseline(todayKey), emptyDay(todayKey, { active: true, activeMinutes: 120 })],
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

  it('断档不足 5 天或增幅不足 2.5x 时不触发阶梯缓冲', () => {
    const todayKey = '2026-12-09';
    const shortBreak = projectRollingLoadSignal(
      input({ days: activeBaseline(todayKey), inactiveDays: 4, proposedMinutesToday: 120 }),
    );
    expect(shortBreak.state).toBe('steady');
    const mildSurge = projectRollingLoadSignal(
      input({ days: activeBaseline(todayKey), inactiveDays: 6, proposedMinutesToday: 90 }),
    );
    expect(mildSurge.state).toBe('steady');
  });

  it('大考结束后的回归场景（无断档天数时 postExamReentry）同样触发', () => {
    const todayKey = '2026-12-09';
    const result = projectRollingLoadSignal(
      input({ days: activeBaseline(todayKey), inactiveDays: 1, postExamReentry: true, proposedMinutesToday: 150 }),
    );
    expect(result.state).toBe('ramp_up_guard');
  });

  it('compressed 优先于 ramp_up_guard（先收轻再谈加量）', () => {
    const todayKey = '2026-12-09';
    const days: RollingLoadDay[] = [
      ...[0, 1, 2].map(back =>
        emptyDay(dayBefore(todayKey, back), {
          active: true, activeMinutes: 40, lateNight: true, schoolIngestWeight: 6, totalItems: 4,
        }),
      ),
      ...[3, 4, 5].map(back =>
        emptyDay(dayBefore(todayKey, back), { active: true, activeMinutes: 40, schoolIngestWeight: 1, totalItems: 4 }),
      ),
    ];
    const result = projectRollingLoadSignal(input({ days, inactiveDays: 6, proposedMinutesToday: 200 }));
    expect(result.state).toBe('compressed');
    expect(result.rampUp).toBeNull();
  });
});

describe('plan/rolling-load-signal@1 零生理数据与输入防御', () => {
  it('输入输出形状不含任何睡眠、心率或穿戴生理字段', () => {
    const result = projectRollingLoadSignal(input({}));
    expect(JSON.stringify(result)).not.toMatch(/sleep|heart|hrv|wearable|生理|睡眠|心率|步数|steps/i);
    const sample: RollingLoadDay = emptyDay('2026-12-09');
    expect(Object.keys(sample).sort()).toEqual([
      'active', 'activeMinutes', 'day', 'emptySession', 'helpEvents', 'lateNight',
      'schoolIngestWeight', 'skippedItems', 'totalItems',
    ]);
  });

  it('拒绝非法 now 与 inactiveDays', () => {
    expect(() => projectRollingLoadSignal(input({ now: 'not-a-date' }))).toThrow();
    expect(() => projectRollingLoadSignal(input({ inactiveDays: -1 }))).toThrow();
    expect(() => projectRollingLoadSignal(input({ inactiveDays: Number.NaN }))).toThrow();
  });

  it('忽略非法日期行与未来/过旧窗口外的行，且不得崩溃', () => {
    const todayKey = '2026-12-09';
    const result = projectRollingLoadSignal(
      input({
        days: [
          { day: 'not-a-day' } as unknown as RollingLoadDay,
          emptyDay('2027-01-01'),
          emptyDay(dayBefore(todayKey, 30), { active: true, activeMinutes: 999 }),
          emptyDay(dayBefore(todayKey, 3), { active: true, activeMinutes: 30, totalItems: 2 }),
        ],
      }),
    );
    expect(result.state).toBe('steady');
  });

  it('空窗口下为 steady，不报错', () => {
    const result = projectRollingLoadSignal(input());
    expect(result.state).toBe('steady');
    expect(result.hits).toEqual([]);
    expect(result.resumeLabel).toBeNull();
  });

  it('窗口内跨时区日期行按本地日聚合', () => {
    const todayKey = '2026-12-09';
    // 同一自然日两条部分行应合并
    const days: RollingLoadDay[] = [
      emptyDay(dayBefore(todayKey, 0), { active: true, activeMinutes: 20, totalItems: 2, schoolIngestWeight: 3 }),
      emptyDay(dayBefore(todayKey, 0), { activeMinutes: 20, totalItems: 2, schoolIngestWeight: 3 }),
      emptyDay(dayBefore(todayKey, 1), { active: true, activeMinutes: 40, totalItems: 4, schoolIngestWeight: 6 }),
      emptyDay(dayBefore(todayKey, 2), { active: true, activeMinutes: 40, totalItems: 4, schoolIngestWeight: 6 }),
      emptyDay(dayBefore(todayKey, 3), { active: true, activeMinutes: 40, totalItems: 4, schoolIngestWeight: 1 }),
      emptyDay(dayBefore(todayKey, 4), { active: true, activeMinutes: 40, totalItems: 4, schoolIngestWeight: 1 }),
      emptyDay(dayBefore(todayKey, 5), { active: true, activeMinutes: 40, totalItems: 4, schoolIngestWeight: 1 }),
    ];
    const merged = projectRollingLoadSignal(input({ days }));
    // 合并后近 3 天卷量均值 (6+6+6)/3=6，基线 (1+1+1+6+6+6)/11≈1.9 → 比值 >1.8 → 但仅此单信号不得 compressed
    expect(merged.state).toBe('steady');
    expect(merged.hits.map(h => h.kind)).toContain('school_volume_surge');
  });
});
