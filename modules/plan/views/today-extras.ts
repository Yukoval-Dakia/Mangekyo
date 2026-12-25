import { examScopeLabel, examScopeTitle } from '@mangekyo/contracts';
import { BALANCED_RECIPE, candidateTrackFor, type CurriculumTrack, type SubjectTrackRecipe } from './asymmetric-recipe.ts';
import {
  filterMicroActivities, resolveCampaignState, type MicroActivityCandidate,
  type CampaignStateView, type MicroTimeBucket,
} from './campaign-and-micro.ts';
import { resolveCampaignArc } from './campaign-arc.ts';
import { buildLongBreakReentryPlan, type LongBreakReentryPlan } from './exam-pacing-and-reentry.ts';
import type { PlanGoal } from './goal-values.ts';
import { packCandidates } from './offline-pack.ts';
import { isProtectedToday, savedRecipe, todayWarmupRules, type PlanRule } from './rules.ts';
import {
  activeStormRule, buildDignifiedSignOff, buildPreClassHook, isRoamModeActive,
  type DignifiedSignOffCard, type PreClassHook, type RoamModeState, type StormRule,
} from './school-copilot.ts';
import type { SchoolPulseResult } from './school-pulse.ts';
import { summarizeTodayC5Signals, type TodayC5Signals, type TodayC5Summary } from './today-c5-signals.ts';
import type { PlanCandidate, TodayInput } from './today.ts';
import { planTomorrowWarmup, tomorrowWarmupDay, type TomorrowWarmup } from './tomorrow-warmup.ts';
import { attributeExamLoss, type ExamLossAttribution, type TriagePolicy } from './triage-policy.ts';
import { asRecord, dayDistance, localDay } from './validation.ts';

export { tomorrowWarmupDay, type TomorrowWarmup } from './tomorrow-warmup.ts';
export { attributeExamLoss, type ExamLossAttribution, type TriagePolicy } from './triage-policy.ts';

type ReentryConceptSource = {
  readonly id: string; readonly title: string; readonly retrievability: number | null;
  readonly masteryLevel?: string; readonly condition?: 'steady' | 'shaky';
};
export type TodayHostInput = {
  readonly now: string; readonly timeZone?: string; readonly day?: string; readonly paused?: boolean;
  readonly mode?: string | null; readonly duration?: string | null;
  readonly lastOpenedAt?: string; readonly latestActivityAt?: string;
  readonly latestDraftAt?: string; readonly latestVocabDay?: string; readonly recovering?: boolean;
};
export type TodayHostView = {
  readonly campaignState: CampaignStateView; readonly reentryPlan: LongBreakReentryPlan;
  readonly asymmetricRecipe: SubjectTrackRecipe; readonly today: string | undefined; readonly timeZone: string;
  readonly inactiveDays: number; readonly lockedActivityIds: readonly string[];
  readonly filter: { bucket?: MicroTimeBucket; inputMode: 'one_hand' | 'any' } | undefined;
};
export type TodayContinuity = { readonly completedTitle: string; readonly nextTitle: string };
export type TodayAsymmetricAllocationSummary = {
  readonly recipeId: string; readonly totalMinutesUsed: number; readonly totalBudgetMinutes: number;
  readonly minutesByTrack: Readonly<Record<CurriculumTrack, number>>;
  readonly supplyGapTracks: readonly CurriculumTrack[]; readonly itemCount: number;
};
export type PostExamLossAttributionItem = ExamLossAttribution & { readonly scopeLabel: string };
export type PostExamLossAttributionView = {
  readonly plannedConcessions: readonly PostExamLossAttributionItem[];
  readonly unexpectedGaps: readonly PostExamLossAttributionItem[]; readonly summary: string;
};
type RuleRef = { id: string; rev: number };
export type TodayCopilotExtras = {
  readonly roamMode: RoamModeState; readonly schoolStorm: (StormRule & RuleRef) | null; readonly signOffCard: DignifiedSignOffCard;
  readonly preClassHook: PreClassHook | null;
  readonly homeworkTriage: { readonly activeSchoolwork: readonly (RuleRef & { topic: string; minutes: number })[] };
  readonly c5Summary: TodayC5Summary; readonly examLossAttribution?: PostExamLossAttributionView;
};

export function firstLessonReview(
  day: string, timeZone: string, lesson: { id: string; topic: string; finishedAt: string },
) {
  const completed = localDay(lesson.finishedAt, timeZone);
  if (!completed || dayDistance(completed, day) !== 1) return null;
  return {
    title: '明天验一验',
    prompt: `昨天学了「${lesson.topic}」。换个例子，试着用 1 分钟说出关键条件，再回看讲义核对。`,
    classroomId: lesson.id,
  };
}

