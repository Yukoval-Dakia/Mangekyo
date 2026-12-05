import {
  candidateTrackFor, RECIPE_TEMPLATES,
  type CurriculumTrack, type SubjectTrackRecipe,
} from './asymmetric-recipe.ts';
import { parseMicroDrillStudyRecord } from './views/micro-drill.ts';
import { packCandidates } from './offline-pack.ts';
import { filterMicroActivities, resolveCampaignState, type CampaignStateView, type MicroTimeBucket } from './campaign-and-micro.ts';
import { buildLongBreakReentryPlan, type LongBreakReentryPlan } from './exam-pacing-and-reentry.ts';
import type { GoalStatus } from './goal-values.ts';
import { todayWarmupRules, type PlanRule } from './rules.ts';
import {
  activeStormRule, buildDignifiedSignOff, buildPreClassHook, isRoamModeActive,
  type DignifiedSignOffCard, type PreClassHook, type RoamModeState, type StormRule,
} from './school-copilot.ts';
import type { SchoolPulseResult } from './school-pulse.ts';
import { summarizeTodayC5Signals, type TodayC5Signals, type TodayC5Summary } from './today-c5-signals.ts';
import type { TodayInput } from './today.ts';
import { planTomorrowWarmup, tomorrowWarmupDay, type TomorrowWarmup } from './tomorrow-warmup.ts';
export { tomorrowWarmupDay } from './tomorrow-warmup.ts';

type ReentryConceptSource = { readonly id: string; readonly title: string; readonly retrievability: number | null };

/** ISO calendar day in the given zone (organizer `dayOf` uses locale formatting, which is not ISO-safe). */
export function isoDayAt(instant: string, timeZone: string): string | undefined {
  const ms = Date.parse(instant);
  if (!Number.isFinite(ms)) return undefined;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date(ms));
    const pick = (type: string) => parts.find(part => part.type === type)?.value ?? '';
    return `${pick('year')}-${pick('month')}-${pick('day')}`;
  } catch { return undefined; }
}

export function inactiveDaysBetween(earlierIso: string | undefined, nowIso: string, timeZone: string): number {
  if (earlierIso === undefined) return 0;
  const earlier = isoDayAt(earlierIso, timeZone), now = isoDayAt(nowIso, timeZone);
  if (!earlier || !now) return 0;
  const ms = Date.UTC(Number(now.slice(0, 4)), Number(now.slice(5, 7)) - 1, Number(now.slice(8, 10))) -
    Date.UTC(Number(earlier.slice(0, 4)), Number(earlier.slice(5, 7)) - 1, Number(earlier.slice(8, 10)));
  return Math.max(0, Math.round(ms / 86400000));
}

export type TodayHostInput = {
  readonly now: string; readonly timeZone?: string; readonly day?: string; readonly paused?: boolean;
  readonly mode?: string | null; readonly duration?: string | null;
  readonly lastOpenedAt?: string; readonly latestActivityAt?: string;
};

export type TodayHostView = {
  readonly campaignState: CampaignStateView;
  readonly reentryPlan: LongBreakReentryPlan;
  readonly asymmetricRecipe: SubjectTrackRecipe;
  readonly today: string | undefined;
  readonly timeZone: string;
  readonly inactiveDays: number;
  readonly lockedActivityIds: readonly string[];
  readonly filter: { bucket?: MicroTimeBucket; inputMode: 'one_hand' | 'any' } | undefined;
};

export type TodayContinuity = {
  readonly completedTitle: string;
  readonly nextTitle: string;
};

export function buildTodayContinuity(
  inactiveDays: number,
  completions: readonly { readonly submittedAt: string; readonly title: string }[],
  nextTitle: string | undefined,
): TodayContinuity | null {
  if (inactiveDays < 1 || inactiveDays >= 21 || !nextTitle || completions.length === 0) return null;
  const latest = [...completions].sort((left, right) => Date.parse(right.submittedAt) - Date.parse(left.submittedAt))[0]!;
  return { completedTitle: latest.title, nextTitle };
}

