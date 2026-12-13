import rule from '../facts/rule.ts';
import type { SubjectTrackRecipe } from './asymmetric-recipe.ts';

export class TomorrowWarmupConflict extends Error {}
export const planRuleType = rule.type;
export type WarmupOpen = { kind: 'activity' | 'pack'; id: string; rev: number };
type WarmupLock = { timeZone: string; open: WarmupOpen };
export type Campaign = 'steady' | 'sprint' | 'recovery';
export type PlanRule =
  | { kind: 'exam'; date: string; title?: string; maximumScore?: number; scope: string[]; weights: { topic: string; weight: number }[] }
  | { kind: 'schoolwork'; date: string; minutes: number; topic: string }
  | { kind: 'progress'; topic: string; stage: 'current' | 'preview' }
  | { kind: 'window'; weekday: number | null; start: number; end: number }
  | { kind: 'daily_budget'; minutes: number }
  | { kind: 'exception' | 'rest'; date: string }
  | { kind: 'rest_weekday'; weekday: number }
  | { kind: 'session'; date: string; expiresAt: string; minutes: number; condition: 'time' | 'tired' | 'anxious' }
  | { kind: 'lock'; date: string; activityId: string; warmup?: WarmupLock }
  | { kind: 'defer'; until: string; activityId: string }
  | { kind: 'replace'; date: string; activityId: string; replacementId: string }
  | { kind: 'campaign'; campaign: Campaign }
  | { kind: 'recipe'; recipe: SubjectTrackRecipe }
  | { kind: 'drip_revoke'; dripId: string; conceptId: string }
  | { kind: 'roam'; date: string }
  | { kind: 'standard_rhythm'; date: string }
  | { kind: 'storm'; date: string; until: string; note: string; severity: 'overload' | 'missed_class' };

export function savedRecipe(rules: readonly PlanRule[]) {
  return rules.findLast(r => r.kind === 'recipe')?.recipe ?? null;
}

export function isProtectedToday(
  item: { id: string; state?: string; date?: string }, locked: ReadonlySet<string>, day: string | undefined,
) {
  return locked.has(item.id) || item.state === 'in-progress' || (item.state === 'completed' && item.date === day);
}

export function sameWarmupOpen(a: { kind: string; id: string; rev: number } | null, b: WarmupOpen) {
  return a !== null && a.kind === b.kind && a.id === b.id && a.rev === b.rev;
}

export function todayWarmupRules(
  rules: readonly PlanRule[], day: string, timeZone: string,
  candidates: readonly { id: string; open?: { kind: string; id: string; rev: number } | null; refused?: boolean; minutes?: number }[],
): { rules: PlanRule[]; warmup: string | null } {
  const ordinary: PlanRule[] = [];
  let selected: Extract<PlanRule, { kind: 'lock' }> | null = null;
  for (const rule of rules) {
    if (rule.kind !== 'lock' || !rule.warmup) {
      ordinary.push(rule);
      continue;
    }
    const { open } = rule.warmup;
    if (rule.date === day && rule.warmup.timeZone === timeZone && candidates.some(
      c => c.id === rule.activityId && !c.refused && (c.minutes === undefined || c.minutes <= 3) && sameWarmupOpen(c.open ?? null, open),
    )) {
      selected ??= rule;
    }
  }
  if (selected) ordinary.push(selected);
  return { rules: ordinary, warmup: selected?.activityId ?? null };
}

export function revokedDripIdsFromRules(rules: readonly PlanRule[]): ReadonlySet<string> {
  return new Set(rules.filter((r): r is Extract<PlanRule, { kind: 'drip_revoke' }> => r.kind === 'drip_revoke').map(r => r.dripId));
}
