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
import type { RollingLoadProjection } from './views/rolling-load.ts';

export { projectFreshMaterialCandidates } from './fresh-materials.ts';
export { projectGraphAndBankCandidates } from './graph-candidates.ts';
export { projectPendingCorrectionCandidates } from './pending-corrections.ts';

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
  examPrep?: { kind: 'archetype'; coveredQuestionCount: number } | { kind: 'first-aid' | 'timed' };
  linkedQuestionCount?: number;
};

const durationMinutes = { '3min': 3, '5min': 5, '15min': 15, '30min+': 30, '45min+': 45 } as const;
export type TodayDuration = keyof typeof durationMinutes;
export type TodayInput = {
  now: string; timeZone: string; constraints: CanonicalEvidenceSliceV1['constraints']; candidates: readonly PlanCandidate[];
  goal?: { id: string; text: string | null; status: GoalStatus }; rules?: readonly PlanRule[];
  lastOpenedAt?: string; mode?: 'one-hand' | 'voice' | 'any'; duration?: TodayDuration; reducedPressure?: boolean;
  rollingLoad?: RollingLoadProjection | null;
  contentOrder?: readonly string[]; includeBuiltinPacks?: boolean; frozenExamForecast?: FrozenExamForecast;
  examScore?: ExamScoreObservation; lastCompletedByTrack?: Readonly<Partial<Record<CurriculumTrack, string>>>;
  explicitProbeOptIn?: boolean; c5Signals?: TodayC5Signals; roamMode?: boolean;
};

export function applyCandidateInformation(
  candidates: readonly PlanCandidate[],
  rankedCandidates: readonly { readonly ref: string; readonly info_gain: number; readonly uncertainty: CandidateUncertainty }[],
  pool: CanonicalEvidenceSliceV1['candidate_pool'],
): PlanCandidate[] {
  const screened = new Set(pool.map(c => c.ref));
  const info = new Map(rankedCandidates.map(r => [r.ref, r]));
  const explicitIds = new Set(candidates.map(c => c.id));
  const screenedPacks = packCandidates().filter(p => screened.has(p.id) && !explicitIds.has(p.id));
  return [...candidates, ...screenedPacks].map(c => {
    if (!screened.has(c.id)) return c;
    const row = info.get(c.id);
    if (!row) return { ...c, excludedFromProbePool: true };
    if (!c.open || c.refused || c.state || !c.evidence.length) return c;
    return { ...c, excludedFromProbePool: false, information: row.info_gain, uncertainty: row.uncertainty };
  });
}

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

export function sessionRule(now: string, timeZone: string, minutes: number, condition: 'time' | 'tired' | 'anxious', sessionEnd?: string): PlanRule {
  const day = localClock(now, timeZone).day;
  let low = Date.parse(now), high = low + 2 * DAY_MS;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (localClock(new Date(mid).toISOString(), timeZone).day === day) low = mid;
    else high = mid;
  }
  const end = Math.min(high, sessionEnd ? Date.parse(instant(sessionEnd)) : high);
  if (end <= Date.parse(now)) throw new Error('本次时段已结束。');
  return { kind: 'session', date: day, expiresAt: new Date(end).toISOString(), minutes: integer(minutes, 0, 1440), condition };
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

