import { warmupTimeZone } from '../facts/rule/value.ts';
import { todayWarmupRules, type WarmupOpen } from './rules.ts';
import { planToday } from '../derivers/today/schedule.ts';
import type { TodayInput } from './today.ts';
import { instant } from '../facts/common/fields.ts';

export type WarmupDay = { day: string; timeZone: string };
type AvailableWarmup = WarmupDay & {
  state: 'suggested' | 'locked';
  activityId: string;
  title: string;
  minutes: number;
  open: WarmupOpen;
};
export type TomorrowWarmup = (AvailableWarmup | (WarmupDay & { state: 'empty' | 'unavailable' })) & {
  suggestions?: readonly AvailableWarmup[];
};

export function tomorrowWarmupDay(now: string, timeZone: string) {
  const zone = warmupTimeZone(timeZone);
  const clock = new Intl.DateTimeFormat('en-CA', { timeZone: zone, dateStyle: 'short' });
  let low = Date.parse(instant(now));
  let high = low + 48 * 60 * 60 * 1000;
  const today = clock.format(low);
  // The first instant in the next local day can move with offset changes.
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (clock.format(mid) === today) low = mid;
    else high = mid;
  }
  return { day: clock.format(high), timeZone: zone, startsAt: new Date(high).toISOString() };
}

function warmupOpen(open: { kind: string; id: string; rev: number } | null | undefined): WarmupOpen | null {
  return open && (open.kind === 'activity' || open.kind === 'pack') ? { kind: open.kind, id: open.id, rev: open.rev } : null;
}

export function planTomorrowWarmup(
  target: ReturnType<typeof tomorrowWarmupDay>, input: TodayInput | null,
  focus?: Pick<TodayInput['candidates'][number], 'id' | 'open'>,
): TomorrowWarmup {
  const { day, timeZone, startsAt } = target;
  const next = { day, timeZone };
  if (!input) return { ...next, state: 'unavailable' };

  const rules = input.rules ?? [];
  const activeLock = rules.find(rule =>
    rule.kind === 'lock' && rule.date === day && rule.warmup?.timeZone === timeZone);
  const { rules: admittedRules, warmup } = todayWarmupRules(rules, day, timeZone, input.candidates);
  const candidate = input.candidates.find(item => item.id === warmup);
  // Use tomorrow's time constraints. The closing device's filters and model ranking
  // do not carry over into the first step.
  const { duration: _duration, contentOrder: _order, ...planning } = input;
  const tomorrow = planToday({ ...planning, now: startsAt, timeZone, mode: 'any', rules: admittedRules });
  if (tomorrow.day !== day) return { ...next, state: 'unavailable' };
  if (activeLock) {
    const open = warmupOpen(candidate?.open);
    if (!candidate || !open) return { ...next, state: 'unavailable' };
    if (tomorrow.warmup !== candidate.id) return { ...next, state: 'empty' };
    return { ...next, state: 'locked', activityId: candidate.id, title: candidate.title,
      minutes: candidate.minutes, open };
  }
  if (!tomorrow.items.length) return { ...next, state: 'empty' };
  const eligible = new Map(input.candidates.filter(item => item.minutes <= 3 && warmupOpen(item.open))
    .map(item => [item.id, item]));
  const suggestions: AvailableWarmup[] = [];
  for (const id of new Set([...tomorrow.items.map(({ candidate }) => candidate.id), ...tomorrow.shortlist])) {
    const candidate = eligible.get(id);
    const open = warmupOpen(candidate?.open);
    if (candidate && open) suggestions.push({ ...next, state: 'suggested', activityId: id, title: candidate.title,
      minutes: candidate.minutes, open });
    // At most one item can be in focus, including after a local swap or offline reorder.
    if (suggestions.length === 2) break;
  }
  if (!suggestions.length) return { ...next, state: 'empty' };
  const choice = suggestions.find(s => s.activityId !== focus?.id || s.open.id !== focus.open?.id ||
    s.open.kind !== focus.open.kind || s.open.rev !== focus.open.rev);
  return choice ? { ...choice, suggestions } : { ...next, state: 'empty', suggestions };
}