export function isoDayAt(instant: string, timeZone: string): string | undefined {
  return Number.isFinite(Date.parse(instant)) ? localDay(instant, timeZone) : undefined;
}

export function buildTodayContinuity(
  inactiveDays: number,
  completions: readonly { readonly submittedAt: string; readonly title: string }[],
  nextTitle: string | undefined,
): TodayContinuity | null {
  if (inactiveDays < 1 || inactiveDays >= 21 || !nextTitle || !completions.length) return null;
  const latest = [...completions].sort((l, r) => Date.parse(r.submittedAt) - Date.parse(l.submittedAt))[0]!;
  return { completedTitle: latest.title, nextTitle };
}

function resolveActiveRecipe(goals: readonly { text: string | null }[], rules: readonly PlanRule[] = []): SubjectTrackRecipe {
  const saved = savedRecipe(rules);
  if (saved) return saved;
  const activeGoal = goals.map(g => g.text?.trim() ?? '').find(Boolean);
  if (!activeGoal) return BALANCED_RECIPE;
  const label = activeGoal.length > 48 ? `${activeGoal.slice(0, 48)}…` : activeGoal;
  return { ...BALANCED_RECIPE, recipeId: 'default-goal-balanced', subjectLabel: `${label}（四轨均衡起步，可按学科结构自定义）` };
}

function recordTrackDay(target: Partial<Record<CurriculumTrack, string>>, track: CurriculumTrack, day: string | undefined): void {
  if (day && /^\d{4}-\d{2}-\d{2}$/.test(day) && (!target[track] || day > target[track]!)) target[track] = day;
}

export function collectTrackCompletionFromFact(
  target: Partial<Record<CurriculumTrack, string>>,
  factType: string,
  value: unknown,
  dayOf: (at: string) => string,
): void {
  const raw = asRecord(value);
  let track: CurriculumTrack;
  if (factType === 'activity.workbookAttempt') {
    const questions = asRecord(raw.paper).questions;
    track = Array.isArray(questions) && questions.length <= 3 ? 'memory' : 'construction';
  } else if (factType === 'activity.studyRecord') {
    if (!raw.offlinePack || typeof raw.submittedAt !== 'string') return;
    const packId = asRecord(raw.offlinePack).id;
    const matched = packCandidates().find(p => p.id === packId);
    track = matched ? candidateTrackFor(matched) : 'fluency';
  } else return;
  if (typeof raw.submittedAt !== 'string') return;
  try {
    recordTrackDay(target, track, dayOf(raw.submittedAt));
  } catch {
    // Invalid timestamps cannot establish the latest completion day.
  }
  return undefined;
}

type ScheduledItem = Pick<PlanCandidate, 'id' | 'title' | 'topic' | 'state' | 'refused'> & Parameters<typeof candidateTrackFor>[0];

export function projectTodayTrackAllocation(
  recipe: SubjectTrackRecipe,
  scheduled: readonly Readonly<ScheduledItem>[],
  effectiveBudgetMinutes?: number,
): TodayAsymmetricAllocationSummary {
  const budget = Math.min(recipe.totalBudgetMinutes, effectiveBudgetMinutes ?? recipe.totalBudgetMinutes);
  const totalBudgetMinutes = Math.max(0, Math.floor(budget));
  const minutesByTrack: Record<CurriculumTrack, number> = { memory: 0, fluency: 0, construction: 0, context_input: 0 };
  let totalMinutesUsed = 0;
  const seen = new Set<string>();
  for (const item of scheduled) {
    if (seen.has(item.id) || item.refused || item.state === 'completed' || !Number.isFinite(item.minutes) || item.minutes <= 0) continue;
    seen.add(item.id);
    minutesByTrack[candidateTrackFor(item)] += item.minutes;
    totalMinutesUsed += item.minutes;
  }
  const supplyGapTracks = recipe.tracks.filter(r => r.enabled && r.maxMinutes > 0 && minutesByTrack[r.track] === 0).map(r => r.track);
  return { recipeId: recipe.recipeId, totalMinutesUsed, totalBudgetMinutes, minutesByTrack, supplyGapTracks, itemCount: seen.size };
}

