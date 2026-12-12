import type { CanonicalEvidenceSliceV1 } from '@mangekyo/kernel';
import { ALL_CURRICULUM_TRACKS, candidateTrackFor, type CurriculumTrack, type SubjectTrackRecipe } from './asymmetric-recipe.ts';
import { examForecast, reviewExamScore, type ExamScoreObservation, type FrozenExamForecast } from './exam-forecast.ts';
import { deriveExamTaper, examTaperReviewTopics, permitsExamTaperSuggestion } from './exam-taper.ts';
import { freshMaterialSummary, freshMaterialWindowDays, type FreshMaterialSummary } from './fresh-materials.ts';
import type { GoalStatus } from './goal-values.ts';
import { packCandidates } from './offline-pack.ts';
import { pendingCorrectionSummary, type PendingCorrectionSummary } from './pending-corrections.ts';
import { todayWarmupRules, type Campaign, type PlanRule } from './rules.ts';
import { activeStormRule } from './school-copilot.ts';
import { matchesC5Refusal, type TodayC5Signals } from './today-c5-signals.ts';
import { DAY_MS, instant, integer, oneOf } from './validation.ts';

export { projectFreshMaterialCandidates } from './fresh-materials.ts';
export { projectGraphAndBankCandidates } from './graph-candidates.ts';
export { projectPendingCorrectionCandidates } from './pending-corrections.ts';
export const planTodayDeriver = 'plan/today';
type CandidateUncertainty =
  | { readonly kind: 'interval'; readonly low: number; readonly high: number }
  | { readonly kind: 'unknown'; readonly reason: string; readonly needed: string };

export type PlanCandidate = {
  id: string; title: string; topic: string;
  kind: 'review' | 'probe' | 'counterexample' | 'exam' | 'recovery' | 'lesson';
  minutes: number; durationBasis: string; input: 'tap' | 'voice' | 'write';
  open: { kind: 'activity' | 'pack' | 'material' | 'vocab'; id: string; rev: number } | null;
  reason: string; evidence: readonly string[]; delayImpact: string;
  goalId?: string; retention?: number; information?: number; uncertainty?: CandidateUncertainty;
  excludedFromProbePool?: boolean; highConfidenceWrong?: boolean; refused?: boolean;
  state?: 'in-progress' | 'completed'; date?: string; draftRef?: string;
  returnProbeResult?: 'correct' | 'incorrect' | 'unknown';
  pendingCorrection?: PendingCorrectionSummary; freshMaterial?: FreshMaterialSummary;
  firstCut?: { readonly href: string };
  examPrep?: { kind: 'archetype'; coveredQuestionCount: number } | { kind: 'first-aid' | 'timed' };
  linkedQuestionCount?: number;
};

const durationMinutes = { '3min': 3, '5min': 5, '15min': 15, '30min+': 30, '45min+': 45 } as const;
export type TodayDuration = keyof typeof durationMinutes;
export type TodayInput = {
  now: string; timeZone: string; constraints: CanonicalEvidenceSliceV1['constraints']; candidates: readonly PlanCandidate[];
  goal?: { id: string; text: string | null; status: GoalStatus }; rules?: readonly PlanRule[];
  lastOpenedAt?: string; mode?: 'one-hand' | 'voice' | 'any'; duration?: TodayDuration; reducedPressure?: boolean;
  contentOrder?: readonly string[]; includeBuiltinPacks?: boolean; frozenExamForecast?: FrozenExamForecast;
  examScore?: ExamScoreObservation; lastCompletedByTrack?: Readonly<Partial<Record<CurriculumTrack, string>>>;
  explicitProbeOptIn?: boolean; c5Signals?: TodayC5Signals; roamMode?: boolean;
};

export function todayDuration(value: string | null): { duration?: TodayDuration } {
  return value === null ? {} : { duration: oneOf(value, ['3min', '5min', '15min', '30min+', '45min+']) };
}

const days = (first: string, last: string) => (Date.parse(last) - Date.parse(first)) / DAY_MS;

function localClock(at: string, zone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(instant(at)));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)!.value;
  return { day: `${get('year')}-${get('month')}-${get('day')}`, minute: Number(get('hour')) * 60 + Number(get('minute')) };
}

function availableWindows(rules: readonly PlanRule[], day: string, minute: number) {
  const windows = rules.filter((r): r is Extract<PlanRule, { kind: 'window' }> => r.kind === 'window');
  if (!windows.length) return [1440 - minute];
  const weekday = new Date(day).getUTCDay();
  const merged: { start: number; end: number }[] = [];
  for (const r of windows.filter(w => w.weekday === null || w.weekday === weekday).sort((a, b) => a.start - b.start)) {
    const start = Math.max(r.start, minute);
    if (start >= r.end) continue;
    const prev = merged.at(-1);
    if (prev && start <= prev.end) prev.end = Math.max(prev.end, r.end);
    else merged.push({ start, end: r.end });
  }
  return merged.map(w => w.end - w.start);
}

type ExamSummaryBase = {
  readonly date: string; readonly title: string | null; readonly scope: readonly string[];
  readonly weights: readonly { readonly topic: string; readonly weight: number }[];
};
export type ProjectedExamMilestone = ExamSummaryBase & {
  readonly daysUntil: number; readonly maximumScore?: number; readonly status: 'upcoming' | 'today' | 'recent_past' | 'past';
};
export type TodayExamSchedule = {
  readonly next: (ExamSummaryBase & { readonly daysToExam: number }) | null;
  readonly recent: (ExamSummaryBase & { readonly daysSinceExam: number }) | null;
  readonly entries: readonly ProjectedExamMilestone[];
};

