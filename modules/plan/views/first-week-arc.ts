import { sanitizeMirrorText } from '@mangekyo/module-learner/views/mastery-mirror';

const DAY_MS = 86_400_000;
const PRIVATE_PRESETS = new Set(['save_only', 'turn_only', 'turn-only', 'ephemeral_24h']);

export type FirstWeekTraceFormat = 'visual' | 'lecture' | 'practice' | 'reading';
export type FirstWeekOutcome = 'correct' | 'partial' | 'incorrect';
type ReviewSource =
  | { kind: 'workbook'; paperId: string; attemptId: string; itemId: string }
  | { kind: 'material'; materialId: string };
export type FirstWeekTrace = {
  readonly source?: ReviewSource;
  readonly id: string;
  readonly at: string;
  readonly title: string;
  readonly conceptId?: string;
  readonly conceptTitle?: string;
  readonly href?: string;
  readonly minutes?: number;
  readonly outcome?: FirstWeekOutcome;
  readonly format?: FirstWeekTraceFormat;
  readonly independent?: boolean;
  readonly purpose?: readonly string[];
  readonly privacyPreset?: 'save_only' | 'turn_only' | 'ephemeral_24h' | 'learning';
};

export type FirstWeekArcDay2 = {
  readonly day: 2;
  readonly conceptTitle: string;
  readonly workMinutes?: number;
  readonly source?: ReviewSource;
  readonly nextPaper?: { id: string; rev: number };
  readonly memoryReason: string;
  readonly conceptId?: string;
  readonly href?: string;
};
export type FirstWeekArcDay4 = {
  readonly day: 4;
  readonly quietLine: string;
  readonly rhythm: {
    readonly window: string;
    readonly minutes: number | null;
    readonly inclination: string | null;
  };
  readonly override: {
    readonly label: '先按常规来';
    readonly undoToken: string;
    readonly standardLine: string;
  };
};
export type FirstWeekArcDay7 = {
  readonly day: 7;
  readonly sentence: string;
  readonly evidence: readonly { readonly label: string; readonly href: string }[];
};
export type FirstWeekArc =
  | { readonly active: false }
  | {
      readonly active: true;
      readonly accountAgeDays: number;
      readonly day2: FirstWeekArcDay2 | null;
      readonly day4: FirstWeekArcDay4 | null;
      readonly day7: FirstWeekArcDay7 | null;
    };

export type FirstWeekArcInput = {
  readonly accountAgeDays: number;
  readonly now: string;
  readonly timeZone: string;
  readonly traces: readonly FirstWeekTrace[];
  readonly painPoints?: readonly FirstWeekTrace[];
};

const isPrivate = (trace: FirstWeekTrace) =>
  (trace.privacyPreset !== undefined && trace.privacyPreset !== 'learning') ||
  (trace.purpose !== undefined && !trace.purpose.includes('teaching') && !trace.purpose.includes('all')) ||
  (trace.purpose ?? []).some(purpose => PRIVATE_PRESETS.has(purpose) || purpose.startsWith('turn-only:'));

const localParts = (at: string, timeZone: string) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(at));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)!.value;
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
};

const dayDistance = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

const addDays = (day: string, delta: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10);

const median = (values: readonly number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
};