function resolveActiveRecipe(
  goals: readonly { text: string | null }[],
  rules: readonly PlanRule[] = [],
): SubjectTrackRecipe {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]!;
    if (rule.kind === 'recipe') return rule.recipe;
  }
  const activeGoal = goals.map((g) => g.text?.trim() ?? '').find((text) => text.length > 0);
  if (!activeGoal) return RECIPE_TEMPLATES.balanced;
  const label = activeGoal.length > 48 ? `${activeGoal.slice(0, 48)}…` : activeGoal;
  return {
    ...RECIPE_TEMPLATES.balanced,
    recipeId: 'default-goal-balanced',
    subjectLabel: `${label}（四轨均衡起步，可按学科结构自定义）`,
  };
}

export type TodayAsymmetricAllocationSummary = {
  readonly recipeId: string;
  readonly totalMinutesUsed: number;
  readonly totalBudgetMinutes: number;
  readonly minutesByTrack: Readonly<Record<CurriculumTrack, number>>;
  readonly supplyGapTracks: readonly CurriculumTrack[];
  readonly itemCount: number;
};

export function recordTrackCompletionDay(
  target: Partial<Record<CurriculumTrack, string>>,
  track: CurriculumTrack,
  day: string | undefined,
): void {
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
  const prev = target[track];
  if (!prev || day > prev) target[track] = day;
}

/** Infer curriculum track & completion day from a workbookAttempt or studyRecord value for revisitDays cadence. */
export function collectTrackCompletionFromFact(
  target: Partial<Record<CurriculumTrack, string>>,
  factType: string,
  value: unknown,
  dayOf: (at: string) => string,
): void {
  if (!value || typeof value !== 'object') return;
  const raw = value as Record<string, unknown>;
  if (factType === 'activity.workbookAttempt') {
    if (typeof raw.submittedAt !== 'string') return;
    let day: string;
    try { day = dayOf(raw.submittedAt); } catch { return; }
    const questions = Array.isArray((raw.paper as { questions?: unknown[] } | undefined)?.questions)
      ? (raw.paper as { questions: unknown[] }).questions.length
      : 4;
    recordTrackCompletionDay(target, questions <= 3 ? 'memory' : 'construction', day);
    return;
  }
  if (factType === 'activity.studyRecord') {
    if (typeof raw.text === 'string') {
      const micro = parseMicroDrillStudyRecord(raw.text);
      if (micro) {
        const track: CurriculumTrack =
          micro.kind === 'sensory_anchor' || micro.kind === 'fault_microcard' ? 'memory'
            : micro.kind === 'dual_source' ? 'context_input'
              : 'fluency';
        recordTrackCompletionDay(target, track, micro.day);
        return;
      }
    }
    if (raw.offlinePack && typeof raw.submittedAt === 'string') {
      const packId = typeof (raw.offlinePack as { id?: unknown }).id === 'string'
        ? (raw.offlinePack as { id: string }).id : '';
      const matchedPack = packCandidates().find(p => p.id === packId);
      const track: CurriculumTrack = matchedPack ? candidateTrackFor(matchedPack) : 'fluency';
      try { recordTrackCompletionDay(target, track, dayOf(raw.submittedAt)); } catch { /* ignore */ }
    }
  }
}

/** Project live per-track time allocation & honest supply gaps directly from the final scheduled Today plan. */
export function projectTodayTrackAllocation(
  recipe: SubjectTrackRecipe,
  scheduled: readonly {
    readonly id: string; readonly title: string; readonly topic: string;
    readonly kind: string; readonly minutes: number;
    readonly state?: 'in-progress' | 'completed'; readonly refused?: boolean;
  }[],
  effectiveBudgetMinutes?: number,
): TodayAsymmetricAllocationSummary {
  const totalBudgetMinutes = Math.max(
    0,
    Math.floor(
      effectiveBudgetMinutes === undefined
        ? recipe.totalBudgetMinutes
        : Math.min(recipe.totalBudgetMinutes, effectiveBudgetMinutes),
    ),
  );
  const minutesByTrack: Record<CurriculumTrack, number> = {
    memory: 0,
    fluency: 0,
    construction: 0,
    context_input: 0,
  };
  let totalMinutesUsed = 0;
  let itemCount = 0;
  const seen = new Set<string>();
  for (const item of scheduled) {
    if (seen.has(item.id) || item.refused || item.state === 'completed') continue;
    if (!Number.isFinite(item.minutes) || item.minutes <= 0) continue;
    seen.add(item.id);
    const track = candidateTrackFor(item);
    minutesByTrack[track] += item.minutes;
    totalMinutesUsed += item.minutes;
    itemCount += 1;
  }
  const supplyGapTracks: CurriculumTrack[] = [];
  for (const rule of recipe.tracks) {
    if (!rule.enabled || rule.maxMinutes <= 0) continue;
    if (minutesByTrack[rule.track] === 0) supplyGapTracks.push(rule.track);
  }
  return {
    recipeId: recipe.recipeId,
    totalMinutesUsed,
    totalBudgetMinutes,
    minutesByTrack,
    supplyGapTracks,
    itemCount,
  };
}

