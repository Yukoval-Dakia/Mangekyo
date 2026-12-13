import { DAY_MS, isValidIsoDay } from './validation.ts';

/**
 * plan/rolling-load-signal@1 — deterministic read-only projection of 7-day natural behavior.
 * Zero LLM, zero new tables, zero physiological data: inputs are only timestamps, item counts
 * and declared plan-rule minutes already owned by activity/capture/plan facts.
 */

export const rollingLoadMethodVersion = 'plan/rolling-load-signal@1' as const;
const COMPRESSED_MIN_SIGNALS = 2;
const LATE_NIGHT_STREAK_DAYS = 3;
const LATE_NIGHT_MINUTE = 22 * 60 + 30;
const SCHOOL_VOLUME_RATIO = 1.8;
const SCHOOL_VOLUME_MIN_WEIGHT = 4;
const ABANDON_HELP_RATIO = 2;
const ABANDON_HELP_MIN_EVENTS = 3;
const RAMP_MIN_INACTIVE_DAYS = 5;
const RAMP_SURGE_RATIO = 2.5;
const RAMP_FALLBACK_DAILY_MINUTES = 30;
export const RAMP_LADDER_FACTORS = [0.4, 0.7, 1] as const;

export type RollingLoadDay = {
  readonly day: string;
  readonly active: boolean;
  readonly activeMinutes: number;
  readonly lateNight: boolean;
  readonly emptySession: boolean;
  readonly schoolIngestWeight: number;
  readonly skippedItems: number;
  readonly totalItems: number;
  readonly helpEvents: number;
};

export function emptyRollingLoadDay(day: string): { -readonly [K in keyof RollingLoadDay]: RollingLoadDay[K] } {
  return {
    day, active: false, activeMinutes: 0, lateNight: false, emptySession: false,
    schoolIngestWeight: 0, skippedItems: 0, totalItems: 0, helpEvents: 0,
  };
}

export type RollingLoadSignalKind = 'late_night_streak' | 'school_volume_surge' | 'abandon_help_surge';
export type RollingLoadHit = { readonly kind: RollingLoadSignalKind; readonly detail: string };
export type RollingLoadRampStep = { readonly dayIndex: number; readonly minutesCap: number; readonly label: string };
export type RollingLoadInput = {
  readonly now: string;
  readonly timeZone: string;
  readonly days: readonly RollingLoadDay[];
  readonly inactiveDays: number;
  readonly postExamReentry?: boolean;
  readonly proposedMinutesToday?: number;
  readonly intensity?: 'auto' | 'normal';
};
export type RollingLoadProjection = {
  readonly methodVersion: typeof rollingLoadMethodVersion;
  readonly state: 'steady' | 'compressed' | 'ramp_up_guard';
  readonly hits: readonly RollingLoadHit[];
  readonly compressed: boolean;
  readonly overrideActive: boolean;
  readonly headline: string;
  readonly resumeLabel: '按正常强度来' | null;
  readonly rampUp: {
    readonly baselineMinutesPerDay: number;
    readonly proposedMinutes: number;
    readonly surgeRatio: number;
    readonly steps: readonly RollingLoadRampStep[];
    readonly note: string;
  } | null;
};

export function localRollingDay(instantIso: string, timeZone: string): string | null {
  const ms = Date.parse(instantIso);
  if (!Number.isFinite(ms)) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(ms));
    const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
    return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
  } catch {
    return null;
  }
}

export function isLateNightInstant(instantIso: string, timeZone: string): boolean {
  const local = localRollingDay(instantIso, timeZone);
  if (!local) return false;
  const minuteOfDay = Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16));
  return minuteOfDay >= LATE_NIGHT_MINUTE;
}

function rollingDayKey(instantIso: string, timeZone: string): string | null {
  const local = localRollingDay(instantIso, timeZone);
  return local ? local.slice(0, 10) : null;
}

function dayDistance(first: string, last: string): number {
  return Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / DAY_MS);
}

function normalizeDay(raw: unknown): RollingLoadDay | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const day = typeof row.day === 'string' ? row.day : '';
  if (!isValidIsoDay(day)) return null;
  const finite = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0);
  const totalItems = finite(row.totalItems);
  return {
    day,
    active: row.active === true,
    activeMinutes: finite(row.activeMinutes),
    lateNight: row.lateNight === true,
    emptySession: row.emptySession === true,
    schoolIngestWeight: finite(row.schoolIngestWeight),
    skippedItems: Math.min(finite(row.skippedItems), totalItems),
    totalItems,
    helpEvents: finite(row.helpEvents),
  };
}

