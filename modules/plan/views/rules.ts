import { ALL_CURRICULUM_TRACKS, type CurriculumTrack, type SubjectTrackRecipe, type TrackBudgetRule } from './asymmetric-recipe.ts';
import { date, instant, integer, object, oneOf, text } from './validation.ts';

export class TomorrowWarmupConflict extends Error {}
export const planRuleType = 'plan.rule';
export const undoOnboardingCommand = 'plan.undoOnboardingWorkspace';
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
  | { kind: 'storm'; date: string; until: string; note: string; severity: 'overload' | 'missed_class' };

function boundedOptional(value: unknown, max: number, msg: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = text(value).trim();
  if (trimmed.length > max) throw new Error(msg);
  return trimmed;
}

function parseRecipeRule(input: unknown): SubjectTrackRecipe {
  const raw = object(input);
  const recipeId = text(raw.recipeId).trim();
  const subjectLabel = text(raw.subjectLabel).trim();
  if (recipeId.length > 120 || subjectLabel.length > 160) throw new Error('配方名称过长。');
  const totalBudgetMinutes = integer(raw.totalBudgetMinutes, 5, 720);
  if (!Array.isArray(raw.tracks) || !raw.tracks.length || raw.tracks.length > ALL_CURRICULUM_TRACKS.length) {
    throw new Error('需要 1 到 4 条有效轨道配置。');
  }
  const seen = new Set<CurriculumTrack>();
  const tracks: TrackBudgetRule[] = raw.tracks.map(entry => {
    const item = object(entry);
    const track = oneOf(item.track, ALL_CURRICULUM_TRACKS);
    if (seen.has(track)) throw new Error('配方轨道不能重复。');
    seen.add(track);
    if (typeof item.enabled !== 'boolean') throw new Error('轨道开关必须为布尔值。');
    const maxMinutes = integer(item.maxMinutes, 0, 720);
    const minMinutes = item.minMinutes === undefined ? undefined : integer(item.minMinutes, 0, maxMinutes);
    return { track, maxMinutes, ...(minMinutes !== undefined ? { minMinutes } : {}), revisitDays: integer(item.revisitDays, 1, 90), enabled: item.enabled };
  });
  if (!tracks.some(t => t.enabled && t.maxMinutes > 0)) throw new Error('至少需要启用一条时长大于 0 的学习轨道。');
  const studyStage = boundedOptional(raw.studyStage, 120, '阶段说明过长。');
  const targetLevel = boundedOptional(raw.targetLevel, 120, '目标层级过长。');
  let inScopeTopics: readonly string[] | undefined;
  if (raw.inScopeTopics !== undefined) {
    if (!Array.isArray(raw.inScopeTopics) || raw.inScopeTopics.length > 200) throw new Error('范围主题列表无效。');
    inScopeTopics = raw.inScopeTopics.map(topic => text(topic).trim());
  }
  return {
    recipeId, subjectLabel, totalBudgetMinutes, tracks,
    ...(studyStage !== undefined ? { studyStage } : {}),
    ...(targetLevel !== undefined ? { targetLevel } : {}),
    ...(inScopeTopics !== undefined ? { inScopeTopics } : {}),
  };
}

function parseExamRule(r: Record<string, unknown>): Extract<PlanRule, { kind: 'exam' }> {
  if (!Array.isArray(r.scope) || !Array.isArray(r.weights)) throw new Error('需要考试范围与权重列表。');
  const scope = r.scope.map(text);
  const topics = new Set(scope);
  let total = 0;
  const weights = r.weights.map(raw => {
    const item = object(raw);
    const topic = text(item.topic);
    const weight = integer(item.weight, 0, 100);
    total += weight;
    return { topic, weight };
  });
  if (total > 100 || weights.some(w => !topics.has(w.topic)) || new Set(weights.map(w => w.topic)).size !== weights.length) {
    throw new Error('范围、权重不一致。');
  }
  return {
    kind: 'exam', date: date(r.date), scope, weights,
    ...(r.title === undefined ? {} : { title: text(r.title) }),
    ...(r.maximumScore === undefined ? {} : { maximumScore: integer(r.maximumScore, 1, 10_000) }),
  };
}

