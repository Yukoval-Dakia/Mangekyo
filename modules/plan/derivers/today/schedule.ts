import { ALL_CURRICULUM_TRACKS, candidateTrackFor, type CurriculumTrack, type SubjectTrackRecipe } from '../../views/asymmetric-recipe.ts';
import { examForecast, reviewExamScore } from '../../views/exam-forecast.ts';
import { campaignWindow, examClock, isOneHandAllowed } from '../../views/campaign-and-micro.ts';
import {
  examTaperReviewTopics, orderedExams, permitsExamTaperSuggestion, taperForExam, type ExamTaperPolicy as ExamTaper,
} from '../../views/exam-taper.ts';
import type { FirstWeekArcDay2 } from '../../views/first-week-arc.ts';
import { freshMaterialSummary, freshMaterialWindowDays, isFirstHourMaterial } from '../../views/fresh-materials.ts';
import { hasActiveGoal } from '../../views/goal-values.ts';
import { packCandidates } from '../../views/offline-pack.ts';
import { pendingCorrectionSummary } from '../../views/pending-corrections.ts';
import { practiceValue } from '../../views/practice-value.ts';
import { isProtectedToday, savedRecipe, todayWarmupRules, type Campaign, type PlanRule } from '../../views/rules.ts';
import { activeStormRule, isRoamModeActive } from '../../views/school-copilot.ts';
import { matchesC5Refusal } from '../../views/today-c5-signals.ts';
import { instant } from '../../facts/common/fields.ts';
import { DAY_MS, integer } from '../../views/validation.ts';
import type { PlanCandidate, ProjectedExamMilestone, TodayDuration, TodayExamSchedule, TodayInput } from '../../views/today.ts';

const durationMinutes: Record<TodayDuration, number> = { '3min': 3, '5min': 5, '15min': 15, '30min+': 30, '45min+': 45 };

const days = (first: string, last: string) => (Date.parse(last) - Date.parse(first)) / DAY_MS;

function localClock(at: string, zone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(instant(at)));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)!.value;
  return { day: `${get('year')}-${get('month')}-${get('day')}`, minute: Number(get('hour')) * 60 + Number(get('minute')) };
}