const HEAVY_KINDS = new Set(['exam', 'simulation', 'mock', 'timed', 'lesson', 'practice', 'drill']);

/** Campaign, micro-filter selection and long-break reentry inputs shared by the today host. */
export function resolveTodayHostView(
  settings: TodayHostInput,
  rules: readonly PlanRule[],
  goals: readonly { id: string; text: string | null; status: GoalStatus }[],
  graphSources: readonly ReentryConceptSource[],
): TodayHostView {
  const timeZone = settings.timeZone ?? 'Asia/Shanghai';
  const campaignState = resolveCampaignState({
    now: settings.now, timeZone, rules, deadlines: [], goals,
  });
  const bucket: MicroTimeBucket | undefined =
    settings.duration === '3min' || settings.duration === '15min' || settings.duration === '45min+'
      ? settings.duration : undefined;
  const filtering = settings.mode === 'one-hand' || bucket !== undefined || campaignState.phase === 'decompress';
  const filter = filtering
    ? { ...(bucket !== undefined ? { bucket } : {}), inputMode: settings.mode === 'one-hand' ? 'one_hand' as const : 'any' as const }
    : undefined;
  const today = settings.day ?? isoDayAt(settings.now, timeZone);
  const lockedActivityIds = rules
    .filter((rule): rule is Extract<PlanRule, { kind: 'lock' }> =>
      rule.kind === 'lock' && !rule.warmup && rule.date === today)
    .map(rule => rule.activityId);
  const deferredIds = new Set<string>();
  const addDeferred = (id: string) => {
    deferredIds.add(id);
    const stripped = id.replace(/@\d+$/, '');
    if (stripped !== id) deferredIds.add(stripped);
  };
  for (const rule of rules) {
    if (rule.kind === 'defer' && today !== undefined && today < rule.until) addDeferred(rule.activityId);
    if (rule.kind === 'replace' && rule.date === today) addDeferred(rule.activityId);
  }
  const inactiveDays = settings.paused ? 0
    : settings.lastOpenedAt !== undefined ? inactiveDaysBetween(settings.lastOpenedAt, settings.now, timeZone)
    : settings.latestActivityAt !== undefined ? inactiveDaysBetween(settings.latestActivityAt, settings.now, timeZone)
    : 0;
  const reentryPlan = buildLongBreakReentryPlan({
    inactiveDays,
    concepts: settings.paused ? [] : graphSources.map(source => ({
      conceptId: source.id, title: source.title, retentionProbability: source.retrievability, examWeight: 1,
      ...(deferredIds.has(source.id) || deferredIds.has(`concept:${source.id}`) ? { refused: true as const } : {}),
    })),
    lockedActivityIds: settings.paused ? [] : lockedActivityIds,
  });
  return { campaignState, reentryPlan, asymmetricRecipe: resolveActiveRecipe(goals, rules), today, timeZone, inactiveDays, lockedActivityIds, filter };
}

export function resolveTomorrowWarmupPreview(
  now: string,
  timeZone: string | undefined,
  paused: boolean,
  input: TodayInput,
): TomorrowWarmup {
  const zone = timeZone ?? 'Asia/Shanghai';
  try {
    return planTomorrowWarmup(tomorrowWarmupDay(now, zone), paused ? null : input);
  } catch {
    return { day: '', timeZone: zone, state: 'unavailable' };
  }
}

