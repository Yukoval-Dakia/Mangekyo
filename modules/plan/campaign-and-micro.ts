import type { GoalStatus } from './goal-values.ts';
import type { Campaign, PlanRule } from './rules.ts';

export type CampaignPhase = 'steady' | 'sprint' | 'decompress';
export type MicroTimeBucket = '3min' | '15min' | '45min+';
export type MicroInputMode = 'one_hand' | 'any';

export type CampaignStateInput = {
  readonly now: string;
  readonly timeZone?: string;
  readonly rules?: readonly PlanRule[];
  readonly deadlines?: readonly { readonly ref: string; readonly at: string; readonly title?: string }[];
  readonly goals?: readonly { readonly id: string; readonly text: string | null; readonly status: GoalStatus }[];
  readonly manualOverride?: CampaignPhase | 'recovery' | null;
  readonly sprintWindowDays?: number;
  readonly decompressWindowDays?: number;
};

export type CampaignStateView = {
  readonly phase: CampaignPhase;
  readonly source: 'manual' | 'rule' | 'deadline' | 'default';
  readonly label: string;
  readonly description: string;
  readonly daysToExam: number | null;
  readonly daysSinceExam: number | null;
  readonly activeExamRef?: string;
  readonly activeExamDate?: string;
  readonly policy: {
    readonly maxNewLoad: 'normal' | 'restricted' | 'paused';
    readonly focusKinds: readonly string[];
    readonly suppressHeavyNewTasks: boolean;
    readonly prioritizeCheatsheetAndArchetypes: boolean;
  };
};

export type MicroActivityCandidate = {
  readonly id: string;
  readonly minutes: number;
  readonly input?: 'tap' | 'voice' | 'write';
  readonly oneHandFriendly?: boolean;
  readonly kind?: string;
  readonly title?: string;
};

type ExamDate = { readonly date: string; readonly ref: string; readonly priority: number };

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const LABELS: Readonly<Record<CampaignPhase, string>> = {
  steady: '日常稳步',
  sprint: '考前冲刺',
  decompress: '考后复盘减压',
};
const DESCRIPTIONS: Readonly<Record<CampaignPhase, string>> = {
  steady: '按当前节奏推进，保留适量新内容与巩固练习。',
  sprint: '聚焦考试范围内的高频母题、急救卡与限时模拟，收紧新增负荷。',
  decompress: '先复盘预料内与意外失分，暂缓高负荷新任务，恢复稳定节奏。',
};
const POLICIES: Readonly<Record<CampaignPhase, CampaignStateView['policy']>> = {
  steady: {
    maxNewLoad: 'normal',
    focusKinds: ['review', 'practice', 'lesson'],
    suppressHeavyNewTasks: false,
    prioritizeCheatsheetAndArchetypes: false,
  },
  sprint: {
    maxNewLoad: 'restricted',
    focusKinds: ['archetype', 'first-aid', 'timed'],
    suppressHeavyNewTasks: false,
    prioritizeCheatsheetAndArchetypes: true,
  },
  decompress: {
    maxNewLoad: 'paused',
    focusKinds: ['recovery', 'review', 'reflection'],
    suppressHeavyNewTasks: true,
    prioritizeCheatsheetAndArchetypes: false,
  },
};

function validDay(value: string): boolean {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1] ?? '');
  const month = Number(match[2] ?? '');
  const day = Number(match[3] ?? '');
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function localDay(value: string, timeZone: string): string | undefined {
  const trimmed = value.trim();
  if (validDay(trimmed)) return trimmed;
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(timestamp));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value;
  const day = `${get('year')}-${get('month')}-${get('day')}`;
  return validDay(day) ? day : undefined;
}