function examPolicy(rules: readonly PlanRule[], day: string) {
  const exams = rules
    .filter((r): r is Extract<PlanRule, { kind: 'exam' }> => r.kind === 'exam')
    .sort((a, b) => a.date.localeCompare(b.date));
  const next = exams.find(e => e.date >= day);
  const previous = [...exams].reverse().find(e => e.date < day);
  const nextDays = next ? days(day, next.date) : null;
  const automatic: Campaign =
    nextDays !== null && nextDays <= 14 ? 'sprint' : previous && days(previous.date, day) <= 2 ? 'recovery' : 'steady';
  const savedCampaign = rules.findLast((r): r is Extract<PlanRule, { kind: 'campaign' }> => r.kind === 'campaign')?.campaign;
  const staleWindowOverride =
    (nextDays !== null && nextDays <= 3 && savedCampaign === 'steady') ||
    (nextDays === null && automatic === 'recovery' && savedCampaign === 'sprint');
  const campaign = savedCampaign && !staleWindowOverride ? savedCampaign : automatic;
  const baseOf = (e: Extract<PlanRule, { kind: 'exam' }>): ExamSummaryBase => ({
    date: e.date, title: e.title ?? null, scope: e.scope, weights: e.weights,
  });
  const entries: ProjectedExamMilestone[] = exams.map(e => {
    const delta = Math.round(days(day, e.date));
    const status: ProjectedExamMilestone['status'] = delta > 0 ? 'upcoming' : delta === 0 ? 'today' : delta >= -7 ? 'recent_past' : 'past';
    return { ...baseOf(e), daysUntil: delta, ...(e.maximumScore !== undefined ? { maximumScore: e.maximumScore } : {}), status };
  });
  const examSchedule: TodayExamSchedule = {
    next: next ? { ...baseOf(next), daysToExam: Math.round(days(day, next.date)) } : null,
    recent: previous ? { ...baseOf(previous), daysSinceExam: Math.round(days(previous.date, day)) } : null,
    entries,
  };
  return { exam: campaign === 'recovery' ? (next?.date === day ? next : previous) : next, campaign, examSchedule };
}

function sprintPriority(c: PlanCandidate, inScope: boolean, scopeKnown: boolean) {
  if (scopeKnown && !inScope) return null;
  const prep = c.examPrep;
  if (prep?.kind === 'archetype' && prep.coveredQuestionCount > 1) {
    return {
      boost: 55 + 5 * Math.min(prep.coveredQuestionCount, 12),
      reason: `高频母题，已有 ${prep.coveredQuestionCount} 道原卷题关联。`,
    };
  }
  if (prep?.kind === 'first-aid' && c.minutes <= 3) return { boost: 70, reason: '可在三分钟内重看已备好的急救卡。' };
  if (prep?.kind === 'timed') return { boost: 55, reason: '考前做一次已备好的限时模拟。' };
  return null;
}

const returnProbeLimit = 2;
const isReturnProbe = (c: PlanCandidate) => c.kind === 'probe' || c.kind === 'counterexample';
type Ranked = { candidate: PlanCandidate; score: number; why: string[] };
type TrackRecord = Record<CurriculumTrack, number>;
const zeroTracks = (): TrackRecord => ({ memory: 0, fluency: 0, construction: 0, context_input: 0 });

function witnessedProbeResults(completed: readonly PlanCandidate[]) {
  const results = new Map<string, PlanCandidate | null>();
  for (const probe of completed) {
    const outcome = probe.returnProbeResult;
    if ((outcome !== 'correct' && outcome !== 'incorrect') || !probe.evidence.length) continue;
    const prev = results.get(probe.topic);
    if (prev === undefined) results.set(probe.topic, probe);
    else if (prev?.returnProbeResult !== outcome) results.set(probe.topic, null);
  }
  return results;
}

function computeTrackBudgets(
  recipe: SubjectTrackRecipe, day: string, pendingProtected: readonly PlanCandidate[],
  lastCompletedByTrack?: Readonly<Partial<Record<CurriculumTrack, string>>>,
) {
  const caps = zeroTracks(), floors = zeroTracks();
  const cooldownDays = new Map<CurriculumTrack, number>();
  for (const rule of recipe.tracks) {
    if (!rule.enabled || rule.maxMinutes <= 0) continue;
    caps[rule.track] = rule.maxMinutes;
    const lastDay = lastCompletedByTrack?.[rule.track];
    if (rule.revisitDays > 1 && lastDay && /^\d{4}-\d{2}-\d{2}$/.test(lastDay)) {
      const elapsed = days(lastDay, day);
      if (elapsed >= 0 && elapsed < rule.revisitDays) {
        cooldownDays.set(rule.track, rule.revisitDays);
        continue;
      }
    }
    if (rule.minMinutes && rule.minMinutes > 0) floors[rule.track] = Math.min(rule.maxMinutes, rule.minMinutes);
  }
  for (const item of pendingProtected) {
    const t = candidateTrackFor(item);
    caps[t] = Math.max(0, caps[t] - item.minutes);
    floors[t] = Math.max(0, floors[t] - item.minutes);
  }
  return { caps, floors, cooldownDays };
}