/** Apply the optional micro filter while strictly preserving protected (locked/warmup/in-progress/today-completed) items. */
export function applyMicroFilter<T extends {
  id: string; minutes: number; kind?: string; input?: 'tap' | 'voice' | 'write';
  oneHandFriendly?: boolean; state?: string; date?: string;
  open?: { kind: string; id: string; rev: number } | null; refused?: boolean;
}>(
  candidates: readonly T[], view: TodayHostView, rules: readonly PlanRule[] = [],
): readonly T[] {
  if (!view.filter) return candidates;
  const locked = new Set(view.lockedActivityIds);
  if (view.today !== undefined && rules.length > 0) {
    const { warmup } = todayWarmupRules(
      rules,
      view.today,
      view.timeZone,
      candidates.map(item => ({
        id: item.id,
        open: item.open ?? null,
        ...(item.refused !== undefined ? { refused: item.refused } : {}),
        minutes: item.minutes,
      })),
    );
    if (warmup !== null) locked.add(warmup);
  }
  const isProtected = (item: T) =>
    locked.has(item.id) || item.state === 'in-progress' || (item.state === 'completed' && item.date === view.today);
  const kept: T[] = [];
  const filterable: T[] = [];
  for (const item of candidates) {
    if (isProtected(item)) kept.push(item);
    else filterable.push(item);
  }
  if (view.filter.bucket !== undefined) {
    const { admitted } = filterMicroActivities(filterable, {
      bucket: view.filter.bucket, inputMode: view.filter.inputMode, campaignPhase: view.campaignState.phase,
    });
    return [...kept, ...admitted];
  }
  // When no explicit duration bucket was requested, only enforce the active mode / decompress heavy-load guard.
  const admitted = filterable.filter(item => {
    if (view.filter!.inputMode === 'one_hand') {
      const ok = item.oneHandFriendly !== false &&
        (item.oneHandFriendly === true || item.input === 'tap' || item.input === 'voice');
      if (!ok) return false;
    }
    if (view.campaignState.phase === 'decompress') {
      const heavy = item.kind === 'exam' || (item.kind !== undefined && HEAVY_KINDS.has(item.kind) && item.minutes > 20);
      if (heavy) return false;
    }
    return true;
  });
  return [...kept, ...admitted];
}

export type TodayCopilotExtras = {
  readonly roamMode: RoamModeState;
  readonly schoolStorm: StormRule | null;
  readonly signOffCard: DignifiedSignOffCard;
  readonly preClassHook: PreClassHook | null;
  readonly homeworkTriage: { readonly activeSchoolwork: readonly { readonly topic: string; readonly minutes: number }[] };
  readonly c5Summary: TodayC5Summary;
};

export function projectTodayCopilotExtras(input: {
  readonly now: string;
  readonly timeZone: string;
  readonly day: string;
  readonly rules: readonly PlanRule[];
  readonly queryMode?: string | null;
  readonly c5Signals: TodayC5Signals;
  readonly protectedItems: readonly { readonly title: string; readonly state?: string; readonly date?: string; readonly minutes: number }[];
  readonly items: readonly { readonly candidate: { readonly topic: string } }[];
  readonly schoolPulse?: SchoolPulseResult | null;
}): TodayCopilotExtras {
  const roamMode = isRoamModeActive(input.rules, input.day, input.queryMode, input.c5Signals);
  const schoolStorm = activeStormRule(input.rules, input.day);
  const completedToday = input.protectedItems.filter((item) => item.state === 'completed' && item.date === input.day);
  const signOffCard = buildDignifiedSignOff({
    now: input.now,
    timeZone: input.timeZone,
    completedTitles: completedToday.map((item) => item.title),
    remainingCount: input.items.length,
    minutesCompleted: completedToday.reduce((sum, item) => sum + item.minutes, 0),
    optimalStopMinutes: input.c5Signals.optimalStopMinutes,
    eveningCutoffHour: input.c5Signals.eveningCutoffHour,
    stormActive: schoolStorm !== null,
    fatigueDetected: input.c5Signals.fatigueDetected,
  });
  const preClassHook = buildPreClassHook({
    schoolPulse: input.schoolPulse ?? null,
    mistakeCrystals: input.c5Signals.mistakeCrystals,
    activeTopic: input.items[0]?.candidate.topic ?? null,
    progressTopics: input.rules.filter((rule) => rule.kind === 'progress').map((rule) => rule.topic),
  });
  const activeSchoolwork = input.rules
    .filter((rule): rule is Extract<PlanRule, { kind: 'schoolwork' }> => rule.kind === 'schoolwork' && rule.date === input.day)
    .map((rule) => ({ topic: rule.topic, minutes: rule.minutes }));
  return {
    roamMode,
    schoolStorm,
    signOffCard,
    preClassHook,
    homeworkTriage: { activeSchoolwork },
    c5Summary: summarizeTodayC5Signals(input.c5Signals),
  };
}