function dayDistance(from: string, to: string): number {
  const fromParts = from.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const toParts = to.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const fromYear = Number(fromParts?.[1] ?? '0');
  const fromMonth = Number(fromParts?.[2] ?? '0');
  const fromDay = Number(fromParts?.[3] ?? '0');
  const toYear = Number(toParts?.[1] ?? '0');
  const toMonth = Number(toParts?.[2] ?? '0');
  const toDay = Number(toParts?.[3] ?? '0');
  return Math.round((Date.UTC(toYear, toMonth - 1, toDay) - Date.UTC(fromYear, fromMonth - 1, fromDay)) / 86400000);
}

function phaseOf(value: Campaign | CampaignPhase): CampaignPhase {
  return value === 'recovery' ? 'decompress' : value;
}

function windowDays(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

function dedupeExamDates(values: readonly ExamDate[]): ExamDate[] {
  const byDate = new Map<string, ExamDate>();
  for (const value of values) {
    const previous = byDate.get(value.date);
    if (!previous || value.priority > previous.priority || (value.priority === previous.priority && value.ref < previous.ref)) byDate.set(value.date, value);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date) || b.priority - a.priority || a.ref.localeCompare(b.ref));
}

function examDates(input: CampaignStateInput, timeZone: string): ExamDate[] {
  const structured: ExamDate[] = [];
  for (const rule of input.rules ?? []) {
    if (rule.kind === 'exam' && validDay(rule.date)) structured.push({ date: rule.date, ref: `exam:${rule.date}`, priority: 3 });
  }
  for (const deadline of input.deadlines ?? []) {
    const date = localDay(deadline.at, timeZone);
    if (date) structured.push({ date, ref: text(deadline.ref) || `deadline:${date}`, priority: 2 });
  }
  for (const goal of input.goals ?? []) {
    if (goal.status !== 'active' || !goal.text) continue;
    const date = goal.text.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0];
    // Goal exam dates join rules and deadlines: a stale rule never hides a live future goal exam.
    if (date && validDay(date)) structured.push({ date, ref: `goal:${goal.id || date}`, priority: 1 });
  }
  return dedupeExamDates(structured);
}

function lastCampaignRule(rules: readonly PlanRule[]): Extract<PlanRule, { kind: 'campaign' }> | undefined {
  for (let index = rules.length - 1; index >= 0; index -= 1) {
    const rule = rules[index];
    if (rule?.kind === 'campaign') return rule;
  }
  return undefined;
}

/** Invalid IANA time zones throw RangeError inside Intl; degrade honestly to UTC. */
function safeTimeZone(value: string | undefined, fallback = 'Asia/Shanghai'): string {
  const zone = value?.trim() || fallback;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(0);
    return zone;
  } catch {
    return 'UTC';
  }
}

export function resolveCampaignState(input: CampaignStateInput): CampaignStateView {
  const timeZone = safeTimeZone(input.timeZone);
  // Invalid or unparseable `now` must never masquerade as a 19th/20th-century date.
  const today = localDay(input.now, timeZone);
  const dates = examDates(input, timeZone);
  const upcoming = today === undefined ? undefined : dates.filter((exam) => exam.date >= today).sort((a, b) => a.date.localeCompare(b.date))[0];
  const previous = today === undefined ? undefined : dates.filter((exam) => exam.date < today).sort((a, b) => b.date.localeCompare(a.date))[0];
  const daysToExam = today !== undefined && upcoming ? dayDistance(today, upcoming.date) : null;
  const daysSinceExam = today !== undefined && previous ? dayDistance(previous.date, today) : null;

  let phase: CampaignPhase;
  let source: CampaignStateView['source'];
  if (input.manualOverride !== undefined && input.manualOverride !== null) {
    phase = phaseOf(input.manualOverride);
    source = 'manual';
  } else {
    const campaign = lastCampaignRule(input.rules ?? []);
    if (campaign) {
      phase = phaseOf(campaign.campaign);
      source = 'rule';
    } else if (daysToExam !== null && daysToExam <= windowDays(input.sprintWindowDays, 7)) {
      phase = 'sprint';
      source = 'deadline';
    } else if (daysSinceExam !== null && daysSinceExam >= 1 && daysSinceExam <= windowDays(input.decompressWindowDays, 2)) {
      phase = 'decompress';
      source = 'deadline';
    } else {
      phase = 'steady';
      source = 'default';
    }
  }

  const active = phase === 'sprint' ? upcoming : phase === 'decompress' ? previous : upcoming ?? previous;
  return {
    phase,
    source,
    label: LABELS[phase],
    description: DESCRIPTIONS[phase],
    daysToExam,
    daysSinceExam,
    ...(active ? { activeExamRef: active.ref, activeExamDate: active.date } : {}),
    policy: POLICIES[phase],
  };
}

