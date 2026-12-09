import { clip, sanitizeQuietTone } from '@mangekyo/module-learner/views/mastery';
import { dayDistance, localDay, safeTimeZone } from '../validation.ts';

export const FIRST_WEEK_ARC_LAST_DAY = 8;
const DAY_MS = 86_400_000;
const SESSION_GAP_MS = 45 * 60_000;

export type FirstWeekEventKind = 'struggle' | 'correct' | 'session' | 'visual' | 'listening';
export type FirstWeekTraceEvent = {
  readonly at: string; readonly kind: FirstWeekEventKind; readonly conceptId?: string; readonly label?: string;
  readonly durationMin?: number; readonly href?: string; readonly teachingVisible?: boolean;
};
export type FirstWeekCandidateRef = {
  readonly id: string; readonly title: string; readonly topic: string; readonly minutes?: number;
  readonly open?: { readonly kind: string; readonly id: string } | null;
};
export type FirstWeekArcInput = {
  readonly nowIso: string; readonly timeZone?: string; readonly events: readonly FirstWeekTraceEvent[];
  readonly candidates?: readonly FirstWeekCandidateRef[]; readonly accountCreatedAt?: string; readonly rhythmDismissed?: boolean;
};
type ArcDay2 = { readonly painLabel: string; readonly reasonLine: string; readonly targetCandidateIds: readonly string[]; readonly openHref?: string };
type ArcDay4 = { readonly summaryLine: string; readonly dismissible: true };
type ArcDay7 = { readonly lines: readonly [string, string]; readonly compareLine: string; readonly href?: string; readonly toneVerified: true };
export type FirstWeekArc =
  | { readonly state: 'inactive' }
  | { readonly state: 'active'; readonly accountAgeDays: number; readonly day2?: ArcDay2; readonly day4?: ArcDay4; readonly day7?: ArcDay7 };

type Entry = { readonly event: FirstWeekTraceEvent; readonly ms: number };
const ms = (s: string | undefined) => s ? Date.parse(s) : Number.NaN;
const quiet = (s: string | undefined, max: number) => s ? clip(sanitizeQuietTone(s).replace(/\s+/g, ' ').trim(), max) : '';
const entries = (events: readonly FirstWeekTraceEvent[]): Entry[] => events
  .filter(e => e.teachingVisible !== false)
  .map(event => ({ event, ms: ms(event.at) }))
  .filter(e => Number.isFinite(e.ms))
  .sort((a, b) => a.ms - b.ms);