const cleanTitle = (text: string, max: number) =>
  sanitizeMirrorText(text.replace(/[。！？!?；;]/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, max);

const safeHref = (href: string | undefined) =>
  href !== undefined && href.startsWith('/') && !href.startsWith('//') ? href : undefined;

const byAt = (left: FirstWeekTrace, right: FirstWeekTrace) =>
  Date.parse(left.at) - Date.parse(right.at) || left.id.localeCompare(right.id);

function formatHourWindow(hour: number): string {
  if (hour >= 18) return `晚上 ${hour - 12} 点后`;
  if (hour === 12) return '中午 12 点前后';
  if (hour > 12) return `下午 ${hour - 12} 点前后`;
  if (hour >= 5) return `上午 ${hour} 点前后`;
  return `深夜 ${hour} 点前后`;
}

function projectDay2(
  nowMs: number, todayDay: string, timeZone: string, painPoints: readonly FirstWeekTrace[],
): FirstWeekArcDay2 | null {
  const pick = [...painPoints]
    .filter(trace => !isPrivate(trace) && (trace.outcome === 'incorrect' || trace.outcome === 'partial'))
    .filter(trace => {
      const at = Date.parse(trace.at);
      return Number.isFinite(at) && at <= nowMs && dayDistance(localParts(trace.at, timeZone).day, todayDay) === 1;
    })
    .sort((left, right) => Date.parse(right.at) - Date.parse(left.at) || left.id.localeCompare(right.id))[0];
  const title = pick ? cleanTitle(pick.conceptTitle ?? pick.title, 28) : '';
  if (!pick || !title) return null;
  const workMinutes = pick.minutes !== undefined && Number.isFinite(pick.minutes) && pick.minutes > 0 ? pick.minutes : undefined;
  const duration = workMinutes === undefined ? '' : workMinutes < 1 ? '（不到 1 分钟）' : `（约 ${Math.round(workMinutes)} 分钟）`;
  const memoryReason = sanitizeMirrorText(`昨天的「${title}」${duration}值得再看一遍。`);
  const href = safeHref(pick.href);
  return {
    day: 2,
    conceptTitle: title,
    ...(workMinutes !== undefined ? { workMinutes } : {}),
    ...(pick.source ? { source: pick.source } : {}),
    memoryReason,
    ...(pick.conceptId ? { conceptId: pick.conceptId } : {}),
    ...(href ? { href } : {}),
  };
}

function projectDay4(startDay: string, nowMs: number, timeZone: string, traces: readonly FirstWeekTrace[]): FirstWeekArcDay4 | null {
  const firstThree = traces.filter(trace => {
    const at = Date.parse(trace.at);
    if (!Number.isFinite(at) || at > nowMs) return false;
    const index = dayDistance(startDay, localParts(trace.at, timeZone).day);
    return index >= 0 && index <= 2;
  });
  if (firstThree.length < 2) return null;
  const hours = firstThree.map(trace => localParts(trace.at, timeZone).hour).sort((left, right) => left - right);
  const hour = hours[Math.floor((hours.length - 1) / 2)]!;
  const minutes = median(firstThree.flatMap(trace => (trace.minutes !== undefined && trace.minutes > 0 ? [trace.minutes] : [])));
  const visual = firstThree.filter(trace => trace.format === 'visual').length;
  const lecture = firstThree.filter(trace => trace.format === 'lecture').length;
  const inclination = visual > lecture ? '先看图解再练' : lecture > visual ? '先听讲再练' : null;
  const window = formatHourWindow(hour);
  const rounded = minutes === null ? null : Math.max(5, Math.round(minutes / 5) * 5);
  const line = `看你前三天多在${window}${rounded === null ? '' : `学约 ${rounded} 分钟`}` +
    `${inclination === null ? '' : `、更顺手${inclination}`}，今天已按这个节奏备好。`;
  return {
    day: 4,
    quietLine: sanitizeMirrorText(line),
    rhythm: { window, minutes: rounded, inclination },
    override: {
      label: '先按常规来',
      undoToken: `first-week-arc:day4:${startDay}`,
      standardLine: '好，今天先按常规节奏来。',
    },
  };
}

function projectDay7(startDay: string, nowMs: number, timeZone: string, traces: readonly FirstWeekTrace[]): FirstWeekArcDay7 | null {
  const groups = new Map<string, FirstWeekTrace[]>();
  for (const trace of traces) {
    const at = Date.parse(trace.at);
    if (!Number.isFinite(at) || at > nowMs || trace.independent === false) continue;
    const index = dayDistance(startDay, localParts(trace.at, timeZone).day);
    if (index < 0 || index > 6) continue;
    const key = trace.conceptId ?? trace.title.trim().toLowerCase();
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), trace]);
  }
  let best: { struggle: FirstWeekTrace; breakthrough: FirstWeekTrace } | null = null;
  for (const group of groups.values()) {
    const struggles = group.filter(trace => trace.outcome === 'incorrect' || trace.outcome === 'partial').sort(byAt);
    const wins = group.filter(trace => trace.outcome === 'correct').sort(byAt);
    for (const struggle of struggles) {
      for (const breakthrough of wins) {
        if (Date.parse(breakthrough.at) <= Date.parse(struggle.at)) continue;
        if (
          !best ||
          Date.parse(breakthrough.at) > Date.parse(best.breakthrough.at) ||
          (breakthrough.at === best.breakthrough.at && Date.parse(struggle.at) < Date.parse(best.struggle.at))
        ) {
          best = { struggle, breakthrough };
        }
      }
    }
  }
  if (!best) return null;
  const title = cleanTitle(best.struggle.conceptTitle ?? best.struggle.title, 26);
  if (!title) return null;
  const from = dayDistance(startDay, localParts(best.struggle.at, timeZone).day) + 1;
  const to = dayDistance(startDay, localParts(best.breakthrough.at, timeZone).day) + 1;
  const sentence = sanitizeMirrorText(`第 ${from} 天在「${title}」卡住，第 ${to} 天独立做对了同一概念。`);
  const evidence = [
    { label: `第 ${from} 天原题`, href: safeHref(best.struggle.href) },
    { label: `第 ${to} 天作答`, href: safeHref(best.breakthrough.href) },
  ].flatMap(item => (item.href ? [{ label: item.label, href: item.href }] : []));
  return { day: 7, sentence, evidence };
}

/** Deterministic read-only arc: Day 2 remember the real struggle, Day 4 learn the rhythm, Day 7 show real evidence. */
export function projectFirstWeekArc(input: FirstWeekArcInput): FirstWeekArc {
  const accountAgeDays = Math.trunc(input.accountAgeDays);
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(accountAgeDays) || accountAgeDays < 0 || accountAgeDays > 8) return { active: false };
  if (!Number.isFinite(nowMs)) return { active: false };
  const traces = input.traces.filter(trace => !isPrivate(trace) && Number.isFinite(Date.parse(trace.at)));
  const todayDay = localParts(input.now, input.timeZone).day;
  const startDay = addDays(todayDay, -accountAgeDays);
  const day2Pool = (input.painPoints?.length ? input.painPoints : traces).filter(trace => !isPrivate(trace));
  return {
    active: true,
    accountAgeDays,
    day2: accountAgeDays >= 1 && accountAgeDays <= 2 ? projectDay2(nowMs, todayDay, input.timeZone, day2Pool) : null,
    day4: accountAgeDays >= 3 && accountAgeDays <= 5 ? projectDay4(startDay, nowMs, input.timeZone, traces) : null,
    day7: accountAgeDays >= 6 && accountAgeDays <= 8 ? projectDay7(startDay, nowMs, input.timeZone, traces) : null,
  };
}