function parseSessionRule(r: Record<string, unknown>): Extract<PlanRule, { kind: 'session' }> {
  const ruleDate = date(r.date);
  const expiresAt = instant(r.expiresAt);
  const offsetMs = Date.parse(expiresAt) - Date.parse(`${ruleDate}T00:00:00.000Z`);
  if (offsetMs < -14 * 3_600_000 || offsetMs > 38 * 3_600_000) {
    throw new Error('单日会话状态（session）有效期不能超过 24 小时。');
  }
  return {
    kind: 'session', date: ruleDate, expiresAt, minutes: integer(r.minutes, 0, 1440),
    condition: oneOf(r.condition, ['time', 'tired', 'anxious']),
  };
}

export function planRule(input: unknown): PlanRule {
  const r = object(input);
  switch (r.kind) {
    case 'exam':
      return parseExamRule(r);
    case 'schoolwork':
      return { kind: r.kind, date: date(r.date), topic: text(r.topic), minutes: integer(r.minutes, 1, 1440) };
    case 'progress':
      return { kind: r.kind, topic: text(r.topic), stage: oneOf(r.stage, ['current', 'preview']) };
    case 'window': {
      const start = integer(r.start, 0, 1439);
      return { kind: r.kind, weekday: r.weekday === null ? null : integer(r.weekday, 0, 6), start, end: integer(r.end, start + 1, 1440) };
    }
    case 'daily_budget':
      return { kind: r.kind, minutes: integer(r.minutes, 1, 720) };
    case 'rest_weekday':
      return { kind: r.kind, weekday: integer(r.weekday, 0, 6) };
    case 'session':
      return parseSessionRule(r);
    case 'rest':
    case 'exception':
    case 'roam':
      return { kind: r.kind, date: date(r.date) };
    case 'lock': {
      const lock = { kind: r.kind, date: date(r.date), activityId: text(r.activityId) } as const;
      if (r.warmup === undefined) return lock;
      const warmup = object(r.warmup);
      const open = object(warmup.open);
      return {
        ...lock,
        warmup: {
          timeZone: warmupTimeZone(warmup.timeZone),
          open: { kind: oneOf(open.kind, ['activity', 'pack']), id: text(open.id), rev: integer(open.rev, 1, 2147483647) },
        },
      };
    }
    case 'defer':
      return { kind: r.kind, until: date(r.until), activityId: text(r.activityId) };
    case 'replace': {
      const activityId = text(r.activityId);
      const replacementId = text(r.replacementId);
      if (activityId === replacementId) throw new Error('请选择不同的活动。');
      return { kind: r.kind, date: date(r.date), activityId, replacementId };
    }
    case 'campaign':
      return { kind: r.kind, campaign: oneOf(r.campaign, ['steady', 'sprint', 'recovery']) };
    case 'recipe':
      return { kind: r.kind, recipe: parseRecipeRule(r.recipe) };
    case 'drip_revoke': {
      const dripId = text(r.dripId).trim();
      const conceptId = text(r.conceptId).trim();
      if (dripId.length > 200 || conceptId.length > 160) throw new Error('微卡析出标识过长。');
      return { kind: r.kind, dripId, conceptId };
    }
    case 'storm': {
      const ruleDate = date(r.date);
      const until = date(r.until);
      if (until < ruleDate) throw new Error('临时风暴结束日期不能早于开始日期。');
      const note = text(r.note).trim();
      if (note.length > 240) throw new Error('临时风暴说明过长。');
      return { kind: r.kind, date: ruleDate, until, note, severity: oneOf(r.severity, ['overload', 'missed_class']) };
    }
    default:
      throw new Error('无法识别的规划约束。');
  }
}

export function warmupTimeZone(value: unknown) {
  const zone = text(value);
  if (!/^[a-zA-Z][a-zA-Z0-9_+/-]*$/.test(zone)) throw new Error('需要命名时区。');
  new Intl.DateTimeFormat('en', { timeZone: zone });
  return zone;
}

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