const ageDays = (created: number, now: number, zone: string) => {
  const from = localDay(new Date(created).toISOString(), zone);
  const to = localDay(new Date(now).toISOString(), zone);
  return from && to ? Math.max(0, dayDistance(from, to)) : Math.max(0, Math.floor((now - created) / DAY_MS));
};
const hour = (value: number, zone: string) => {
  try { return Number(new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' }).format(value)); }
  catch { return new Date(value).getUTCHours(); }
};
const timeLabel = (h: number) => h >= 5 && h < 12 ? '早上' : h >= 12 && h < 18 ? '下午' : h >= 18 && h < 22 ? '晚上' : '深夜';

function day2(es: readonly Entry[], created: number, now: number, candidates: readonly FirstWeekCandidateRef[]): ArcDay2 | undefined {
  const pain = es.find(e => e.event.kind === 'struggle' && e.ms >= created && e.ms - created < 1.5 * DAY_MS && now - e.ms >= 12 * 3_600_000);
  const label = quiet(pain?.event.label, 24);
  if (!pain || !label) return undefined;
  const matched = candidates.filter(c => `${c.topic} ${c.title}`.includes(label) || c.open?.id === pain.event.conceptId);
  const minute = candidates.some(c => c.minutes !== undefined && c.minutes <= 3) ? '1 分钟' : '几分钟';
  return {
    painLabel: label,
    reasonLine: clip(sanitizeQuietTone(`昨天我们花 3 分钟打通了「${label}」，今天换了套题壳，${minute}试手看它有没有真留下来`), 80),
    targetCandidateIds: matched.map(c => c.id).slice(0, 3),
    ...(pain.event.href ? { openHref: pain.event.href } : {}),
  };
}

function day4(es: readonly Entry[], zone: string, dismissed: boolean): ArcDay4 | undefined {
  if (dismissed || es.length < 3) return undefined;
  const sessions: { start: number; end: number; minutes: number }[] = [];
  for (const { event, ms: at } of es) {
    const duration = Math.max(3, Math.min(180, event.durationMin ?? 12));
    const last = sessions.at(-1);
    if (last && at - last.end <= SESSION_GAP_MS) { last.end = at; last.minutes += duration; }
    else sessions.push({ start: at, end: at, minutes: duration });
  }
  const windows = new Map<string, number>();
  for (const s of sessions) { const label = timeLabel(hour(s.start, zone)); windows.set(label, (windows.get(label) ?? 0) + s.minutes); }
  const top = [...windows.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? '晚上';
  const visual = es.filter(e => e.event.kind === 'visual').length;
  const listening = es.filter(e => e.event.kind === 'listening').length;
  const style = visual || listening ? visual >= listening ? '，看图解比听讲更常点开' : '，听讲比看图解更常点开' : '';
  const days = new Set(es.map(e => localDay(new Date(e.ms).toISOString(), zone)).filter(Boolean)).size || 1;
  const minutes = Math.max(4, Math.round(sessions.reduce((sum, s) => sum + s.minutes, 0) / sessions.length));
  return { summaryLine: clip(sanitizeQuietTone(`这 ${days} 天你多半在${top}打开，每次自然停在 ${minutes} 分钟上下${style}。今天起我按这个节奏来`), 96), dismissible: true };
}

function day7(es: readonly Entry[], created: number, now: number): ArcDay7 | undefined {
  const pain = new Map<string, Entry>();
  for (const e of es) if (e.event.kind === 'struggle' && e.event.conceptId && e.ms >= created && e.ms <= now && !pain.has(e.event.conceptId)) pain.set(e.event.conceptId, e);
  const pair = es.filter(e => e.event.kind === 'correct' && e.event.conceptId && e.ms <= now)
    .map(e => ({ correct: e, stuck: pain.get(e.event.conceptId!) }))
    .filter((x): x is { correct: Entry; stuck: Entry } => Boolean(x.stuck && x.correct.ms > x.stuck.ms && x.correct.ms - created <= 8 * DAY_MS))
    .at(-1);
  const label = quiet(pair?.stuck.event.label, 24);
  if (!pair || !label) return undefined;
  const title = quiet(pair.correct.event.label, 24);
  const lines = [
    clip(sanitizeQuietTone(`第一周刚开始时，「${label}」还让你卡了一阵`), 60),
    clip(sanitizeQuietTone(title && title !== label ? `${Math.max(1, Math.round((pair.correct.ms - pair.stuck.ms) / DAY_MS))} 天后的「${title}」你已经独立走完` : '几天后同一个地方你已经独立走完'), 60),
  ] as [string, string];
  if (!lines[0] || !lines[1]) return undefined;
  const href = pair.correct.event.href ?? pair.stuck.event.href;
  return { lines, compareLine: lines.join('；'), ...(href ? { href } : {}), toneVerified: true };
}

export function projectFirstWeekArc(input: FirstWeekArcInput): FirstWeekArc {
  const zone = safeTimeZone(input.timeZone, 'Asia/Shanghai');
  const now = ms(input.nowIso);
  if (!Number.isFinite(now)) return { state: 'inactive' };
  const es = entries(input.events);
  const created = Number.isFinite(ms(input.accountCreatedAt)) ? ms(input.accountCreatedAt) : es[0]?.ms ?? now;
  const age = ageDays(created, now, zone);
  if (age < 1 || age > FIRST_WEEK_ARC_LAST_DAY) return { state: 'inactive' };
  const firstWeek = es.filter(e => e.ms >= created && e.ms <= created + 8 * DAY_MS && e.ms <= now);
  const d2 = age <= 3 ? day2(firstWeek, created, now, input.candidates ?? []) : undefined;
  const d4 = age >= 3 && age <= 5 ? day4(firstWeek, zone, input.rhythmDismissed === true) : undefined;
  const d7 = age >= 6 ? day7(firstWeek, created, now) : undefined;
  return d2 || d4 || d7 ? { state: 'active', accountAgeDays: age, ...(d2 ? { day2: d2 } : {}), ...(d4 ? { day4: d4 } : {}), ...(d7 ? { day7: d7 } : {}) } : { state: 'inactive' };
}

export function firstWeekCompanionHint(arc: FirstWeekArc): string | null {
  if (arc.state !== 'active') return null;
  if (arc.day7) return `首周记忆线索（安静陈述，不催促、不点评）：${arc.day7.compareLine}。仅在自然相关时轻声带入一次。`;
  if (arc.day4) return `首周节奏线索（自然时长，不追加任务）：${arc.day4.summaryLine}。`;
  return arc.day2 ? `首周记忆线索：${arc.day2.reasonLine}。仅在自然相关时轻声带入一次。` : null;
}