function bundle(
  pool: Ranked[], minutes: number, limit: number, windows: number[],
  trackCaps?: Readonly<TrackRecord>, trackFloors?: Readonly<TrackRecord>, preferredIds?: ReadonlySet<string>,
) {
  function fits(items: Ranked[], free: number[]): boolean {
    const [item, ...rest] = items;
    if (!item) return true;
    return free.some((size, i) => size >= item.candidate.minutes && fits(rest, free.map((v, idx) => (idx === i ? v - item.candidate.minutes : v))));
  }
  if (limit === 0 || !pool.length) return [];
  const groups = new Map<string, Ranked[]>();
  for (const item of pool) {
    const list = groups.get(item.candidate.topic) ?? [];
    list.push(item);
    groups.set(item.candidate.topic, list);
  }
  let states = new Map([['', { score: 0, items: [] as Ranked[], total: 0, byTrack: zeroTracks() }]]);
  for (const group of groups.values()) {
    const next = new Map(states);
    for (const held of states.values()) {
      for (const item of group) {
        const total = held.total + item.candidate.minutes;
        if (held.items.length >= limit || total > minutes) continue;
        let nextByTrack = held.byTrack;
        if (trackCaps) {
          const t = candidateTrackFor(item.candidate);
          const used = held.byTrack[t] + item.candidate.minutes;
          if (used > trackCaps[t]) continue;
          nextByTrack = { ...held.byTrack, [t]: used };
        }
        const items = [...held.items, item];
        const baseKey = windows.length === 1 ? `${items.length}/${total}` : items.map(i => i.candidate.minutes).sort((a, b) => a - b).join(',');
        const key = trackCaps ? `${baseKey}|${ALL_CURRICULUM_TRACKS.map(t => nextByTrack[t]).join(',')}` : baseKey;
        const score = held.score + item.score;
        if (score <= (next.get(key)?.score ?? -Infinity) || !fits(items, windows)) continue;
        next.set(key, { score, items, total, byTrack: nextByTrack });
      }
    }
    states = next;
  }
  const hasFloors = trackFloors !== undefined && ALL_CURRICULUM_TRACKS.some(t => trackFloors[t] > 0);
  const rankState = (s: { score: number; items: Ranked[]; byTrack: TrackRecord }) => {
    const pref = preferredIds?.size ? s.items.filter(i => preferredIds.has(i.candidate.id)).length : 0;
    if (!hasFloors || !trackFloors) return [pref, 0, 0, s.score] as const;
    let floorsMet = 0,
      floorMins = 0;
    for (const t of ALL_CURRICULUM_TRACKS) {
      const need = trackFloors[t];
      if (need > 0) {
        if (s.byTrack[t] >= need) floorsMet += 1;
        floorMins += Math.min(need, s.byTrack[t]);
      }
    }
    return [pref, floorsMet, floorMins, s.score] as const;
  };
  return [...states.values()]
    .reduce((best, s) => {
      const a = rankState(s),
        b = rankState(best);
      for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i]! > b[i]! ? s : best;
      return best;
    })
    .items.sort((a, b) => b.score - a.score);
}

type SchoolworkRule = Extract<PlanRule, { kind: 'schoolwork' }>;
type SessionRule = Extract<PlanRule, { kind: 'session' }>;
type Conflict = { constraints: string[]; options: string[] };
type Tradeoff = { activityId: string; reason: string };
type ExamTaper = NonNullable<ReturnType<typeof deriveExamTaper>>;
type TrackBudgets = ReturnType<typeof computeTrackBudgets>;
type Deadline = { ref: string; at: string; day: string };
type AddScore = (delta: number, note?: string) => void;

function buildCandidateCatalog(input: TodayInput) {
  const catalog = new Map<string, PlanCandidate>();
  for (const c of input.candidates) {
    if (catalog.has(c.id)) throw new Error('活动身份重复。');
    integer(c.minutes, 1, 1440);
    for (const p of [c.retention, c.information])
      if (p !== undefined && (!Number.isFinite(p) || p < 0 || p > 1)) throw new Error('预测或信息量超出范围。');
    if (c.examPrep?.kind === 'archetype') integer(c.examPrep.coveredQuestionCount, 1, Number.MAX_SAFE_INTEGER);
    if (c.pendingCorrection !== undefined) pendingCorrectionSummary(c.pendingCorrection);
    if (c.freshMaterial !== undefined) freshMaterialSummary(c.freshMaterial);
    catalog.set(c.id, c);
  }
  if (input.includeBuiltinPacks !== false) {
    for (const c of packCandidates()) if (!catalog.has(c.id)) catalog.set(c.id, c);
  }
  const explicitPackIds = new Set(input.candidates.filter(c => c.open?.kind === 'pack').map(c => c.id));
  return { catalog, explicitPackIds };
}

function deriveRuleContext(input: TodayInput, rules: readonly PlanRule[], day: string) {
  const sessions = rules.filter(
    (r): r is SessionRule => r.kind === 'session' && r.date === day && Date.parse(r.expiresAt) > Date.parse(input.now),
  );
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  const directiveResting = Boolean(input.c5Signals?.restWeekdays?.includes(weekday));
  const resting =
    directiveResting ||
    rules.some(
      r => ((r.kind === 'rest' || r.kind === 'exception') && r.date === day) || (r.kind === 'rest_weekday' && r.weekday === weekday),
    );
  const dailyBudgets = rules.filter((r): r is Extract<PlanRule, { kind: 'daily_budget' }> => r.kind === 'daily_budget');
  const stormActive = activeStormRule(rules, day) !== null;
  const roamActive = input.roamMode === true || rules.some(r => r.kind === 'roam' && r.date === day);
  const activeRecipe = rules.findLast((r): r is Extract<PlanRule, { kind: 'recipe' }> => r.kind === 'recipe')?.recipe ?? null;
  return { sessions, weekday, directiveResting, resting, dailyBudgets, stormActive, roamActive, activeRecipe };
}