function normalizeInput(input: RollingLoadInput): Required<Pick<RollingLoadInput, 'now' | 'timeZone'>> & RollingLoadInput {
  if (!input || typeof input !== 'object') throw new Error('滚动负荷输入无效。');
  if (!Number.isFinite(Date.parse(input.now))) throw new Error('滚动负荷的当前时间无效。');
  const timeZone = input.timeZone?.trim() || 'Asia/Shanghai';
  if (!Number.isFinite(input.inactiveDays) || input.inactiveDays < 0) throw new Error('滚动负荷的断档天数无效。');
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
  } catch {
    throw new Error('滚动负荷的时区无效。');
  }
  return { ...input, timeZone };
}

function orderedWindowDays(input: RollingLoadInput): { todayKey: string; byDay: Map<string, RollingLoadDay> } {
  const normalized = normalizeInput(input);
  const todayKey = rollingDayKey(normalized.now, normalized.timeZone);
  if (!todayKey) throw new Error('滚动负荷的本地日期解析失败。');
  const byDay = new Map<string, RollingLoadDay>();
  for (const raw of input.days ?? []) {
    const day = normalizeDay(raw);
    if (!day) continue;
    const distance = dayDistance(day.day, todayKey);
    if (distance < 0 || distance > 21) continue;
    const prev = byDay.get(day.day);
    byDay.set(
      day.day,
      prev
        ? {
            day: day.day,
            active: prev.active || day.active,
            activeMinutes: prev.activeMinutes + day.activeMinutes,
            lateNight: prev.lateNight || day.lateNight,
            emptySession: prev.emptySession || day.emptySession,
            schoolIngestWeight: prev.schoolIngestWeight + day.schoolIngestWeight,
            skippedItems: prev.skippedItems + day.skippedItems,
            totalItems: prev.totalItems + day.totalItems,
            helpEvents: prev.helpEvents + day.helpEvents,
          }
        : day,
    );
  }
  return { todayKey, byDay };
}

function windowOf(byDay: Map<string, RollingLoadDay>, todayKey: string, fromDaysAgo: number, toDaysAgo: number): RollingLoadDay[] {
  const rows: RollingLoadDay[] = [];
  for (const day of byDay.values()) {
    const distance = dayDistance(day.day, todayKey);
    if (distance >= toDaysAgo && distance <= fromDaysAgo) rows.push(day);
  }
  return rows.sort((a, b) => a.day.localeCompare(b.day));
}

function consecutiveEndStreak(byDay: ReadonlyMap<string, RollingLoadDay>, todayKey: string): number {
  let streak = 0;
  const today = byDay.get(todayKey);
  const start = today?.lateNight || today?.emptySession ? 0 : 1;
  const todayMs = Date.parse(`${todayKey}T00:00:00Z`);
  for (let back = start; back < 7; back += 1) {
    const ms = todayMs - back * DAY_MS;
    const key = new Date(ms).toISOString().slice(0, 10);
    const row = byDay.get(key);
    if (!row?.lateNight && !row?.emptySession) break;
    streak += 1;
  }
  return streak;
}