// ---- Two-clock post-exam autopsy (§4B) ----
// Clock one: the exam calendar date. Clock two: the learner-reported paper-return
// timestamp. The 48h recovery affordance is measured from the actual return.
export type PostExamReturnReceipt = {
  readonly materialId: string;
  readonly returnedAt: string;
  readonly subject?: string | null;
  readonly teachingAuthorized: boolean;
};

export type PostExamAutopsyInput = {
  readonly now: string;
  readonly timeZone?: string;
  readonly examDates: readonly { readonly date: string; readonly ref: string }[];
  readonly receipts: readonly PostExamReturnReceipt[];
  readonly approvedCorrection?: {
    readonly id: string; readonly title: string; readonly minutes: number;
    readonly open: { readonly kind: string; readonly id: string; readonly rev: number } | null;
  } | null;
};

export type PostExamAutopsy = {
  readonly state: 'none' | 'window' | 'archived';
  readonly examRef: string | null;
  readonly examDate: string | null;
  readonly firstReturnedAt: string | null;
  readonly latestReturnedAt: string | null;
  readonly windowEndsAt: string | null;
  readonly returnedCount: number;
  readonly exposure: 'none' | 'consented';
  readonly correction: {
    readonly id: string; readonly title: string; readonly minutes: number;
    readonly open: { readonly kind: string; readonly id: string; readonly rev: number } | null;
  } | null;
};

const POST_EXAM_RETURN_WINDOW_HOURS = 48;
const POST_EXAM_GROUP_DAYS = 5;

/** Calm two-clock autopsy projection. save_only / non-consented receipts never expose OCR, grading or teaching. */
export function projectPostExamAutopsy(input: PostExamAutopsyInput): PostExamAutopsy {
  const timeZone = safeTimeZone(input.timeZone);
  const today = localDay(input.now, timeZone);
  const none: PostExamAutopsy = {
    state: 'none', examRef: null, examDate: null, firstReturnedAt: null, latestReturnedAt: null,
    windowEndsAt: null, returnedCount: 0, exposure: 'none', correction: null,
  };
  if (!today || input.receipts.length === 0 || input.examDates.length === 0) return none;
  const nowMs = Date.parse(input.now);
  const rows = input.receipts
    .map((r) => ({ ...r, ms: Date.parse(r.returnedAt) }))
    .filter((r) => Number.isFinite(r.ms) && r.ms <= nowMs)
    .sort((a, b) => a.ms - b.ms);
  if (!rows.length) return none;
  // Clock one: group staggered D+1..D+3 subject returns under the nearest exam date
  // shortly before the first actual return.
  const first = rows[0]!;
  const firstDay = localDay(first.returnedAt, timeZone);
  const exam = input.examDates
    .filter((e) => firstDay !== undefined && dayDistance(e.date, firstDay) >= 0 && dayDistance(e.date, firstDay) <= POST_EXAM_GROUP_DAYS + 3)
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  if (!exam || firstDay === undefined) return none;
  const inGroup = rows.filter((r) => {
    const day = localDay(r.returnedAt, timeZone);
    return day !== undefined && dayDistance(exam.date, day) >= 0 && dayDistance(exam.date, day) <= POST_EXAM_GROUP_DAYS + 3;
  });
  const latest = inGroup.at(-1) ?? first;
  // Clock two: the calm window opens from the actual latest paper return, not the exam date.
  const windowEndsMs = latest.ms + POST_EXAM_RETURN_WINDOW_HOURS * 3600000;
  const consented = inGroup.some((r) => r.teachingAuthorized);
  const inWindow = nowMs <= windowEndsMs;
  const correction = consented && inWindow && input.approvedCorrection ? input.approvedCorrection : null;
  return {
    state: inWindow ? 'window' : 'archived',
    examRef: exam.ref, examDate: exam.date,
    firstReturnedAt: new Date(first.ms).toISOString(),
    latestReturnedAt: new Date(latest.ms).toISOString(),
    windowEndsAt: new Date(windowEndsMs).toISOString(),
    returnedCount: inGroup.length,
    exposure: consented ? 'consented' : 'none',
    correction,
  };
}