export function planToday(input: TodayInput) {
  const { day, minute } = localClock(input.now, input.timeZone);
  const taper = deriveExamTaper(input.rules ?? [], day);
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
  const { rules, warmup: requestedWarmup } = todayWarmupRules(input.rules ?? [], day, input.timeZone, [...catalog.values()]);
  const { exam, campaign, examSchedule } = examPolicy(rules, day);
  const returning = !taper && Boolean(input.lastOpenedAt) && days(localClock(input.lastOpenedAt!, input.timeZone).day, day) >= 7;
  const rawWindows = availableWindows(rules, day, minute);
  const rawWindowTotal = rawWindows.reduce((a, b) => a + b, 0);
  const sessions = rules.filter(
    (r): r is Extract<PlanRule, { kind: 'session' }> =>
      r.kind === 'session' && r.date === day && Date.parse(r.expiresAt) > Date.parse(input.now),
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

  const duration = input.duration ?? (input.mode === 'one-hand' ? '3min' : undefined);
  const presetMinutes = duration === undefined ? null : durationMinutes[duration];
  const presetCap = duration?.endsWith('+') ? null : presetMinutes;
  const deepAssumed = duration === '30min+' ? 60 : duration === '45min+' ? 90 : null;
  const adhocWindow = input.duration !== undefined && rawWindowTotal === 0 && !resting && !stormActive;
  const windows = adhocWindow ? [presetCap ?? Math.max(deepAssumed ?? presetMinutes ?? 30, 1440 - minute)] : rawWindows;
  const hasTimeRule =
    sessions.length > 0 || dailyBudgets.length > 0 || rules.some(r => r.kind === 'window') || resting || stormActive || activeRecipe !== null;
  const assumedMinutes =
    input.constraints.budget_min === null && !hasTimeRule && presetCap === null ? (deepAssumed ?? presetMinutes ?? 15) : null;
  const restDirectiveNote = directiveResting ? input.c5Signals?.restDayNotices?.[0] : undefined;
  const budgetBasis = stormActive
    ? '已开启校内突发保护：课外加餐预算归零，仅保留恢复项。'
    : directiveResting
      ? (restDirectiveNote ? `已按你的学习规则安排今日休息：${restDirectiveNote}` : '已按你的学习规则安排今日休息，不计欠账。')
      : adhocWindow
      ? `常规时段已过，按临时加练 ${presetMinutes} 分钟${duration?.endsWith('+') ? '以上' : ''}排程。`
      : input.constraints.budget_min !== null
        ? '本人时间预算'
        : assumedMinutes !== null
          ? `先排 ${assumedMinutes} 分钟`
          : '可用时间取本次模式、时段和本人约束。';
  const compressedDay = input.rollingLoad?.state === 'compressed' && !input.rollingLoad.overrideActive;
  const budgetMinutes = Math.min(
    integer(input.constraints.budget_min ?? assumedMinutes ?? 1440, 0, 1440),
    ...sessions.map(s => s.minutes),
    ...dailyBudgets.map(b => b.minutes),
    windows.reduce((a, b) => a + b, 0),
    presetCap ?? 1440,
    activeRecipe ? activeRecipe.totalBudgetMinutes : 1440,
    resting || stormActive ? 0 : 1440,
    compressedDay ? 30 : 1440,
  );

  const upcomingSchoolwork = rules.filter(
    (r): r is Extract<PlanRule, { kind: 'schoolwork' }> => r.kind === 'schoolwork' && days(day, r.date) >= 0 && days(day, r.date) <= 7,
  );
  const homework = taper?.practice === 'none' ? [] : upcomingSchoolwork.filter(r => r.date === day);
  const schoolMinutes = homework.reduce((sum, r) => sum + r.minutes, 0);

  const locked = new Set(input.constraints.locks);
  const otherDayLocks = new Set<string>(),
    deferred = new Set<string>(),
    preferred = new Set<string>();
  const conflicts: { constraints: string[]; options: string[] }[] = [];
  for (const r of rules) {
    if (r.kind === 'lock' && !r.warmup) (r.date === day ? locked : otherDayLocks).add(r.activityId);
    if (r.kind === 'defer' && day < r.until) deferred.add(r.activityId);
    if (r.kind === 'replace' && r.date === day) {
      deferred.add(r.activityId);
      preferred.add(r.replacementId);
    }
  }
  const activeGoal = input.goal?.status === 'active' && input.goal.text ? input.goal.id : null;
  const deadlines = input.constraints.deadlines.map(d => ({ ...d, day: localClock(d.at, input.timeZone).day }));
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

  for (const r of rules) if (r.kind === 'replace' && r.date === day && protectedIds.has(r.activityId)) preferred.delete(r.replacementId);
  for (const id of locked)
    if (!catalog.get(id)?.open) conflicts.push({ constraints: [id, '锁定材料当前不可打开'], options: ['保留锁定', '检查活动授权或材料'] });
  const isDeferred = (id: string) => deferred.has(id) || deferred.has(id.replace(/@\d+$/, ''));
  for (const item of protectedItems)
    if (isDeferred(item.id))
      conflicts.push({ constraints: [item.id, '推迟或替换与保护状态冲突'], options: ['保留现场', '调整未开始的建议'] });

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

  const unresolvedLock = [...locked].some(id => !catalog.has(id));
  const anchor = requestedWarmup ? catalog.get(requestedWarmup) : undefined;
  let warmup: string | null = null;
  if (
    anchor?.open &&
    !anchor.state &&
    !isDeferred(anchor.id) &&
    (!anchor.goalId || anchor.goalId === activeGoal) &&
    !unresolvedLock &&
    freeWindows.length > 0 &&
    budgetMinutes >= reserved + schoolMinutes &&
    budgetMinutes > 0
  ) {
    const heldIdx = protectedItems.findIndex(i => i.id === anchor.id);
    const winIdx = freeWindows.findIndex(m => m >= anchor.minutes);
    if (
      heldIdx >= 0 ||
      ((!taper || permitsExamTaperSuggestion(taper, anchor)) && winIdx >= 0 && reserved + schoolMinutes + anchor.minutes <= budgetMinutes)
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

  const freeMinutes = unresolvedLock ? 0 : Math.max(0, budgetMinutes - reserved - schoolMinutes);
  const remaining = campaign === 'recovery' ? Math.min(10, freeMinutes) : freeMinutes;
  const enforceTracks = activeRecipe !== null && !probing && campaign !== 'recovery';
  const recipeScope = enforceTracks && activeRecipe.inScopeTopics !== undefined ? new Set(activeRecipe.inScopeTopics) : null;
  const trackBudgets = enforceTracks ? computeTrackBudgets(activeRecipe, day, pendingProtected, input.lastCompletedByTrack) : null;
  if (reserved + schoolMinutes > budgetMinutes) {
    conflicts.push({
      constraints: [
        ...protectedItems.filter(c => c.state !== 'completed').map(c => c.id),
        ...homework.map(h => `${h.topic}作业 ${h.minutes} 分钟`),
        `可用 ${budgetMinutes} 分钟`,
      ],
      options: ['保留已有安排并休息', '由本人调整可用时段或锁定项'],
    });
  }

  const pool: Ranked[] = [];
  const tradeoffs: { activityId: string; reason: string }[] = [];
  const actions = ['defer', 'replace', 'rest', 'lock'] as const;
  for (const c of [...catalog.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    if (compressedDay && (c.kind === 'exam' || c.kind === 'lesson' || c.minutes > 15)) continue;
    if (
      (taper && !permitsExamTaperSuggestion(taper, c)) ||
      !c.open ||
      c.refused ||
      c.excludedFromProbePool ||
      !c.evidence.length ||
      c.state ||
      locked.has(c.id) ||
      otherDayLocks.has(c.id) ||
      isDeferred(c.id) ||
      (c.goalId && c.goalId !== activeGoal)
    )
      continue;
    if ((input.mode === 'one-hand' && c.input !== 'tap' && c.input !== 'voice') || (input.mode === 'voice' && c.input !== 'voice')) {
      continue;
    }
    if (!taper && (campaign === 'recovery') !== (c.kind === 'recovery')) continue;
    if (probing && (!isReturnProbe(c) || checkedTopics.has(c.topic))) continue;
    if (roamActive && (c.kind === 'exam' || c.kind === 'probe')) continue;
    if (input.c5Signals?.refusedTopics.length && matchesC5Refusal(c, input.c5Signals.refusedTopics)) continue;
    if (recipeScope && !recipeScope.has(c.topic)) continue;
    if (trackBudgets && trackBudgets.caps[candidateTrackFor(c)] < c.minutes) continue;

    const info = c.information ?? (c.retention === undefined ? 0 : 4 * c.retention * (1 - c.retention));
    const why = [c.reason];
    let score = 20 + 30 * info + (1 - (c.retention ?? 1)) * 12;
    const add = (delta: number, note?: string) => {
      score += delta;
      if (note) why.push(note);
    };

    if (info > 0)
      add(
        0,
        c.uncertainty?.kind === 'unknown' && c.uncertainty.reason === 'missing-independent-scored-evidence'
          ? `「${c.topic}」在这类题上的表现仍未知，可以先摸底。`
          : `本次辨别可补充对「${c.topic}」的判断。`,
      );
    if (c.highConfidenceWrong && c.kind === 'counterexample') add(45, '高信心错答后先做最小反例。');
    if (probing) add(70 * info, '长假后先摸底，再按结果重排。');
    const probe = probeResults?.get(c.topic);
    if (probe?.returnProbeResult === 'incorrect') add(30, `本轮摸底在「${c.topic}」答错，优先复查。`);
    else if (probe?.returnProbeResult === 'correct') add(-20, `本轮摸底已独立答对「${c.topic}」，可把时间先给其他主题。`);
    if (c.open.kind === 'activity') score += 18;
    if (c.open.kind === 'vocab') add(36, '这是你亲自标为卡住的词，先回看一眼它所在的原句。');
    if (c.pendingCorrection) add(36, '已提交的作答还有未订正的错题或部分正确，先补上再学新内容。');
    if (c.freshMaterial) {
      const redPen = (c.freshMaterial.redPenErrorCount ?? 0) > 0;
      const recency = Math.max(0, 1 - Math.max(0, days(c.freshMaterial.savedAt, input.now)) / freshMaterialWindowDays);
      add(
        (redPen ? 26 : 20) + recency,
        redPen ? '刚交入的原件带有错题标记，优先从这里切入复盘。' : '刚交入的真实材料尚未衍生练习或对话，优先从这里接着学。',
      );
    }
    if (c.goalId) add(12, '对应当前学习目标。');
    const school = upcomingSchoolwork.filter(h => h.topic === c.topic).sort((a, b) => a.date.localeCompare(b.date))[0];
    const dueBeforeSchool = school && deadlines.some(d => [c.id, c.goalId, c.topic].includes(d.ref) && d.day >= day && d.day < school.date);
    if (school && !dueBeforeSchool) {
      const reason = `${school.date} 的学校作业已覆盖「${school.topic}」，可留到作业时再检验。`;
      add(-32, reason);
      tradeoffs.push({ activityId: c.id, reason });
    }
    if (rules.some(r => r.kind === 'progress' && r.topic === c.topic)) add(8, '衔接当前校内进度或本人预习安排。');
    if (campaign === 'sprint' && !probing) {
      const inScope = exam?.scope.includes(c.topic) ?? false;
      if (inScope) add(10 + (exam?.weights.find(w => w.topic === c.topic)?.weight ?? 0) / 4, '属于考试范围。');
      const priority = sprintPriority(c, inScope, Boolean(exam?.scope.length));
      if (priority) add(priority.boost, priority.reason);
    }
    if (campaign === 'recovery') why.push('考后只安排已有复盘，最多一项、十分钟，可直接休息。');
    if (deadlines.some(d => [c.id, c.goalId, c.topic].includes(d.ref) && days(day, d.day) >= 0 && days(day, d.day) <= 7))
      add(18, '对应期限在七天内。');
    if (sessions.some(s => s.condition !== 'time') && c.minutes <= 5) add(15, '当前时段选择短活动。');
    if (duration?.endsWith('+') && presetMinutes !== null) {
      if (c.minutes >= presetMinutes) add(24, '适合当前长时段专注完成。');
      else if (c.minutes >= 15) add(10, '适合纳入本次长时段组合。');
    }
    if (roamActive) {
      if (c.open.kind === 'material' || c.open.kind === 'vocab' || c.kind === 'lesson') add(28, '今天只听不考：优先轻松阅读与听学。');
      else if (c.input === 'voice' || c.input === 'tap') add(14, '今天只听不考：优先低阻力条目。');
    }
    if (input.c5Signals) {
      const pref = input.c5Signals.preferredFormat;
      if (
        (pref === 'audio' && (c.input === 'voice' || c.open.kind === 'vocab')) ||
        (pref === 'reading' && (c.open.kind === 'material' || c.kind === 'lesson')) ||
        (pref === 'practice' && (c.kind === 'review' || c.kind === 'counterexample'))
      ) {
        add(12, '贴合你的学习形式偏好。');
      }
      if (input.c5Signals.rubricTopics.some(t => c.topic.includes(t) || c.title.includes(t))) add(8, '对应当前考纲与评分重点。');
      if (input.c5Signals.fatigueDetected && c.minutes <= 10) add(8, '当前偏向疲劳，优先短小条目。');
    }
    if (preferred.has(c.id)) add(500, '本人选定的替换项。');
    const order = input.contentOrder?.indexOf(c.id) ?? -1;
    if (order >= 0) score += 10 / (order + 1);
    const revisitCadence = trackBudgets?.cooldownDays.get(candidateTrackFor(c));
    if (revisitCadence && !preferred.has(c.id) && !c.pendingCorrection && !c.freshMaterial && !c.highConfidenceWrong) {
      add(-24, `该轨道设为每 ${revisitCadence} 天复访，未满周期先让位给已到期轨道。`);
    }
    pool.push({ candidate: probe ? { ...c, evidence: [...new Set([...c.evidence, ...probe.evidence])] } : c, score, why });
  }

  const feasible = pool.filter(p => p.candidate.minutes <= remaining && freeWindows.some(w => p.candidate.minutes <= w));
  const prepared = feasible.filter(
    p => p.candidate.open?.kind !== 'pack' || explicitPackIds.has(p.candidate.id) || preferred.has(p.candidate.id),
  );
  const reentryFirstDay = returnPlanning && !probing;
  const slots = campaign === 'recovery' ? 1 : probing ? returnProbeLimit : reentryFirstDay ? 1 : compressedDay ? 2 : 3;
  const freeSlots = Math.max(0, slots - (reentryFirstDay ? 0 : pendingProtected.length));
  const limit = probing ? Math.min(probesLeft, freeSlots) : freeSlots;
  const basePool = prepared.length ? prepared : feasible;
  const reentryBase = reentryFirstDay ? basePool.filter(p => !isReturnProbe(p.candidate)) : basePool;
  const reentryShort = reentryFirstDay ? reentryBase.filter(p => p.candidate.minutes <= 8) : [];
  const selected = bundle(
    reentryFirstDay ? (reentryShort.length ? reentryShort : reentryBase) : reentryBase,
    reentryFirstDay && reentryShort.length ? Math.min(8, remaining) : remaining,
    limit,
    freeWindows,
    trackBudgets?.caps,
    trackBudgets?.floors,
    preferred,
  );
  for (const id of preferred) {
    if (!selected.some(i => i.candidate.id === id) && !protectedIds.has(id)) {
      conflicts.push({ constraints: [id, '替换项当前无法排入'], options: ['改选可用活动', '调整时间或休息'] });
    }
  }
  const items = selected.map(({ candidate, why }) => ({ candidate, why, actions }));
  const overview = returning
    ? {
        retained: [...new Set(input.candidates.filter(c => (c.retention ?? 0) >= 0.7).map(c => c.topic))],
        faded: [...new Set(input.candidates.filter(c => (c.retention ?? 1) < 0.5).map(c => c.topic))],
        unknown: [...new Set(input.candidates.filter(c => c.retention === undefined).map(c => c.topic))],
      }
    : null;
  const forecast = examForecast(exam, input.frozenExamForecast, input.now);
  return {
    day, campaign, examSchedule,
    ...(taper ? { examTaper: { stage: taper.stage, date: taper.date, title: taper.title ?? null, ...examTaperReviewTopics(taper, input.candidates) } } : {}),
    returning,
    reentryConstraint: reentryFirstDay
      ? { active: true as const, maxExtraItems: 1, maxMinutes: Math.max(8, selected[0]?.candidate.minutes ?? 0), restOffered: true as const, suppressedOverdueCount: 0 }
      : null,
    overview, forecast,
    scoreReview: campaign === 'recovery' ? reviewExamScore(exam, forecast, input.examScore, input.now) : null,
    activeGoal, protectedItems, warmup,
    items: input.reducedPressure ? [] : items, manualItems: input.reducedPressure ? items : [],
    shortlist: feasible.map(({ candidate }) => candidate.id), tradeoffs,
    actions: taper?.practice === 'none' ? [] : actions, resting,
    budgetMinutes: taper?.practice === 'none' ? 0 : budgetMinutes, budgetBasis, assumedMinutes, schoolMinutes,
    totalMinutes: reserved + (input.reducedPressure ? [] : items).reduce((n, i) => n + i.candidate.minutes, 0),
    conflicts,
  };
}