function availableWindows(windows: Extract<PlanRule, { kind: 'window' }>[], weekday: number, minute: number) {
  if (!windows.length) return [1440 - minute];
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

function examPolicy(rules: readonly PlanRule[], day: string) {
  const exams = orderedExams(rules);
  const { upcoming: next, previous, daysToExam, daysSinceExam } = examClock(exams, day);
  const { phase } = campaignWindow({ rules }, daysToExam, daysSinceExam);
  const campaign: Campaign = phase === 'decompress' ? 'recovery' : phase;
  const baseOf = (e: Extract<PlanRule, { kind: 'exam' }>) => ({
    date: e.date, title: e.title ?? null, scope: e.scope, weights: e.weights,
  });
  const entries: ProjectedExamMilestone[] = exams.map(e => {
    const delta = Math.round(days(day, e.date));
    const status: ProjectedExamMilestone['status'] = delta > 0 ? 'upcoming' : delta === 0 ? 'today' : delta >= -7 ? 'recent_past' : 'past';
    return { ...baseOf(e), daysUntil: delta, ...(e.maximumScore !== undefined ? { maximumScore: e.maximumScore } : {}), status };
  });
  const examSchedule: TodayExamSchedule = {
    next: next ? { ...baseOf(next), daysToExam: daysToExam! } : null,
    recent: previous ? { ...baseOf(previous), daysSinceExam: daysSinceExam! } : null,
    entries,
  };
  const exam = campaign === 'recovery' && next?.date !== day ? previous : next;
  return { exam, campaign, examSchedule, taper: taperForExam(exams, next, day) };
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

function reentryProbes(protectedItems: readonly PlanCandidate[], day: string, returnPlanning: boolean, optIn?: boolean) {
  const completed = returnPlanning ? protectedItems.filter(c => c.state === 'completed' && c.date === day && isReturnProbe(c)) : [];
  const checkedTopics = new Set(completed.map(c => c.topic));
  const probesLeft = returnProbeLimit - checkedTopics.size;
  const probing = returnPlanning && optIn === true && probesLeft > 0;
  const plan = { returnPlanning, checkedTopics, probesLeft, probing };
  if (!returnPlanning || probing) return { ...plan, probeResults: null };
  const results = new Map<string, PlanCandidate | null>();
  for (const probe of completed) {
    const outcome = probe.returnProbeResult;
    if ((outcome !== 'correct' && outcome !== 'incorrect') || !probe.evidence.length) continue;
    const prev = results.get(probe.topic);
    if (prev === undefined) results.set(probe.topic, probe);
    else if (prev?.returnProbeResult !== outcome) results.set(probe.topic, null);
  }
  return { ...plan, probeResults: results };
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
  trackBudgets: TrackBudgets | null, preferredIds: ReadonlySet<string>,
) {
  function fits(items: Ranked[], free: number[]): boolean {
    const [item, ...rest] = items;
    if (!item) return true;
    const needed = item.candidate.minutes;
    return free.some((size, i) => size >= needed && fits(rest, free.map((v, idx) => idx === i ? v - needed : v)));
  }
  if (limit === 0 || !pool.length) return [];
  const { caps, floors = zeroTracks() } = trackBudgets ?? {};
  const groups = Map.groupBy(pool, item => item.candidate.topic);
  let states = new Map([['', { score: 0, items: [] as Ranked[], total: 0, byTrack: zeroTracks() }]]);
  for (const group of groups.values()) {
    const next = new Map(states);
    for (const held of states.values()) {
      for (const item of group) {
        const total = held.total + item.candidate.minutes;
        if (held.items.length >= limit || total > minutes) continue;
        let nextByTrack = held.byTrack;
        if (caps) {
          const t = candidateTrackFor(item.candidate);
          const used = held.byTrack[t] + item.candidate.minutes;
          if (used > caps[t]) continue;
          nextByTrack = { ...held.byTrack, [t]: used };
        }
        const items = [...held.items, item];
        const baseKey = windows.length === 1 ? `${items.length}/${total}` : items.map(i => i.candidate.minutes).sort((a, b) => a - b).join(',');
        const key = caps ? `${baseKey}|${ALL_CURRICULUM_TRACKS.map(t => nextByTrack[t]).join(',')}` : baseKey;
        const score = held.score + item.score;
        if (score <= (next.get(key)?.score ?? -Infinity) || !fits(items, windows)) continue;
        next.set(key, { score, items, total, byTrack: nextByTrack });
      }
    }
    states = next;
  }
  const required = ALL_CURRICULUM_TRACKS.filter(t => floors[t] > 0);
  const rankState = ({ items, byTrack, score }: { items: Ranked[]; byTrack: TrackRecord; score: number }) => {
    const pref = items.filter(i => preferredIds.has(i.candidate.id)).length;
    let floorsMet = 0;
    let floorMins = 0;
    for (const t of required) {
      if (byTrack[t] >= floors[t]) floorsMet += 1;
      floorMins += Math.min(floors[t], byTrack[t]);
    }
    return [pref, floorsMet, floorMins, score] as const;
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
type Conflict = { constraints: string[]; options: string[] };
type Tradeoff = { activityId: string; reason: string };
type TrackBudgets = ReturnType<typeof computeTrackBudgets>;
type AddScore = (delta: number, note?: string) => void;

function buildCandidateCatalog(input: TodayInput) {
  const catalog = new Map<string, PlanCandidate>();
  const explicitPackIds = new Set<string>();
  for (const c of input.candidates) {
    if (catalog.has(c.id)) throw new Error('活动身份重复。');
    integer(c.minutes, 1, 1440);
    if ([c.retention, c.information].some(p => p !== undefined && (!Number.isFinite(p) || p < 0 || p > 1)))
      throw new Error('预测或信息量超出范围。');
    if (c.examPrep?.kind === 'archetype') integer(c.examPrep.coveredQuestionCount, 1, Number.MAX_SAFE_INTEGER);
    if (c.pendingCorrection !== undefined) pendingCorrectionSummary(c.pendingCorrection);
    if (c.freshMaterial !== undefined) freshMaterialSummary(c.freshMaterial);
    if (c.open?.kind === 'pack') explicitPackIds.add(c.id);
    catalog.set(c.id, c);
  }
  const builtins = input.includeBuiltinPacks === false ? [] : packCandidates();
  for (const c of builtins) if (!catalog.has(c.id)) catalog.set(c.id, c);
  return { catalog, explicitPackIds };
}

function deriveRuleContext(input: TodayInput, rules: readonly PlanRule[], day: string) {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  const directiveResting = Boolean(input.c5Signals?.restWeekdays?.includes(weekday));
  const nowMs = Date.parse(input.now);
  const windows: Extract<PlanRule, { kind: 'window' }>[] = [];
  const caps: number[] = [];
  let resting = directiveResting;
  let preferShort = false;
  for (const r of rules) {
    if (r.kind === 'window') windows.push(r);
    if (r.kind === 'daily_budget') caps.push(r.minutes);
    if (r.kind === 'session' && r.date === day && Date.parse(r.expiresAt) > nowMs) {
      caps.push(r.minutes);
      preferShort ||= r.condition !== 'time';
    }
    resting ||= r.kind === 'rest' && r.date === day;
    resting ||= r.kind === 'progress' && r.change?.pauseDate === day;
    resting ||= r.kind === 'rest_weekday' && r.weekday === weekday;
  }
  const stormActive = activeStormRule(rules, day) !== null;
  const roamActive = input.roamMode === true || isRoamModeActive(rules, day).active;
  const standardRhythm = rules.some(r => r.kind === 'standard_rhythm' && r.date === day);
  const activeRecipe = savedRecipe(rules);
  if (activeRecipe) caps.push(activeRecipe.totalBudgetMinutes);
  if (resting || stormActive) caps.push(0);
  return {
    caps, preferShort, weekday, directiveResting, resting, stormActive, roamActive, standardRhythm, windows, activeRecipe,
  };
}

function deriveBudgetPlan(input: TodayInput, minute: number, timing: ReturnType<typeof deriveRuleContext>, compressedDay: boolean) {
  const windows = availableWindows(timing.windows, timing.weekday, minute);
  const duration = input.duration ?? (input.mode === 'one-hand' ? '3min' : undefined);
  const presetMinutes = duration === undefined ? null : durationMinutes[duration];
  const openEnded = duration?.endsWith('+');
  const presetCap = openEnded ? null : presetMinutes;
  const deepMinutes = openEnded ? 2 * (presetMinutes ?? 15) : 15;
  const adhocWindow = input.duration !== undefined && !windows.length && !timing.resting && !timing.stormActive;
  if (adhocWindow) windows.push(presetCap ?? Math.max(deepMinutes, 1440 - minute));
  const personal = input.constraints.budget_min;
  const hasTimeRule = timing.caps.length > 0 || timing.windows.length > 0;
  const day4Minutes = !timing.standardRhythm && !openEnded && input.firstWeekArc?.active
    ? input.firstWeekArc.day4?.rhythm.minutes ?? null
    : null;
  const assumedMinutes = personal === null && !hasTimeRule && presetCap === null ? (day4Minutes ?? deepMinutes) : null;

  function describeBudget() {
    if (timing.stormActive) return '已开启校内突发保护：课外加餐预算归零，仅保留恢复项。';
    const note = timing.directiveResting && input.c5Signals?.restDayNotices?.[0];
    if (note) return `已按你的学习规则安排今日休息：${note}`;
    if (timing.directiveResting) return '已按你的学习规则安排今日休息，不计欠账。';
    if (adhocWindow) return `常规时段已过，按临时加练 ${presetMinutes} 分钟${openEnded ? '以上' : ''}排程。`;
    if (personal !== null) return '本人时间预算';
    if (assumedMinutes !== null && day4Minutes !== null) return `按前三天节律先排 ${assumedMinutes} 分钟`;
    if (assumedMinutes !== null) return `先排 ${assumedMinutes} 分钟`;
    return '可用时间取本次模式、时段和本人约束。';
  }

  const budgetMinutes = Math.min(
    integer(personal ?? assumedMinutes ?? 1440, 0, 1440),
    ...timing.caps,
    windows.reduce((a, b) => a + b, 0),
    presetCap ?? 1440,
    compressedDay ? 30 : 1440,
  );
  return { duration, presetMinutes, windows, assumedMinutes, budgetBasis: describeBudget(), budgetMinutes };
}

function deriveSchoolwork(rules: readonly PlanRule[], day: string, taper: ExamTaper | null) {
  const upcomingSchoolwork = new Map<string, SchoolworkRule>();
  const progress = new Set<string>();
  const homework: SchoolworkRule[] = [];
  for (const rule of rules) {
    if (rule.kind === 'progress') progress.add(rule.topic);
    if (rule.kind !== 'schoolwork' || rule.date < day || days(day, rule.date) > 7) continue;
    const first = upcomingSchoolwork.get(rule.topic);
    if (!first || rule.date < first.date) upcomingSchoolwork.set(rule.topic, rule);
    if (rule.date === day && taper?.practice !== 'none') homework.push(rule);
  }
  return { upcomingSchoolwork, progress, homework, schoolMinutes: homework.reduce((sum, r) => sum + r.minutes, 0) };
}

function upcomingDeadlines(input: TodayInput, day: string) {
  const deadlines = new Map<string, string>();
  for (const { ref, at } of input.constraints.deadlines) {
    const due = localClock(at, input.timeZone).day;
    const previous = deadlines.get(ref);
    if (due >= day && days(day, due) <= 7 && (!previous || due < previous)) deadlines.set(ref, due);
  }
  return deadlines;
}

function deriveConstraintContext(
  input: TodayInput, rules: readonly PlanRule[], catalog: ReadonlyMap<string, PlanCandidate>, day: string,
) {
  const locked = new Set(input.constraints.locks);
  const otherDayLocks = new Set<string>();
  const deferred = new Set<string>();
  const replacements: Extract<PlanRule, { kind: 'replace' }>[] = [];
  const preferred = new Set<string>();
  for (const r of rules) {
    if (r.kind === 'lock' && !r.warmup) (r.date === day ? locked : otherDayLocks).add(r.activityId);
    if (r.kind === 'defer' && day < r.until) deferred.add(r.activityId);
    if (r.kind === 'replace' && r.date === day) {
      replacements.push(r);
      deferred.add(r.activityId);
      preferred.add(r.replacementId);
    }
  }
  const activeGoal = hasActiveGoal(input.goal) ? input.goal.id : null;
  const deadlines = upcomingDeadlines(input, day);
  const protectedItems = [...catalog.values()].filter(c => isProtectedToday(c, locked, day));
  const protectedIds = new Set(protectedItems.map(c => c.id));
  const conflicts: Conflict[] = [];
  for (const r of replacements) if (protectedIds.has(r.activityId)) preferred.delete(r.replacementId);
  for (const id of locked)
    if (!catalog.get(id)?.open)
      conflicts.push({ constraints: [id, '锁定材料当前不可打开'], options: ['保留锁定', '检查活动授权或材料'] });
  const isDeferred = (id: string) => deferred.has(id) || deferred.has(id.replace(/@\d+$/, ''));
  for (const item of protectedItems)
    if (isDeferred(item.id))
      conflicts.push({ constraints: [item.id, '推迟或替换与保护状态冲突'], options: ['保留现场', '调整未开始的建议'] });
  const unresolvedLock = [...locked].some(id => !catalog.has(id));
  return {
    locked, otherDayLocks, preferred, conflicts, activeGoal, deadlines,
    protectedItems, protectedIds, isDeferred, unresolvedLock,
  };
}

function reserveProtectedItems(
  protectedItems: readonly PlanCandidate[], windows: readonly number[], budgetMinutes: number, schoolMinutes: number,
  conflicts: Conflict[],
) {
  const pendingProtected = protectedItems.filter(c => c.state !== 'completed').sort((a, b) => b.minutes - a.minutes);
  const reserved = pendingProtected.reduce((sum, c) => sum + c.minutes, 0);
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
  const skipped = { warmup: null, reserved };
  const available = params.budgetMinutes - reserved - params.schoolMinutes;
  if (!anchor?.open || anchor.state || isDeferred(anchor.id) || (anchor.goalId && anchor.goalId !== activeGoal)) return skipped;
  if (params.unresolvedLock || !freeWindows.length || available < 0 || params.budgetMinutes <= 0) return skipped;
  const heldIdx = protectedItems.findIndex(i => i.id === anchor.id);
  if (heldIdx >= 0) protectedItems.splice(heldIdx, 1);
  else {
    if (available < anchor.minutes || (taper && !permitsExamTaperSuggestion(taper, anchor))) return skipped;
    const winIdx = freeWindows.findIndex(m => m >= anchor.minutes);
    if (winIdx < 0) return skipped;
    freeWindows[winIdx] = freeWindows[winIdx]! - anchor.minutes;
    reserved += anchor.minutes;
    pendingProtected.push(anchor);
    protectedIds.add(anchor.id);
    locked.add(anchor.id);
  }
  protectedItems.unshift(anchor);
  return { warmup: anchor.id, reserved };
}

type CandidateFilters = {
  input: TodayInput; taper: ExamTaper | null; locked: ReadonlySet<string>; otherDayLocks: ReadonlySet<string>;
  isDeferred: (id: string) => boolean; activeGoal: string | null; campaign: Campaign; probing: boolean;
  checkedTopics: ReadonlySet<string>; roamActive: boolean; recipeScope: ReadonlySet<string> | null; trackBudgets: TrackBudgets | null;
  compressedDay: boolean;
};

type ScoringContext = CandidateFilters & {
  returnPlanning: boolean;
  catalog: ReadonlyMap<string, PlanCandidate>; probeResults: ReadonlyMap<string, PlanCandidate | null> | null;
  upcomingSchoolwork: ReadonlyMap<string, SchoolworkRule>; deadlines: ReadonlyMap<string, string>; progress: ReadonlySet<string>;
  exam: ReturnType<typeof examPolicy>['exam']; preferShort: boolean; standardRhythm: boolean; duration: TodayDuration | undefined;
  presetMinutes: number | null; preferred: ReadonlySet<string>; day: string;
};

function matchesSessionMode(candidate: PlanCandidate, filters: CandidateFilters) {
  const { input, taper, campaign, probing, checkedTopics, roamActive } = filters;
  if (input.mode === 'one-hand' && !isOneHandAllowed({ input: candidate.input })) return false;
  if (input.mode === 'voice' && candidate.input !== 'voice') return false;
  if (!taper && (campaign === 'recovery') !== (candidate.kind === 'recovery')) return false;
  if (probing && (!isReturnProbe(candidate) || checkedTopics.has(candidate.topic))) return false;
  return !roamActive || (candidate.kind !== 'exam' && candidate.kind !== 'probe');
}

function isRankable(candidate: PlanCandidate, filters: CandidateFilters) {
  const { input, taper, locked, otherDayLocks, isDeferred, activeGoal, recipeScope, trackBudgets } = filters;
  if (taper && !permitsExamTaperSuggestion(taper, candidate)) return false;
  if (filters.compressedDay && (candidate.minutes > 15 || (candidate.kind !== 'review' && candidate.kind !== 'recovery'))) {
    return false;
  }
  if (!candidate.open || candidate.refused || candidate.excludedFromProbePool || !candidate.evidence.length || candidate.state)
    return false;
  if (locked.has(candidate.id) || otherDayLocks.has(candidate.id) || isDeferred(candidate.id)) return false;
  if (candidate.goalId && candidate.goalId !== activeGoal) return false;
  if (!matchesSessionMode(candidate, filters)) return false;
  if (input.c5Signals && matchesC5Refusal(candidate, input.c5Signals.refusalScope ?? input.c5Signals.refusedTopics)) {
    return false;
  }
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
  if (ctx.returnPlanning && candidate.compression) {
    const { coveredPrereqCount, badgeLabel } = candidate.compression;
    add(55 + Math.min(30, coveredPrereqCount * 6), badgeLabel);
  }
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
        : '可以用这份新材料出几道题，看看哪些地方还需要练习。',
    );
  }
  if (candidate.goalId) add(12, '对应当前学习目标。');
}

function scoreSchoolwork(
  candidate: PlanCandidate, ctx: ScoringContext, add: AddScore, tradeoffs: Tradeoff[], due: string | undefined,
) {
  const school = ctx.upcomingSchoolwork.get(candidate.topic);
  if (school && (!due || (due >= school.date && due !== ctx.day))) {
    const reason = `${school.date} 的学校作业已覆盖「${school.topic}」。`;
    tradeoffs.push({ activityId: candidate.id, reason });
    if (school.date === ctx.day && candidate.kind === 'review' && candidate.open?.kind === 'activity' &&
        !candidate.pendingCorrection && !candidate.examPrep && !ctx.preferred.has(candidate.id)) return 'covered';
    add(-32, reason);
  }
  if (ctx.progress.has(candidate.topic)) add(8, '衔接当前校内进度或本人预习安排。');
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
}

function scoreModality(candidate: PlanCandidate, ctx: ScoringContext, add: AddScore) {
  const reading = candidate.open?.kind === 'material' || candidate.kind === 'lesson';
  const vocab = candidate.open?.kind === 'vocab';
  if (ctx.roamActive) {
    if (reading || vocab) add(28, '今天只听不考：优先轻松阅读与听学。');
    else if (isOneHandAllowed({ input: candidate.input })) add(14, '今天只听不考：优先低阻力条目。');
  }
  const day4Rhythm = !ctx.standardRhythm && ctx.input.firstWeekArc?.active ? ctx.input.firstWeekArc.day4?.rhythm ?? null : null;
  if (day4Rhythm) {
    if (day4Rhythm.inclination && reading) add(22, `顺应你前三天「${day4Rhythm.inclination}」的节律。`);
    if (day4Rhythm.minutes !== null && candidate.minutes <= day4Rhythm.minutes) add(6);
  }
  const signals = ctx.input.c5Signals;
  if (!signals) return;
  const formats = {
    reading,
    audio: candidate.input === 'voice' || vocab,
    practice: candidate.kind === 'review' || candidate.kind === 'counterexample',
  };
  if (signals.preferredFormat && formats[signals.preferredFormat] === true) add(12, '贴合你的学习形式偏好。');
  if (signals.rubricTopics.some(t => candidate.topic.includes(t) || candidate.title.includes(t))) add(8, '对应当前考纲与评分重点。');
  if (signals.fatigue !== null && candidate.minutes <= 10) add(8, '当前优先短小条目。');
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
  const { practice, now } = ctx.input;
  const evidence = practice && Object.hasOwn(practice, candidate.id) ? practice[candidate.id] : undefined;
  const value = practiceValue(candidate, evidence, Date.parse(now));
  const why = [candidate.reason];
  let score = 20 + value.score;
  const add: AddScore = (delta, note) => {
    score += delta;
    if (note) why.push(note);
  };
  scoreEvidence(candidate, value.info, ctx, add);
  const due = [candidate.id, candidate.goalId, candidate.topic]
    .flatMap(ref => ref === undefined ? [] : ctx.deadlines.get(ref) ?? []).sort()[0];
  if (scoreSchoolwork(candidate, ctx, add, tradeoffs, due) === 'covered') return null;
  scoreCampaign(candidate, ctx, add);
  if (due) add(18, '对应期限在七天内。');
  if (ctx.preferShort && candidate.minutes <= 5) add(15, '当前时段选择短活动。');
  if (ctx.duration?.endsWith('+') && ctx.presetMinutes !== null) {
    if (candidate.minutes >= ctx.presetMinutes) add(24, '适合当前长时段专注完成。');
    else if (candidate.minutes >= 15) add(10, '适合纳入本次长时段组合。');
  }
  scoreModality(candidate, ctx, add);
  scorePersonalization(candidate, ctx, add);
  const probe = ctx.probeResults?.get(candidate.topic);
  return {
    candidate: probe ? { ...candidate, evidence: [...new Set([...candidate.evidence, ...probe.evidence])] } : candidate,
    score,
    why,
  };
}

function prioritizeDay2(pool: Ranked[], day2: FirstWeekArcDay2, roam: boolean) {
  const { source, conceptId, nextPaper } = day2;
  const matches = pool.flatMap(item => {
    const { candidate } = item;
    const { open, pendingCorrection: correction, id } = candidate;
    if (!id?.trim() || !open?.id?.trim() || candidate.focus || candidate.firstCut) return [];
    if (source?.kind === 'material' && open.kind === 'material' && open.id === source.materialId && candidate.freshMaterial)
      return [{ item, priority: 1, action: '回看原件' }];
    if (open.kind !== 'activity') return [];
    if (source?.kind === 'workbook' && source.paperId && source.attemptId && source.itemId) {
      if (open.id === source.paperId && id === `correction:${open.id}@${open.rev}` && correction?.itemAttempts?.some(
        row => row.attemptId === source.attemptId && row.itemId === source.itemId,
      )) return [{ item, priority: 3, action: '回原卷订正' }];
      if (conceptId && nextPaper && open.id !== source.paperId && open.id === nextPaper.id && open.rev === nextPaper.rev &&
          id === `${open.id}@${open.rev}`) return [{ item, priority: 2, action: '换一道同类题练习' }];
    }
    if (!conceptId || open.id !== conceptId || id !== `concept:${conceptId}@${open.rev}`) return [];
    const practice = !roam && (candidate.linkedQuestionCount ?? 0) > 0;
    return [{ item, priority: 1, action: practice ? '练习这个概念' : '回顾这个概念' }];
  }).sort((a, b) => b.priority - a.priority);
  const first = matches[0];
  if (!first || first.priority === matches[1]?.priority) return;
  first.item.score += 90;
  first.item.why.unshift(`${day2.memoryReason}今天安排 ${first.item.candidate.minutes} 分钟${first.action}。`);
}

function selectTodayItems(params: ScoringContext & {
  remaining: number; freeWindows: number[]; explicitPackIds: ReadonlySet<string>; probesLeft: number;
  pendingProtectedCount: number; protectedIds: ReadonlySet<string>; conflicts: Conflict[];
}) {
  const tradeoffs: Tradeoff[] = [];
  const feasible: Ranked[] = [];
  const fitsWindow = (minutes: number) => minutes <= params.remaining && params.freeWindows.some(w => minutes <= w);
  for (const candidate of [...params.catalog.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const ranked = rankCandidate(candidate, params, tradeoffs);
    if (ranked && fitsWindow(candidate.minutes)) feasible.push(ranked);
  }
  const prepared = feasible.filter(({ candidate: c }) =>
    c.open?.kind !== 'pack' || params.explicitPackIds.has(c.id) || params.preferred.has(c.id),
  );
  const now = Date.parse(params.input.now);
  const recent = ({ candidate }: Ranked) => isFirstHourMaterial(candidate, now) && !params.preferred.has(candidate.id);
  // 刚交入笔记时，原来能做的内置摸底题也要保留。
  let pool = prepared.some(item => !recent(item)) ? prepared : feasible;
  const reentryFirstDay = params.returnPlanning && !params.probing;
  const slots = params.campaign === 'recovery' ? 1 : params.probing ? returnProbeLimit : params.compressedDay ? 2 : 3;
  let limit = Math.max(0, slots - params.pendingProtectedCount);
  if (reentryFirstDay) {
    limit = 1;
    pool = pool.filter(p => !isReturnProbe(p.candidate));
    const short = pool.filter(p => p.candidate.minutes <= 8);
    if (short.length) pool = short;
  } else if (params.probing) limit = Math.min(params.probesLeft, limit);
  const pick = (items: Ranked[]) =>
    bundle(items, params.remaining, limit, params.freeWindows, params.trackBudgets, params.preferred);
  const practice = pool.filter(({ candidate }) => !candidate.freshMaterial && candidate.open?.kind !== 'material');
  const topMaterial = pool.filter(recent).sort((a, b) => b.score - a.score)[0];
  if (topMaterial) pool = pool.filter(item => !recent(item) || item === topMaterial);
  const day2 = params.input.firstWeekArc?.active && params.input.firstWeekArc.day2;
  if (day2) prioritizeDay2(pool, day2, params.roamActive);
  let selected = pick(pool);
  if (selected.length === 1 && recent(selected[0]!) && practice.length) {
    const alternative = pick(practice);
    if (alternative.length) selected = alternative;
  }
  for (const id of params.preferred) {
    if (!selected.some(i => i.candidate.id === id) && !params.protectedIds.has(id)) {
      params.conflicts.push({ constraints: [id, '替换项当前无法排入'], options: ['改选可用活动', '调整时间或休息'] });
    }
  }
  const actions = ['defer', 'replace', 'rest', 'lock'] as const;
  const suggested = selected.map(({ candidate, why }) => ({ candidate, why, actions }));
  const items = params.input.reducedPressure ? [] : suggested;
  const reentryConstraint = reentryFirstDay ? {
    active: true as const,
    maxExtraItems: 1,
    maxMinutes: Math.max(8, selected[0]?.candidate.minutes ?? 0),
    restOffered: true as const,
    suppressedOverdueCount: 0,
  } : null;
  return {
    reentryConstraint,
    items,
    manualItems: params.input.reducedPressure ? suggested : [],
    shortlist: feasible.map(({ candidate }) => candidate.id),
    tradeoffs,
    actions: params.taper?.practice === 'none' ? [] : actions,
  };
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

function projectExamPlan(input: TodayInput, { exam, campaign, examSchedule, taper }: ReturnType<typeof examPolicy>) {
  const forecast = examForecast(exam, input.frozenExamForecast, input.now);
  const examTaper = taper && {
    stage: taper.stage,
    date: taper.date,
    title: taper.title ?? null,
    ...examTaperReviewTopics(taper, input.candidates, input.examPocketTopics),
  };
  return {
    campaign,
    examSchedule,
    ...(examTaper ? { examTaper } : {}),
    forecast,
    scoreReview: campaign === 'recovery' ? reviewExamScore(exam, forecast, input.examScore, input.now) : null,
  };
}

export function planToday(input: TodayInput) {
  const { day, minute } = localClock(input.now, input.timeZone);
  const { catalog, explicitPackIds } = buildCandidateCatalog(input);
  const { rules, warmup: requestedWarmup } = todayWarmupRules(input.rules ?? [], day, input.timeZone, [...catalog.values()]);
  const policy = examPolicy(rules, day);
  const { campaign, taper } = policy;
  const timing = deriveRuleContext(input, rules, day);
  const returning = !taper && Boolean(input.lastOpenedAt) && days(localClock(input.lastOpenedAt!, input.timeZone).day, day) >= 7;
  const compressedDay = input.rollingLoad?.state === 'compressed' && !input.rollingLoad.overrideActive;
  const budget = deriveBudgetPlan(input, minute, timing, compressedDay);
  const { upcomingSchoolwork, progress, homework, schoolMinutes } = deriveSchoolwork(rules, day, taper);
  const constraints = deriveConstraintContext(input, rules, catalog, day);
  const probes = reentryProbes(
    constraints.protectedItems, day, returning && campaign !== 'recovery', input.explicitProbeOptIn && !compressedDay,
  );
  const reservation = reserveProtectedItems(
    constraints.protectedItems,
    budget.windows,
    budget.budgetMinutes,
    schoolMinutes,
    constraints.conflicts,
  );
  const warmup = applyWarmup({
    ...constraints,
    ...reservation,
    requestedWarmup,
    catalog,
    taper,
    budgetMinutes: budget.budgetMinutes,
    schoolMinutes,
  });
  const freeMinutes = constraints.unresolvedLock ? 0 : Math.max(0, budget.budgetMinutes - warmup.reserved - schoolMinutes);
  const remaining = campaign === 'recovery' ? Math.min(10, freeMinutes) : freeMinutes;
  const activeRecipe = timing.activeRecipe;
  const enforceTracks = activeRecipe !== null && !probes.probing && campaign !== 'recovery';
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
  const selection = selectTodayItems({
    ...probes,
    ...constraints,
    ...policy,
    input,
    day,
    catalog,
    roamActive: timing.roamActive,
    compressedDay,
    recipeScope,
    trackBudgets,
    upcomingSchoolwork,
    progress,
    preferShort: timing.preferShort,
    standardRhythm: timing.standardRhythm,
    duration: budget.duration,
    presetMinutes: budget.presetMinutes,
    remaining,
    freeWindows: reservation.freeWindows,
    explicitPackIds,
    pendingProtectedCount: reservation.pendingProtected.length,
  });
  const weekArc = input.firstWeekArc?.active ? input.firstWeekArc : null;
  let day2 = null;
  if (weekArc?.day2) {
    const { source: _source, nextPaper: _next, ...summary } = weekArc.day2;
    day2 = summary;
  }
  return {
    day,
    firstWeekArc: weekArc ? { ...weekArc, day2 } : { active: false as const },
    ...projectExamPlan(input, policy),
    returning,
    ...selection,
    overview: buildOverview(input, returning),
    activeGoal: constraints.activeGoal,
    protectedItems: constraints.protectedItems,
    warmup: warmup.warmup,
    resting: timing.resting,
    budgetMinutes: taper?.practice === 'none' ? 0 : budget.budgetMinutes,
    budgetBasis: budget.budgetBasis,
    assumedMinutes: budget.assumedMinutes,
    schoolMinutes,
    totalMinutes: warmup.reserved + selection.items.reduce((n, i) => n + i.candidate.minutes, 0),
    conflicts: constraints.conflicts,
  };
}