function deriveBudgetPlan(
  input: TodayInput, rules: readonly PlanRule[], day: string, minute: number,
  timing: ReturnType<typeof deriveRuleContext>,
) {
  const rawWindows = availableWindows(rules, day, minute);
  const rawWindowTotal = rawWindows.reduce((a, b) => a + b, 0);
  const duration = input.duration ?? (input.mode === 'one-hand' ? '3min' : undefined);
  const presetMinutes = duration === undefined ? null : durationMinutes[duration];
  const presetCap = duration?.endsWith('+') ? null : presetMinutes;
  const deepAssumed = duration === '30min+' ? 60 : duration === '45min+' ? 90 : null;
  const adhocWindow = input.duration !== undefined && rawWindowTotal === 0 && !timing.resting && !timing.stormActive;
  const windows = adhocWindow ? [presetCap ?? Math.max(deepAssumed ?? presetMinutes ?? 30, 1440 - minute)] : rawWindows;
  const hasTimeRule =
    timing.sessions.length > 0 ||
    timing.dailyBudgets.length > 0 ||
    rules.some(r => r.kind === 'window') ||
    timing.resting ||
    timing.stormActive ||
    timing.activeRecipe !== null;
  const assumedMinutes =
    input.constraints.budget_min === null && !hasTimeRule && presetCap === null ? (deepAssumed ?? presetMinutes ?? 15) : null;
  const restDirectiveNote = timing.directiveResting ? input.c5Signals?.restDayNotices?.[0] : undefined;
  const budgetBasis = timing.stormActive
    ? '已开启校内突发保护：课外加餐预算归零，仅保留恢复项。'
    : timing.directiveResting
      ? restDirectiveNote
        ? `已按你的学习规则安排今日休息：${restDirectiveNote}`
        : '已按你的学习规则安排今日休息，不计欠账。'
      : adhocWindow
        ? `常规时段已过，按临时加练 ${presetMinutes} 分钟${duration?.endsWith('+') ? '以上' : ''}排程。`
        : input.constraints.budget_min !== null
          ? '本人时间预算'
          : assumedMinutes !== null
            ? `先排 ${assumedMinutes} 分钟`
            : '可用时间取本次模式、时段和本人约束。';
  const budgetMinutes = Math.min(
    integer(input.constraints.budget_min ?? assumedMinutes ?? 1440, 0, 1440),
    ...timing.sessions.map(s => s.minutes),
    ...timing.dailyBudgets.map(b => b.minutes),
    windows.reduce((a, b) => a + b, 0),
    presetCap ?? 1440,
    timing.activeRecipe ? timing.activeRecipe.totalBudgetMinutes : 1440,
    timing.resting || timing.stormActive ? 0 : 1440,
  );
  return { duration, presetMinutes, windows, assumedMinutes, budgetBasis, budgetMinutes };
}

function deriveSchoolwork(rules: readonly PlanRule[], day: string, taper: ExamTaper | null) {
  const upcomingSchoolwork = rules.filter(
    (r): r is SchoolworkRule => r.kind === 'schoolwork' && r.date >= day && days(day, r.date) <= 7,
  ).sort((a, b) => a.date.localeCompare(b.date));
  const homework = taper?.practice === 'none' ? [] : upcomingSchoolwork.filter(r => r.date === day);
  const schoolMinutes = homework.reduce((sum, r) => sum + r.minutes, 0);
  return { upcomingSchoolwork, homework, schoolMinutes };
}

function deriveConstraintContext(
  input: TodayInput, rules: readonly PlanRule[], catalog: ReadonlyMap<string, PlanCandidate>, day: string,
  campaign: Campaign, returning: boolean,
) {
  const locked = new Set(input.constraints.locks);
  const otherDayLocks = new Set<string>();
  const deferred = new Set<string>();
  const preferred = new Set<string>();
  for (const r of rules) {
    if (r.kind === 'lock' && !r.warmup) (r.date === day ? locked : otherDayLocks).add(r.activityId);
    if (r.kind === 'defer' && day < r.until) deferred.add(r.activityId);
    if (r.kind === 'replace' && r.date === day) {
      deferred.add(r.activityId);
      preferred.add(r.replacementId);
    }
  }
  const activeGoal = input.goal?.status === 'active' && input.goal.text ? input.goal.id : null;
  const deadlines: Deadline[] = input.constraints.deadlines.map(d => ({ ...d, day: localClock(d.at, input.timeZone).day }));
  const protectedItems = [...catalog.values()].filter(
    c => locked.has(c.id) || c.state === 'in-progress' || (c.state === 'completed' && c.date === day),
  );
  const protectedIds = new Set(protectedItems.map(c => c.id));
  const returnPlanning = returning && campaign !== 'recovery';
  const completedProbes = returnPlanning ? protectedItems.filter(c => c.state === 'completed' && c.date === day && isReturnProbe(c)) : [];
  const checkedTopics = new Set(completedProbes.map(c => c.topic));
  const probesLeft = returnProbeLimit - checkedTopics.size;
  const probing = returnPlanning && input.explicitProbeOptIn === true && probesLeft > 0;
  const probeResults = returnPlanning && !probing ? witnessedProbeResults(completedProbes) : null;
  const conflicts: Conflict[] = [];
  for (const r of rules) if (r.kind === 'replace' && r.date === day && protectedIds.has(r.activityId)) preferred.delete(r.replacementId);
  for (const id of locked)
    if (!catalog.get(id)?.open)
      conflicts.push({ constraints: [id, '锁定材料当前不可打开'], options: ['保留锁定', '检查活动授权或材料'] });
  const isDeferred = (id: string) => deferred.has(id) || deferred.has(id.replace(/@\d+$/, ''));
  for (const item of protectedItems)
    if (isDeferred(item.id))
      conflicts.push({ constraints: [item.id, '推迟或替换与保护状态冲突'], options: ['保留现场', '调整未开始的建议'] });
  const unresolvedLock = [...locked].some(id => !catalog.has(id));
  return {
    locked, otherDayLocks, deferred, preferred, conflicts, activeGoal, deadlines, protectedItems, protectedIds,
    returnPlanning, checkedTopics, probesLeft, probing, probeResults, isDeferred, unresolvedLock,
  };
}