// Heavy-load kinds are paused during the post-exam decompression window.
const HEAVY_KINDS = new Set(['exam', 'simulation', 'mock', 'timed', 'lesson', 'practice', 'drill']);

export function filterMicroActivities<T extends MicroActivityCandidate>(
  candidates: readonly T[],
  filter: { readonly bucket: MicroTimeBucket; readonly inputMode: MicroInputMode; readonly campaignPhase?: CampaignPhase },
): {
  readonly admitted: readonly T[];
  readonly filteredOut: readonly { readonly id: string; readonly reason: 'over_duration' | 'requires_writing' | 'paused_by_decompress'; readonly reasonLabel: string }[];
  readonly bucketLabel: string;
  readonly inputModeLabel: string;
} {
  // Buckets align with today.ts: 3min admits <= 3 minutes, 15min <= 15, 45min+ requires >= 45.
  const limit = filter.bucket === '3min' ? 3 : filter.bucket === '15min' ? 15 : Number.POSITIVE_INFINITY;
  const filteredOut: { id: string; reason: 'over_duration' | 'requires_writing' | 'paused_by_decompress'; reasonLabel: string }[] = [];
  const admitted: T[] = [];
  for (const candidate of candidates) {
    // An explicit oneHandFriendly:false always blocks one-hand admission, even for tap/voice input.
    const oneHandAllowed = candidate.oneHandFriendly !== false &&
      (candidate.oneHandFriendly === true || candidate.input === 'tap' || candidate.input === 'voice');
    const invalidMinutes = !Number.isFinite(candidate.minutes) || candidate.minutes <= 0;
    const heavyPaused = candidate.kind === 'exam' ||
      (candidate.kind !== undefined && HEAVY_KINDS.has(candidate.kind) && candidate.minutes > 20);
    const reason = invalidMinutes
      ? { reason: 'over_duration' as const, reasonLabel: '时长无效' }
      : filter.bucket === '45min+' && candidate.minutes < 45
        ? { reason: 'over_duration' as const, reasonLabel: '不足 45 分钟长时段' }
        : filter.inputMode === 'one_hand' && !oneHandAllowed
      ? { reason: 'requires_writing' as const, reasonLabel: '需手写或完整输入' }
      : candidate.minutes > limit
        ? { reason: 'over_duration' as const, reasonLabel: '超出当前碎片时长' }
        : filter.campaignPhase === 'decompress' && heavyPaused
          ? { reason: 'paused_by_decompress' as const, reasonLabel: '考后减压期暂缓高负荷新任务' }
          : undefined;
    if (reason) filteredOut.push({ id: candidate.id, ...reason });
    else admitted.push(candidate);
  }
  const bucketLabel = filter.bucket === '3min' ? '3 分钟碎片' : filter.bucket === '15min' ? '15 分钟碎片' : '45 分钟以上';
  const inputModeLabel = filter.inputMode === 'one_hand' ? '单手点选/口述' : '不限输入方式';
  return { admitted, filteredOut, bucketLabel, inputModeLabel };
}