export function resolveTodayHostView(
  settings: TodayHostInput,
  rules: readonly PlanRule[],
  goals: readonly PlanGoal[],
  graphSources: readonly ReentryConceptSource[],
): TodayHostView {
  const timeZone = settings.timeZone ?? 'Asia/Shanghai';
  const campaignState = resolveCampaignState({ now: settings.now, timeZone, rules, deadlines: [], goals });
  const bucket: MicroTimeBucket | undefined =
    settings.duration === '3min' || (!settings.duration && settings.mode === 'one-hand')
      ? '3min'
      : settings.duration === '15min' || settings.duration === '45min+'
        ? settings.duration
        : undefined;
  const filter =
    settings.mode === 'one-hand' || bucket !== undefined || campaignState.phase === 'decompress'
      ? { ...(bucket !== undefined ? { bucket } : {}), inputMode: settings.mode === 'one-hand' ? ('one_hand' as const) : ('any' as const) }
      : undefined;
  const today = settings.day ?? isoDayAt(settings.now, timeZone);
  const lockedActivityIds: string[] = [];
  const deferredIds = new Set<string>();
  for (const r of rules) {
    if (r.kind === 'lock' && !r.warmup && r.date === today) lockedActivityIds.push(r.activityId);
    if ((r.kind === 'defer' && today !== undefined && today < r.until) || (r.kind === 'replace' && r.date === today)) {
      deferredIds.add(r.activityId);
      deferredIds.add(r.activityId.replace(/@\d+$/, ''));
    }
  }
  const recent = [settings.lastOpenedAt ?? settings.latestActivityAt, settings.latestDraftAt]
    .flatMap(at => at && Date.parse(at) <= Date.parse(settings.now) ? [isoDayAt(at, timeZone)] : []);
  if (!settings.lastOpenedAt && settings.latestVocabDay) recent.push(settings.latestVocabDay);
  const lastDay = recent.filter((d): d is string => !!d && !!today && d <= today).sort().at(-1);
  const inactiveDays = !settings.paused && lastDay && today ? dayDistance(lastDay, today) : 0;
  const recovering = settings.recovering || campaignState.phase === 'decompress';
  const reentryPlan = buildLongBreakReentryPlan({
    inactiveDays: recovering ? 0 : inactiveDays,
    concepts: settings.paused
      ? []
      : graphSources.map(s => ({
          conceptId: s.id, title: s.title, examWeight: 1,
          ...(s.condition && { condition: s.condition }),
          retentionProbability: s.retrievability ?? (s.masteryLevel === 'solid' ? 0.78 : s.masteryLevel === 'fading' || s.masteryLevel === 'weak' ? 0.35 : null),
          ...(deferredIds.has(s.id) || deferredIds.has(`concept:${s.id}`) ? { refused: true as const } : {}),
        })),
    lockedActivityIds: settings.paused ? [] : lockedActivityIds,
  });
  return {
    campaignState,
    reentryPlan: { ...reentryPlan, inactiveDays },
    asymmetricRecipe: resolveActiveRecipe(goals, rules),
    today,
    timeZone,
    inactiveDays,
    lockedActivityIds,
    filter,
  };
}

export function resolveTomorrowWarmupPreview(
  now: string,
  timeZone: string | undefined,
  paused: boolean,
  input: TodayInput,
  target?: ReturnType<typeof tomorrowWarmupDay> | null,
  focus?: Pick<PlanCandidate, 'id' | 'open'>,
): TomorrowWarmup {
  const zone = timeZone ?? 'Asia/Shanghai';
  try {
    if (target === null) return { day: '', timeZone: zone, state: 'unavailable' };
    return planTomorrowWarmup(target ?? tomorrowWarmupDay(now, zone), paused ? null : input, focus);
  } catch {
    return { day: '', timeZone: zone, state: 'unavailable' };
  }
}

export function applyMicroFilter<T extends MicroActivityCandidate & {
  state?: string;
  date?: string;
  open?: { kind: string; id: string; rev: number } | null;
  refused?: boolean;
}>(candidates: readonly T[], view: TodayHostView, rules: readonly PlanRule[] = []): readonly T[] {
  if (!view.filter) return candidates;
  const locked = new Set(view.lockedActivityIds);
  if (view.today !== undefined && rules.length > 0) {
    const { warmup } = todayWarmupRules(rules, view.today, view.timeZone, candidates);
    if (warmup !== null) locked.add(warmup);
  }
  const kept: T[] = [];
  const filterable: T[] = [];
  for (const item of candidates) {
    if (isProtectedToday(item, locked, view.today)) kept.push(item);
    else filterable.push(item);
  }
  const { admitted } = filterMicroActivities(filterable, { ...view.filter, campaignPhase: view.campaignState.phase });
  return [...kept, ...admitted];
}