function reserveProtectedItems(
  protectedItems: readonly PlanCandidate[], windows: readonly number[], budgetMinutes: number, schoolMinutes: number,
  conflicts: Conflict[],
) {
  const pendingProtected = protectedItems.filter(c => c.state !== 'completed').sort((a, b) => b.minutes - a.minutes);
  let reserved = pendingProtected.reduce((sum, c) => sum + c.minutes, 0);
  const freeWindows = [...windows];
  for (const item of pendingProtected) {
    freeWindows.sort((a, b) => a - b);
    const idx = freeWindows.findIndex(size => size >= item.minutes);
    if (idx >= 0) freeWindows[idx] = freeWindows[idx]! - item.minutes;
    else {
      freeWindows.length = 0;
      if (reserved + schoolMinutes <= budgetMinutes)
        conflicts.push({ constraints: [item.id, '连续时段不足'], options: ['保留原安排', '调整可用时段'] });
      break;
    }
  }
  return { pendingProtected, reserved, freeWindows };
}

function applyWarmup(params: {
  requestedWarmup: string | null; catalog: ReadonlyMap<string, PlanCandidate>; activeGoal: string | null; taper: ExamTaper | null;
  isDeferred: (id: string) => boolean; protectedItems: PlanCandidate[]; protectedIds: Set<string>; pendingProtected: PlanCandidate[];
  locked: Set<string>; freeWindows: number[]; budgetMinutes: number; reserved: number; schoolMinutes: number; unresolvedLock: boolean;
}) {
  const { catalog, activeGoal, taper, isDeferred, protectedItems, protectedIds, pendingProtected, locked, freeWindows } = params;
  let reserved = params.reserved;
  const anchor = params.requestedWarmup ? catalog.get(params.requestedWarmup) : undefined;
  let warmup: string | null = null;
  if (
    anchor?.open &&
    !anchor.state &&
    !isDeferred(anchor.id) &&
    (!anchor.goalId || anchor.goalId === activeGoal) &&
    !params.unresolvedLock &&
    freeWindows.length > 0 &&
    params.budgetMinutes >= reserved + params.schoolMinutes &&
    params.budgetMinutes > 0
  ) {
    const heldIdx = protectedItems.findIndex(i => i.id === anchor.id);
    const winIdx = freeWindows.findIndex(m => m >= anchor.minutes);
    if (
      heldIdx >= 0 ||
      ((!taper || permitsExamTaperSuggestion(taper, anchor)) &&
        winIdx >= 0 &&
        reserved + params.schoolMinutes + anchor.minutes <= params.budgetMinutes)
    ) {
      if (heldIdx >= 0) protectedItems.splice(heldIdx, 1);
      else {
        freeWindows[winIdx] = freeWindows[winIdx]! - anchor.minutes;
        reserved += anchor.minutes;
        pendingProtected.push(anchor);
        protectedIds.add(anchor.id);
        locked.add(anchor.id);
      }
      protectedItems.unshift(anchor);
      warmup = anchor.id;
    }
  }
  return { warmup, reserved };
}

type CandidateFilters = {
  input: TodayInput; taper: ExamTaper | null; locked: ReadonlySet<string>; otherDayLocks: ReadonlySet<string>;
  isDeferred: (id: string) => boolean; activeGoal: string | null; campaign: Campaign; probing: boolean;
  checkedTopics: ReadonlySet<string>; roamActive: boolean; recipeScope: ReadonlySet<string> | null; trackBudgets: TrackBudgets | null;
};

type ScoringContext = CandidateFilters & {
  catalog: ReadonlyMap<string, PlanCandidate>; probeResults: ReadonlyMap<string, PlanCandidate | null> | null;
  upcomingSchoolwork: readonly SchoolworkRule[]; deadlines: readonly Deadline[]; rules: readonly PlanRule[];
  exam: ReturnType<typeof examPolicy>['exam']; sessions: readonly SessionRule[]; duration: TodayDuration | undefined;
  presetMinutes: number | null; preferred: ReadonlySet<string>; day: string;
};

function isRankable(candidate: PlanCandidate, filters: CandidateFilters) {
  const {
    input, taper, locked, otherDayLocks, isDeferred, activeGoal, campaign, probing, checkedTopics, roamActive, recipeScope, trackBudgets,
  } = filters;
  if (
    (taper && !permitsExamTaperSuggestion(taper, candidate)) ||
    !candidate.open ||
    candidate.refused ||
    candidate.excludedFromProbePool ||
    !candidate.evidence.length ||
    candidate.state ||
    locked.has(candidate.id) ||
    otherDayLocks.has(candidate.id) ||
    isDeferred(candidate.id) ||
    (candidate.goalId && candidate.goalId !== activeGoal)
  )
    return false;
  if (
    (input.mode === 'one-hand' && candidate.input !== 'tap' && candidate.input !== 'voice') ||
    (input.mode === 'voice' && candidate.input !== 'voice')
  ) {
    return false;
  }
  if (!taper && (campaign === 'recovery') !== (candidate.kind === 'recovery')) return false;
  if (probing && (!isReturnProbe(candidate) || checkedTopics.has(candidate.topic))) return false;
  if (roamActive && (candidate.kind === 'exam' || candidate.kind === 'probe')) return false;
  if (input.c5Signals?.refusedTopics.length && matchesC5Refusal(candidate, input.c5Signals.refusedTopics)) return false;
  if (recipeScope && !recipeScope.has(candidate.topic)) return false;
  if (trackBudgets && trackBudgets.caps[candidateTrackFor(candidate)] < candidate.minutes) return false;
  return true;
}

