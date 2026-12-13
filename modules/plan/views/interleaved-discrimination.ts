import { activeStormRule, isRoamModeActive } from './school-copilot.ts';
import type { PlanRule } from './rules.ts';
import { DAY_MS, dayDistance, isValidIsoDay } from './validation.ts';

type Authorized = { purpose: readonly string[] };
export type InterleavedConcept = Authorized & {
  id: string;
  subject: string;
  beliefState: 'observed' | 'unknown' | 'prior_belief';
  stabilityDays: number | null;
  lastAttemptAt: string | null;
};
export type InterleavedEdge = Authorized & {
  kind: string; from: string; to: string; scope: string;
};
export type InterleavedQuestion = Authorized & {
  questionId: string; conceptId: string; prompt: string; chapterTitle: string; strategy: string;
  discriminator: { term: string; change: string; before: string; after: readonly string[] };
};
export type InterleavedContext = {
  now: string; day: string; rules: readonly PlanRule[]; mode: string | null;
  carePaused: boolean; lightDay: boolean; restDay: boolean; daysToExam: number | null;
  returned: boolean; activityDays: readonly string[]; lastInterleavedAt?: string;
};

const privateUses = new Set(['save_only', 'turn_only', 'turn-only', 'ephemeral_24h']);
export const permitsInterleaving = (purpose: readonly string[]) =>
  (purpose.includes('teaching') || purpose.includes('all')) &&
  !purpose.some(p => privateUses.has(p) || p.startsWith('turn-only:'));

export function interleavedQuiet(context: InterleavedContext) {
  const { now, rules, day, daysToExam, lastInterleavedAt } = context;
  if (context.carePaused || context.lightDay || context.restDay || context.returned) return true;
  if (daysToExam !== null && daysToExam >= 0 && daysToExam <= 2) return true;
  if (lastInterleavedAt && Date.parse(now) - Date.parse(lastInterleavedAt) < 7 * DAY_MS) return true;
  if (activeStormRule(rules, day) || isRoamModeActive(rules, day, context.mode).active) return true;
  const weekday = new Date(day).getUTCDay();
  if (rules.some(rule =>
    (rule.kind === 'rest_weekday' && rule.weekday === weekday) ||
    ((rule.kind === 'rest' || rule.kind === 'exception') && rule.date === day) ||
    (rule.kind === 'session' && rule.date === day && rule.condition !== 'time' && Date.parse(rule.expiresAt) > Date.parse(now))
  )) return true;
  // 回归后第二天起，仍从历史活动间隔辨认首周，不能只看上次打开时间。
  const days = [...new Set(context.activityDays.filter(d => isValidIsoDay(d) && d <= day))].sort();
  return days.some((date, i) => i > 0 && dayDistance(days[i - 1]!, date) >= 7 && dayDistance(date, day) < 7);
}

function eligible(q: InterleavedQuestion) {
  const d = q.discriminator;
  return permitsInterleaving(q.purpose) && d && d.after.length === 2 && d.after[0]?.trim() !== d.after[1]?.trim() &&
    [q.questionId, q.prompt, q.chapterTitle, q.strategy, d.term, d.change, d.before, ...d.after].every(s => s.trim());
}

export function buildInterleavedDiscriminationPack(input: {
  context: InterleavedContext; concepts: readonly InterleavedConcept[];
  edges: readonly InterleavedEdge[]; questions: readonly InterleavedQuestion[];
}) {
  if (interleavedQuiet(input.context)) return null;
  const now = Date.parse(input.context.now);
  const observed = new Map(input.concepts.filter(c =>
    permitsInterleaving(c.purpose) && c.subject.trim() && c.beliefState === 'observed' &&
    ((Number.isFinite(c.stabilityDays) && (c.stabilityDays ?? 0) >= 5) ||
      (c.lastAttemptAt && now - Date.parse(c.lastAttemptAt) >= 5 * DAY_MS))
  ).map(c => [c.id, c]));
  const pool = input.questions.filter(eligible);
  for (const edge of input.edges) {
    if (edge.kind !== 'confusable' || edge.from === edge.to || !permitsInterleaving(edge.purpose)) continue;
    const a = observed.get(edge.from);
    const b = observed.get(edge.to);
    if (!a || !b || a.subject !== b.subject) continue;
    for (const left of pool) {
      if (left.conceptId !== a.id) continue;
      const right = pool.find(q => q.conceptId === b.id && q.questionId !== left.questionId &&
        q.strategy.trim() !== left.strategy.trim() && q.prompt.trim() !== left.prompt.trim());
      if (!right) continue;
      return {
        focus: 'strategy_selection' as const, subject: a.subject, scope: edge.scope,
        items: [left, right] as const, minutes: 3 as const,
      };
    }
  }
  return null;
}

export type InterleavedPack = NonNullable<ReturnType<typeof buildInterleavedDiscriminationPack>>;