export function projectPostExamLossAttribution(
  scopes: readonly { readonly scopeId: string; readonly label?: string }[],
  policy: TriagePolicy,
): PostExamLossAttributionView {
  const plannedConcessions: PostExamLossAttributionItem[] = [];
  const unexpectedGaps: PostExamLossAttributionItem[] = [];
  const seen = new Set<string>();
  for (const scope of scopes) {
    const scopeId = scope.scopeId.trim();
    const key = examScopeTitle(scopeId);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const matched = policy.entries.find(e => examScopeTitle(e.scopeId) === key);
    const result = attributeExamLoss(matched?.scopeId ?? scopeId, policy);
    const scopeLabel = examScopeLabel(scope, matched?.label);
    const item: PostExamLossAttributionItem = { ...result, scopeId, scopeLabel };
    if (result.attribution === 'planned_concession') plannedConcessions.push(item);
    else unexpectedGaps.push(item);
  }
  const summary =
    plannedConcessions.length && unexpectedGaps.length
      ? `${plannedConcessions.length} 项属于计划内放行（零愧疚），${unexpectedGaps.length} 项属于核心盘失分，先温和补回核心盘即可。`
      : plannedConcessions.length
        ? `这 ${plannedConcessions.length} 项均为考前约定的计划内放行，不计入追账。`
        : unexpectedGaps.length
          ? `${unexpectedGaps.length} 项落在核心盘内，休整后挑最稳的一步补回即可。`
          : '当前暂无需要归因的考后失分项。';
  return { plannedConcessions, unexpectedGaps, summary };
}

export function projectTodayCopilotExtras(input: {
  readonly now: string;
  readonly timeZone: string;
  readonly day: string;
  readonly rules: readonly (RuleRef & { data: PlanRule })[];
  readonly queryMode?: string | null;
  readonly c5Signals: TodayC5Signals;
  readonly calmShieldActive?: boolean | undefined;
  readonly carePaused?: boolean;
  readonly protectedItems: readonly { readonly title: string; readonly state?: string; readonly date?: string; readonly minutes: number }[];
  readonly items: readonly { readonly candidate: { readonly topic: string; readonly conceptIds?: readonly string[] } }[];
  readonly quietExtras?: boolean;
  readonly schoolPulse?: SchoolPulseResult | null;
  readonly triagePolicy?: TriagePolicy | null;
  readonly examLossScopes?: readonly { readonly scopeId: string; readonly label?: string }[];
}): TodayCopilotExtras {
  const rules = input.rules.map(({ data, id, rev }) => ({ ...data, id, rev }));
  const roamMode = isRoamModeActive(rules, input.day, input.queryMode, input.c5Signals);
  const schoolStorm = activeStormRule(rules, input.day);
  const completedToday = input.protectedItems.filter(i => i.state === 'completed' && i.date === input.day);
  const calmShieldActive = input.calmShieldActive ?? resolveCampaignArc({
    now: input.now, timeZone: input.timeZone,
    exams: rules.flatMap(r => (r.kind === 'exam' ? [{ ref: r.id, date: r.date }] : [])),
  }).policy.calmShield;
  const examLossAttribution =
    input.triagePolicy && input.examLossScopes?.length
      ? projectPostExamLossAttribution(input.examLossScopes, input.triagePolicy)
      : undefined;
  return {
    roamMode,
    schoolStorm,
    signOffCard: buildDignifiedSignOff({
      now: input.now,
      timeZone: input.timeZone,
      completedTitles: completedToday.map(i => i.title),
      remainingCount: input.items.length,
      minutesCompleted: completedToday.reduce((sum, i) => sum + i.minutes, 0),
      optimalStopMinutes: input.c5Signals.optimalStopMinutes,
      eveningCutoffHour: input.c5Signals.eveningCutoffHour,
      stormActive: schoolStorm !== null,
      fatigue: input.c5Signals.fatigue,
      calmShieldActive,
      carePaused: input.carePaused || input.c5Signals.carePaused,
    }),
    preClassHook: input.quietExtras || input.carePaused || input.c5Signals.carePaused ? null : buildPreClassHook({
      schoolPulse: input.schoolPulse ?? null,
      mistakeCrystals: input.c5Signals.mistakeCrystals,
      activeTopic: input.items[0]?.candidate.topic ?? null,
      activeConceptIds: input.items[0]?.candidate.conceptIds ?? [],
      progressTopics: rules.filter(r => r.kind === 'progress').map(r => r.topic),
    }),
    homeworkTriage: {
      activeSchoolwork: rules.flatMap(r => r.kind === 'schoolwork' && r.date === input.day
        ? [{ id: r.id, rev: r.rev, topic: r.topic, minutes: r.minutes }] : []),
    },
    c5Summary: summarizeTodayC5Signals(input.c5Signals),
    ...(examLossAttribution ? { examLossAttribution } : {}),
  };
}