function scoreEvidence(candidate: PlanCandidate, info: number, ctx: ScoringContext, add: AddScore) {
  if (info > 0)
    add(
      0,
      candidate.uncertainty?.kind === 'unknown' && candidate.uncertainty.reason === 'missing-independent-scored-evidence'
        ? `「${candidate.topic}」在这类题上的表现仍未知，可以先摸底。`
        : `本次辨别可补充对「${candidate.topic}」的判断。`,
    );
  if (candidate.highConfidenceWrong && candidate.kind === 'counterexample') add(45, '高信心错答后先做最小反例。');
  if (ctx.probing) add(70 * info, '长假后先摸底，再按结果重排。');
  const probe = ctx.probeResults?.get(candidate.topic);
  if (probe?.returnProbeResult === 'incorrect') add(30, `本轮摸底在「${candidate.topic}」答错，优先复查。`);
  else if (probe?.returnProbeResult === 'correct')
    add(-20, `本轮摸底已独立答对「${candidate.topic}」，可把时间先给其他主题。`);
  if (candidate.open?.kind === 'activity') add(18);
  if (candidate.open?.kind === 'vocab') add(36, '这是你亲自标为卡住的词，先回看一眼它所在的原句。');
  if (candidate.pendingCorrection) add(36, '已提交的作答还有未订正的错题或部分正确，先补上再学新内容。');
  if (candidate.freshMaterial) {
    const redPen = (candidate.freshMaterial.redPenErrorCount ?? 0) > 0;
    const recency = Math.max(0, 1 - Math.max(0, days(candidate.freshMaterial.savedAt, ctx.input.now)) / freshMaterialWindowDays);
    add(
      (redPen ? 26 : 20) + recency,
      redPen
        ? '刚交入的原件带有错题标记，优先从这里切入复盘。'
        : '刚交入的真实材料尚未衍生练习或对话，优先从这里接着学。',
    );
  }
  if (candidate.goalId) add(12, '对应当前学习目标。');
}

function scoreSchoolwork(candidate: PlanCandidate, ctx: ScoringContext, add: AddScore, tradeoffs: Tradeoff[]) {
  const school = ctx.upcomingSchoolwork.find(h => h.topic === candidate.topic);
  const dueBySchool = school && ctx.deadlines.some(d =>
    [candidate.id, candidate.goalId, candidate.topic].includes(d.ref) && d.day >= ctx.day && (d.day < school.date || d.day === ctx.day));
  if (school && !dueBySchool) {
    const reason = `${school.date} 的学校作业已覆盖「${school.topic}」。`;
    tradeoffs.push({ activityId: candidate.id, reason });
    if (school.date === ctx.day && candidate.kind === 'review' && candidate.open?.kind === 'activity' &&
        !candidate.pendingCorrection && !candidate.examPrep && !ctx.preferred.has(candidate.id)) return 'covered';
    add(-32, reason);
  }
  if (ctx.rules.some(r => r.kind === 'progress' && r.topic === candidate.topic)) add(8, '衔接当前校内进度或本人预习安排。');
  return 'eligible';
}

function scoreCampaign(candidate: PlanCandidate, ctx: ScoringContext, add: AddScore) {
  if (ctx.campaign === 'sprint' && !ctx.probing) {
    const inScope = ctx.exam?.scope.includes(candidate.topic) ?? false;
    if (inScope) add(10 + (ctx.exam?.weights.find(w => w.topic === candidate.topic)?.weight ?? 0) / 4, '属于考试范围。');
    const priority = sprintPriority(candidate, inScope, Boolean(ctx.exam?.scope.length));
    if (priority) add(priority.boost, priority.reason);
  }
  if (ctx.campaign === 'recovery') add(0, '考后只安排已有复盘，最多一项、十分钟，可直接休息。');
  if (
    ctx.deadlines.some(
      d => [candidate.id, candidate.goalId, candidate.topic].includes(d.ref) && days(ctx.day, d.day) >= 0 && days(ctx.day, d.day) <= 7,
    )
  )
    add(18, '对应期限在七天内。');
  if (ctx.sessions.some(s => s.condition !== 'time') && candidate.minutes <= 5) add(15, '当前时段选择短活动。');
}

function scoreModality(candidate: PlanCandidate, ctx: ScoringContext, add: AddScore) {
  if (ctx.duration?.endsWith('+') && ctx.presetMinutes !== null) {
    if (candidate.minutes >= ctx.presetMinutes) add(24, '适合当前长时段专注完成。');
    else if (candidate.minutes >= 15) add(10, '适合纳入本次长时段组合。');
  }
  if (ctx.roamActive) {
    if (candidate.open?.kind === 'material' || candidate.open?.kind === 'vocab' || candidate.kind === 'lesson')
      add(28, '今天只听不考：优先轻松阅读与听学。');
    else if (candidate.input === 'voice' || candidate.input === 'tap') add(14, '今天只听不考：优先低阻力条目。');
  }
  if (ctx.input.c5Signals) {
    const pref = ctx.input.c5Signals.preferredFormat;
    if (
      (pref === 'audio' && (candidate.input === 'voice' || candidate.open?.kind === 'vocab')) ||
      (pref === 'reading' && (candidate.open?.kind === 'material' || candidate.kind === 'lesson')) ||
      (pref === 'practice' && (candidate.kind === 'review' || candidate.kind === 'counterexample'))
    ) {
      add(12, '贴合你的学习形式偏好。');
    }
    if (ctx.input.c5Signals.rubricTopics.some(t => candidate.topic.includes(t) || candidate.title.includes(t)))
      add(8, '对应当前考纲与评分重点。');
    if (ctx.input.c5Signals.fatigueDetected && candidate.minutes <= 10) add(8, '当前偏向疲劳，优先短小条目。');
  }
}

function scorePersonalization(candidate: PlanCandidate, ctx: ScoringContext, add: AddScore) {
  if (ctx.preferred.has(candidate.id)) add(500, '本人选定的替换项。');
  const order = ctx.input.contentOrder?.indexOf(candidate.id) ?? -1;
  if (order >= 0) add(10 / (order + 1));
  const revisitCadence = ctx.trackBudgets?.cooldownDays.get(candidateTrackFor(candidate));
  if (
    revisitCadence &&
    !ctx.preferred.has(candidate.id) &&
    !candidate.pendingCorrection &&
    !candidate.freshMaterial &&
    !candidate.highConfidenceWrong
  ) {
    add(-24, `该轨道设为每 ${revisitCadence} 天复访，未满周期先让位给已到期轨道。`);
  }
}