function evaluateCompressedHits(todayKey: string, byDay: Map<string, RollingLoadDay>): RollingLoadHit[] {
  const hits: RollingLoadHit[] = [];
  const streak = consecutiveEndStreak(byDay, todayKey);
  if (streak >= LATE_NIGHT_STREAK_DAYS) {
    hits.push({ kind: 'late_night_streak', detail: `连续 ${streak} 天深夜仍在打开或打开后未动笔即退出` });
  }

  const recent3Weight = windowOf(byDay, todayKey, 2, 0).reduce((n, d) => n + d.schoolIngestWeight, 0);
  const baselineWeight = windowOf(byDay, todayKey, 13, 3).reduce((n, d) => n + d.schoolIngestWeight, 0);
  const baselineAvg = baselineWeight / 11;
  const recentAvg = recent3Weight / 3;
  if (
    recentAvg >= SCHOOL_VOLUME_MIN_WEIGHT / 3 * SCHOOL_VOLUME_RATIO &&
    baselineAvg > 0 && recentAvg >= baselineAvg * SCHOOL_VOLUME_RATIO
  ) {
    hits.push({
      kind: 'school_volume_surge',
      detail: `近 3 天校内卷入量约为平日 ${Math.round((recentAvg / baselineAvg) * 10) / 10} 倍`,
    });
  }

  const recent5 = windowOf(byDay, todayKey, 4, 0);
  const prior = windowOf(byDay, todayKey, 13, 5);
  const rateOf = (rows: readonly RollingLoadDay[]) => {
    const total = rows.reduce((n, d) => n + d.totalItems, 0);
    const burden = rows.reduce((n, d) => n + d.skippedItems + d.helpEvents, 0);
    return total > 0 ? { rate: burden / total, burden, total } : { rate: 0, burden, total };
  };
  const now5 = rateOf(recent5);
  const before = rateOf(prior);
  if (
    now5.burden >= ABANDON_HELP_MIN_EVENTS &&
    (now5.rate >= 0.5 || (before.total > 0 && now5.rate >= before.rate * ABANDON_HELP_RATIO && before.rate > 0))
  ) {
    hits.push({
      kind: 'abandon_help_surge',
      detail: `近 5 天放弃或求助占比明显抬升（约 ${Math.round(now5.rate * 100)}%）`,
    });
  }
  return hits;
}

function baselineActiveMinutes(byDay: Map<string, RollingLoadDay>, todayKey: string): number {
  const window14 = windowOf(byDay, todayKey, 14, 1).filter(d => d.active && d.activeMinutes > 0);
  if (!window14.length) return RAMP_FALLBACK_DAILY_MINUTES;
  const total = window14.reduce((n, d) => n + d.activeMinutes, 0);
  return Math.max(1, total / window14.length);
}

function evaluateRampUp(input: RollingLoadInput, todayKey: string, byDay: Map<string, RollingLoadDay>) {
  const normalized = normalizeInput(input);
  const reentryContext = normalized.inactiveDays >= RAMP_MIN_INACTIVE_DAYS || normalized.postExamReentry === true;
  const proposed = Math.max(0, normalized.proposedMinutesToday ?? 0);
  if (!reentryContext || proposed <= 0) return null;
  const baseline = baselineActiveMinutes(byDay, todayKey);
  const surgeRatio = proposed / baseline;
  if (surgeRatio < RAMP_SURGE_RATIO) return null;
  const steps: RollingLoadRampStep[] = RAMP_LADDER_FACTORS.map((factor, index) => ({
    dayIndex: index + 1,
    minutesCap: Math.max(10, Math.round(proposed * factor)),
    label:
      index === 0
        ? '第 1 天先按四成量起步'
        : index === 1
          ? '第 2 天升到七成量'
          : '第 3 天回到全量',
  }));
  return {
    baselineMinutesPerDay: Math.round(baseline),
    proposedMinutes: Math.round(proposed),
    surgeRatio: Math.round(surgeRatio * 10) / 10,
    steps,
    note: '跑满两天觉得轻松，随时可以加量。',
  };
}

export function projectRollingLoadSignal(input: RollingLoadInput): RollingLoadProjection {
  const normalized = normalizeInput(input);
  const { todayKey, byDay } = orderedWindowDays(normalized);
  const hits = evaluateCompressedHits(todayKey, byDay);
  const overrideActive = normalized.intensity === 'normal';
  const compressed = hits.length >= COMPRESSED_MIN_SIGNALS && !overrideActive;
  const rampUp = compressed ? null : evaluateRampUp(normalized, todayKey, byDay);
  const state: RollingLoadProjection['state'] = compressed ? 'compressed' : rampUp ? 'ramp_up_guard' : 'steady';
  const headline =
    state === 'compressed'
      ? '这几天节奏有点紧，今天先轻一点，稳住手感就好。'
      : state === 'ramp_up_guard'
        ? '休息一阵后直接拉满容易崩盘，先按三天阶梯起步。'
        : '近期节奏平稳，按今天的安排继续。';
  return {
    methodVersion: rollingLoadMethodVersion,
    state,
    hits,
    compressed,
    overrideActive,
    headline,
    resumeLabel: state === 'compressed' ? '按正常强度来' : null,
    rampUp,
  };
}
