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
  | { kind: 'progress'; topic: string; stage: 'current' | 'preview';
      change?: { from: string; day: string; pauseDate?: string } }
  | { kind: 'window'; weekday: number | null; start: number; end: number }
  | { kind: 'daily_budget'; minutes: number }
  | { kind: 'rest' | 'roam' | 'standard_rhythm'; date: string }
  | { kind: 'rest_weekday'; weekday: number }
  | { kind: 'session'; date: string; expiresAt: string; minutes: number; condition: 'time' | 'tired' | 'anxious' }
  | { kind: 'lock'; date: string; activityId: string; warmup?: WarmupLock }
  | { kind: 'defer'; until: string; activityId: string }
  | { kind: 'replace'; date: string; activityId: string; replacementId: string }
  | { kind: 'campaign'; campaign: Campaign }
  | { kind: 'recipe'; recipe: SubjectTrackRecipe }
  | { kind: 'drip_revoke'; dripId: string; conceptId: string }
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

const asRecord = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const asText = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const isoDay = (value: unknown) => {
  const day = asText(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(`${day}T00:00:00Z`)) ? day : '';
};
const dayDistance = (day: string, target: string) =>
  Math.round((Date.parse(`${target}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000);
const weekdayLabel = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 6 ? '日一二三四五六'[value] : '';

/** Readable one-line projection of the structured rule used in automatic context. */
export function planRuleRecallText(input: unknown): string {
  const d = asRecord(input), kind = asText(d.kind);
  const date = isoDay(d.date), until = isoDay(d.until), topic = asText(d.topic), title = asText(d.title), note = asText(d.note);
  const minutes = typeof d.minutes === 'number' && Number.isFinite(d.minutes) ? d.minutes : null;
  const scope = Array.isArray(d.scope) ? d.scope.map(asText).filter(Boolean) : [];
  const weekday = weekdayLabel(d.weekday);
  switch (kind) {
    case 'schoolwork':
      return topic || date ? `校内作业：${topic}${date ? `（${date}${minutes !== null ? `，${minutes} 分钟` : ''}）` : ''}` : '';
    case 'storm': {
      const label = d.severity === 'missed_class' ? '缺课缓冲' : '临时过载保护';
      const range = date && until ? `（${date} 至 ${until}）` : date ? `（${date}）` : '';
      return `${label}${range}${note ? `：${note}` : ''}`;
    }
    case 'exam': {
      const label = title || scope.slice(0, 4).join('、');
      return label || date ? `考试：${label}${date ? `（${date}）` : ''}` : '';
    }
    case 'daily_budget':
      return minutes !== null ? `每日学习预算：${minutes} 分钟` : '';
    case 'rest_weekday':
      return weekday ? `每周休整日：周${weekday}（weekday=${d.weekday}）` : '';
    case 'rest':
      return date ? `休整日（${date}）` : '休整日';
    case 'roam':
      return date ? `自由漫游日（${date}）` : '自由漫游日';
    case 'progress':
      return topic ? `校内进度：${topic}${d.stage === 'preview' ? '（预习）' : ''}` : '';
    case 'campaign':
      return asText(d.campaign) ? `阶段节奏：${asText(d.campaign)}` : '';
    case 'session':
      return date && minutes !== null ? `单日状态（${date}，${minutes} 分钟）` : date ? `单日状态（${date}）` : '';
    default:
      return title || note || asText(d.summary) || asText(d.rule);
  }
}

/** Visible fields and effective range for authorization lists and on-demand source reads. */
export function planRuleDisplay(input: unknown): { readonly title: string; readonly text: string } {
  const d = asRecord(input), kind = asText(d.kind);
  const date = isoDay(d.date), until = isoDay(d.until), topic = asText(d.topic), title = asText(d.title), note = asText(d.note);
  const minutes = typeof d.minutes === 'number' && Number.isFinite(d.minutes) ? d.minutes : null;
  const scope = Array.isArray(d.scope) ? d.scope.map(asText).filter(Boolean) : [];
  const weights = Array.isArray(d.weights)
    ? d.weights.flatMap(raw => {
      const w = asRecord(raw), name = asText(w.topic), value = typeof w.weight === 'number' ? w.weight : null;
      return name && value !== null ? [`${name} ${value}%`] : [];
    })
    : [];
  switch (kind) {
    case 'schoolwork':
      return {
        title: `校内作业${topic ? `：${topic}` : ''}`,
        text: `主题：${topic || '未注明'}\n日期：${date || '未注明'}\n预计时长：${minutes ?? '未注明'} 分钟`,
      };
    case 'storm': {
      const label = d.severity === 'missed_class' ? '缺课缓冲' : '临时过载保护';
      return {
        title: label,
        text: `生效区间：${date || '未注明'} 至 ${until || '未注明'}\n类型：${asText(d.severity) || 'overload'}\n说明：${note || '无'}`,
      };
    }
    case 'exam':
      return {
        title: `考试：${title || scope.join('、') || date || '日程'}`,
        text: `标题：${title || '未注明'}\n日期：${date || '未注明'}\n范围：${scope.join('、') || '未注明'}\n权重：${weights.join('；') || '未注明'}`,
      };
    case 'daily_budget':
      return { title: '每日学习预算', text: `每日上限：${minutes ?? '未注明'} 分钟` };
    case 'rest_weekday':
      return { title: '每周休整日', text: `休整日：周${weekdayLabel(d.weekday)}（weekday=${d.weekday ?? '未注明'}）` };
    case 'rest':
      return { title: '休整日', text: `日期：${date || '未注明'}` };
    case 'roam':
      return { title: '自由漫游日', text: `日期：${date || '未注明'}` };
    case 'progress':
      return { title: '校内进度', text: `内容：${topic || '未注明'}\n阶段：${asText(d.stage) || 'current'}` };
    case 'campaign':
      return { title: '阶段节奏', text: `节奏：${asText(d.campaign) || '未注明'}` };
    case 'session':
      return {
        title: '单日状态',
        text: `日期：${date || '未注明'}\n有效至：${asText(d.expiresAt) || '未注明'}\n分钟：${minutes ?? '未注明'}\n条件：${asText(d.condition) || '未注明'}`,
      };
    case 'lock':
      return { title: '锁定安排', text: `日期：${date || '未注明'}\n活动：${asText(d.activityId) || '未注明'}` };
    case 'defer':
      return { title: '延后安排', text: `延至：${until || '未注明'}\n活动：${asText(d.activityId) || '未注明'}` };
    case 'replace':
      return { title: '替换安排', text: `日期：${date || '未注明'}\n替换：${asText(d.activityId)} → ${asText(d.replacementId)}` };
    case 'window':
      return { title: '可安排时段', text: `星期：${weekdayLabel(d.weekday) || '每天'}\n时段：${d.start ?? '未注明'}–${d.end ?? '未注明'}` };
    case 'recipe':
      return { title: '学习配方', text: `配方：${asText(asRecord(d.recipe).recipeId) || '未注明'}` };
    case 'standard_rhythm':
      return { title: '标准节律', text: `日期：${date || '未注明'}` };
    case 'drip_revoke':
      return { title: '撤回微卡析出', text: `微卡：${asText(d.dripId) || '未注明'}\n概念：${asText(d.conceptId) || '未注明'}` };
    default:
      return { title: title || '计划规则', text: note || asText(d.summary) || asText(d.rule) || JSON.stringify(d) };
  }
}

/** Local-day effectiveness for automatic context; on-demand sources still expose the stored range. */
export function planRuleActiveOn(input: unknown, day: string, nowMs = Date.now()): boolean {
  const d = asRecord(input), kind = asText(d.kind), date = isoDay(d.date), until = isoDay(d.until);
  if (kind === 'session') {
    const expiresAt = asText(d.expiresAt);
    return !expiresAt || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) > nowMs;
  }
  if (kind === 'exam') return !date || (date >= day && dayDistance(day, date) <= 14);
  if (kind === 'storm') return !(date && until) || (date <= day && day <= until);
  if (['schoolwork', 'rest', 'roam', 'standard_rhythm', 'lock', 'replace'].includes(kind)) {
    return !date || date >= day;
  }
  if (kind === 'defer') return !until || until >= day;
  return true;
}