function rankCandidate(candidate: PlanCandidate, ctx: ScoringContext, tradeoffs: Tradeoff[]): Ranked | null {
  if (!isRankable(candidate, ctx)) return null;
  const info = candidate.information ?? (candidate.retention === undefined ? 0 : 4 * candidate.retention * (1 - candidate.retention));
  const why = [candidate.reason];
  let score = 20 + 30 * info + (1 - (candidate.retention ?? 1)) * 12;
  const add: AddScore = (delta, note) => {
    score += delta;
    if (note) why.push(note);
  };
  scoreEvidence(candidate, info, ctx, add);
  if (scoreSchoolwork(candidate, ctx, add, tradeoffs) === 'covered') return null;
  scoreCampaign(candidate, ctx, add);
  scoreModality(candidate, ctx, add);
  scorePersonalization(candidate, ctx, add);
  const probe = ctx.probeResults?.get(candidate.topic);
  return {
    candidate: probe ? { ...candidate, evidence: [...new Set([...candidate.evidence, ...probe.evidence])] } : candidate,
    score,
    why,
  };
}

function rankCandidates(ctx: ScoringContext) {
  const pool: Ranked[] = [];
  const tradeoffs: Tradeoff[] = [];
  for (const candidate of [...ctx.catalog.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const ranked = rankCandidate(candidate, ctx, tradeoffs);
    if (ranked) pool.push(ranked);
  }
  return { pool, tradeoffs };
}

function selectTodayItems(params: {
  pool: Ranked[]; remaining: number; freeWindows: number[]; explicitPackIds: ReadonlySet<string>; preferred: ReadonlySet<string>;
  campaign: Campaign; probing: boolean; probesLeft: number; pendingProtectedCount: number; returnPlanning: boolean;
  protectedIds: ReadonlySet<string>; trackBudgets: TrackBudgets | null; conflicts: Conflict[];
}) {
  const feasible = params.pool.filter(
    p => p.candidate.minutes <= params.remaining && params.freeWindows.some(w => p.candidate.minutes <= w),
  );
  const prepared = feasible.filter(
    p => p.candidate.open?.kind !== 'pack' || params.explicitPackIds.has(p.candidate.id) || params.preferred.has(p.candidate.id),
  );
  const reentryFirstDay = params.returnPlanning && !params.probing;
  const slots = params.campaign === 'recovery' ? 1 : params.probing ? returnProbeLimit : reentryFirstDay ? 1 : 3;
  const freeSlots = Math.max(0, slots - (reentryFirstDay ? 0 : params.pendingProtectedCount));
  const limit = params.probing ? Math.min(params.probesLeft, freeSlots) : freeSlots;
  const basePool = prepared.length ? prepared : feasible;
  const reentryBase = reentryFirstDay ? basePool.filter(p => !isReturnProbe(p.candidate)) : basePool;
  const reentryShort = reentryFirstDay ? reentryBase.filter(p => p.candidate.minutes <= 8) : [];
  const selected = bundle(
    reentryFirstDay ? (reentryShort.length ? reentryShort : reentryBase) : reentryBase,
    reentryFirstDay && reentryShort.length ? Math.min(8, params.remaining) : params.remaining,
    limit,
    params.freeWindows,
    params.trackBudgets?.caps,
    params.trackBudgets?.floors,
    params.preferred,
  );
  for (const id of params.preferred) {
    if (!selected.some(i => i.candidate.id === id) && !params.protectedIds.has(id)) {
      params.conflicts.push({ constraints: [id, '替换项当前无法排入'], options: ['改选可用活动', '调整时间或休息'] });
    }
  }
  return { feasible, reentryFirstDay, selected };
}

function buildOverview(input: TodayInput, returning: boolean) {
  return returning
    ? {
        retained: [...new Set(input.candidates.filter(c => (c.retention ?? 0) >= 0.7).map(c => c.topic))],
        faded: [...new Set(input.candidates.filter(c => (c.retention ?? 1) < 0.5).map(c => c.topic))],
        unknown: [...new Set(input.candidates.filter(c => c.retention === undefined).map(c => c.topic))],
      }
    : null;
}

function assembleTodayPlan(params: {
  input: TodayInput; day: string; campaign: Campaign; examSchedule: TodayExamSchedule; exam: ReturnType<typeof examPolicy>['exam'];
  taper: ExamTaper | null; returning: boolean; reentryFirstDay: boolean; selected: Ranked[]; overview: ReturnType<typeof buildOverview>;
  forecast: ReturnType<typeof examForecast>; activeGoal: string | null; protectedItems: PlanCandidate[]; warmup: string | null;
  feasible: Ranked[]; tradeoffs: Tradeoff[]; resting: boolean; budgetMinutes: number; budgetBasis: string; assumedMinutes: number | null;
  schoolMinutes: number; reserved: number; conflicts: Conflict[];
}) {
  const actions = ['defer', 'replace', 'rest', 'lock'] as const;
  const items = params.selected.map(({ candidate, why }) => ({ candidate, why, actions }));
  return {
    day: params.day,
    campaign: params.campaign,
    examSchedule: params.examSchedule,
    ...(params.taper
      ? {
          examTaper: {
            stage: params.taper.stage,
            date: params.taper.date,
            title: params.taper.title ?? null,
            ...examTaperReviewTopics(params.taper, params.input.candidates),
          },
        }
      : {}),
    returning: params.returning,
    reentryConstraint: params.reentryFirstDay
      ? {
          active: true as const,
          maxExtraItems: 1,
          maxMinutes: Math.max(8, params.selected[0]?.candidate.minutes ?? 0),
          restOffered: true as const,
          suppressedOverdueCount: 0,
        }
      : null,
    overview: params.overview,
    forecast: params.forecast,
    scoreReview:
      params.campaign === 'recovery'
        ? reviewExamScore(params.exam, params.forecast, params.input.examScore, params.input.now)
        : null,
    activeGoal: params.activeGoal,
    protectedItems: params.protectedItems,
    warmup: params.warmup,
    items: params.input.reducedPressure ? [] : items,
    manualItems: params.input.reducedPressure ? items : [],
    shortlist: params.feasible.map(({ candidate }) => candidate.id),
    tradeoffs: params.tradeoffs,
    actions: params.taper?.practice === 'none' ? [] : actions,
    resting: params.resting,
    budgetMinutes: params.taper?.practice === 'none' ? 0 : params.budgetMinutes,
    budgetBasis: params.budgetBasis,
    assumedMinutes: params.assumedMinutes,
    schoolMinutes: params.schoolMinutes,
    totalMinutes:
      params.reserved + (params.input.reducedPressure ? [] : items).reduce((n, i) => n + i.candidate.minutes, 0),
    conflicts: params.conflicts,
  };
}

export function planToday(input: TodayInput) {
  const { day, minute } = localClock(input.now, input.timeZone);
  const taper = deriveExamTaper(input.rules ?? [], day);
  const { catalog, explicitPackIds } = buildCandidateCatalog(input);
  const { rules, warmup: requestedWarmup } = todayWarmupRules(input.rules ?? [], day, input.timeZone, [...catalog.values()]);
  const { exam, campaign, examSchedule } = examPolicy(rules, day);
  const timing = deriveRuleContext(input, rules, day);
  const returning = !taper && Boolean(input.lastOpenedAt) && days(localClock(input.lastOpenedAt!, input.timeZone).day, day) >= 7;
  const budget = deriveBudgetPlan(input, rules, day, minute, timing);
  const { upcomingSchoolwork, homework, schoolMinutes } = deriveSchoolwork(rules, day, taper);
  const constraints = deriveConstraintContext(input, rules, catalog, day, campaign, returning);
  const reservation = reserveProtectedItems(
    constraints.protectedItems,
    budget.windows,
    budget.budgetMinutes,
    schoolMinutes,
    constraints.conflicts,
  );
  const warmup = applyWarmup({
    requestedWarmup,
    catalog,
    activeGoal: constraints.activeGoal,
    taper,
    isDeferred: constraints.isDeferred,
    protectedItems: constraints.protectedItems,
    protectedIds: constraints.protectedIds,
    pendingProtected: reservation.pendingProtected,
    locked: constraints.locked,
    freeWindows: reservation.freeWindows,
    budgetMinutes: budget.budgetMinutes,
    reserved: reservation.reserved,
    schoolMinutes,
    unresolvedLock: constraints.unresolvedLock,
  });
  const freeMinutes = constraints.unresolvedLock ? 0 : Math.max(0, budget.budgetMinutes - warmup.reserved - schoolMinutes);
  const remaining = campaign === 'recovery' ? Math.min(10, freeMinutes) : freeMinutes;
  const activeRecipe = timing.activeRecipe;
  const enforceTracks = activeRecipe !== null && !constraints.probing && campaign !== 'recovery';
  const recipeScope = enforceTracks && activeRecipe.inScopeTopics !== undefined ? new Set(activeRecipe.inScopeTopics) : null;
  const trackBudgets = enforceTracks
    ? computeTrackBudgets(activeRecipe, day, reservation.pendingProtected, input.lastCompletedByTrack)
    : null;
  if (warmup.reserved + schoolMinutes > budget.budgetMinutes) {
    constraints.conflicts.push({
      constraints: [
        ...constraints.protectedItems.filter(c => c.state !== 'completed').map(c => c.id),
        ...homework.map(h => `${h.topic}作业 ${h.minutes} 分钟`),
        `可用 ${budget.budgetMinutes} 分钟`,
      ],
      options: ['保留已有安排并休息', '由本人调整可用时段或锁定项'],
    });
  }
  const { pool, tradeoffs } = rankCandidates({
    input,
    day,
    taper,
    catalog,
    locked: constraints.locked,
    otherDayLocks: constraints.otherDayLocks,
    isDeferred: constraints.isDeferred,
    activeGoal: constraints.activeGoal,
    campaign,
    probing: constraints.probing,
    checkedTopics: constraints.checkedTopics,
    roamActive: timing.roamActive,
    recipeScope,
    trackBudgets,
    probeResults: constraints.probeResults,
    upcomingSchoolwork,
    deadlines: constraints.deadlines,
    rules,
    exam,
    sessions: timing.sessions,
    duration: budget.duration,
    presetMinutes: budget.presetMinutes,
    preferred: constraints.preferred,
  });
  const selection = selectTodayItems({
    pool,
    remaining,
    freeWindows: reservation.freeWindows,
    explicitPackIds,
    preferred: constraints.preferred,
    campaign,
    probing: constraints.probing,
    probesLeft: constraints.probesLeft,
    pendingProtectedCount: reservation.pendingProtected.length,
    returnPlanning: constraints.returnPlanning,
    protectedIds: constraints.protectedIds,
    trackBudgets,
    conflicts: constraints.conflicts,
  });
  return assembleTodayPlan({
    input,
    day,
    campaign,
    examSchedule,
    exam,
    taper,
    returning,
    reentryFirstDay: selection.reentryFirstDay,
    selected: selection.selected,
    overview: buildOverview(input, returning),
    forecast: examForecast(exam, input.frozenExamForecast, input.now),
    activeGoal: constraints.activeGoal,
    protectedItems: constraints.protectedItems,
    warmup: warmup.warmup,
    feasible: selection.feasible,
    tradeoffs,
    resting: timing.resting,
    budgetMinutes: budget.budgetMinutes,
    budgetBasis: budget.budgetBasis,
    assumedMinutes: budget.assumedMinutes,
    schoolMinutes,
    reserved: warmup.reserved,
    conflicts: constraints.conflicts,
  });
}
