import { candidateTrackFor, RECIPE_TEMPLATES, type CurriculumTrack, type SubjectTrackRecipe } from '../asymmetric-recipe.ts';
import {
  filterMicroActivities, isHeavyForDecompress, isOneHandAllowed, resolveCampaignState,
  type CampaignStateView, type MicroTimeBucket,
} from '../campaign-and-micro.ts';
import { buildLongBreakReentryPlan, type LongBreakReentryPlan } from '../exam-pacing-and-reentry.ts';
import type { GoalStatus } from '../goal-values.ts';
import { packCandidates } from '../offline-pack.ts';
import { todayWarmupRules, type PlanRule } from '../rules.ts';
import {
  activeStormRule, buildDignifiedSignOff, buildPreClassHook, isRoamModeActive,
  type DignifiedSignOffCard, type PreClassHook, type RoamModeState, type StormRule,
} from '../school-copilot.ts';
import type { SchoolPulseResult } from '../school-pulse.ts';
import { summarizeTodayC5Signals, type TodayC5Signals, type TodayC5Summary } from '../today-c5-signals.ts';
import type { TodayInput } from '../today.ts';
import { planTomorrowWarmup, tomorrowWarmupDay, type TomorrowWarmup } from '../tomorrow-warmup.ts';
import { attributeExamLoss, type ExamLossAttribution, type TriagePolicy } from '../triage-policy.ts';
import { dayDistance, localDay } from '../validation.ts';
import { parseMicroDrillStudyRecord } from './micro-drill.ts';
import type { FirstWeekTraceEvent } from './first-week-arc.ts';

export { tomorrowWarmupDay, type TomorrowWarmup } from '../tomorrow-warmup.ts';
export { attributeExamLoss, type ExamLossAttribution, type TriagePolicy } from '../triage-policy.ts';

type ReentryConceptSource = { readonly id: string; readonly title: string; readonly retrievability: number | null; readonly masteryLevel?: string };
export type TodayHostInput = {
  readonly now: string; readonly timeZone?: string; readonly day?: string; readonly paused?: boolean;
  readonly mode?: string | null; readonly duration?: string | null;
  readonly lastOpenedAt?: string; readonly latestActivityAt?: string;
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
export type TodayCopilotExtras = {
  readonly roamMode: RoamModeState; readonly schoolStorm: StormRule | null; readonly signOffCard: DignifiedSignOffCard;
  readonly preClassHook: PreClassHook | null;
  readonly homeworkTriage: { readonly activeSchoolwork: readonly { readonly topic: string; readonly minutes: number }[] };
  readonly c5Summary: TodayC5Summary; readonly examLossAttribution?: PostExamLossAttributionView;
};

export function isoDayAt(instant: string, timeZone: string): string | undefined {
  return Number.isFinite(Date.parse(instant)) ? localDay(instant, timeZone) : undefined;
}

function inactiveDaysBetween(earlierIso: string | undefined, nowIso: string, timeZone: string): number {
  if (!earlierIso) return 0;
  const earlier = isoDayAt(earlierIso, timeZone),
    now = isoDayAt(nowIso, timeZone);
  return earlier && now ? Math.max(0, dayDistance(earlier, now)) : 0;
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
  const saved = rules.findLast((r): r is Extract<PlanRule, { kind: 'recipe' }> => r.kind === 'recipe');
  if (saved) return saved.recipe;
  const activeGoal = goals.map(g => g.text?.trim() ?? '').find(Boolean);
  if (!activeGoal) return RECIPE_TEMPLATES.balanced;
  const label = activeGoal.length > 48 ? `${activeGoal.slice(0, 48)}…` : activeGoal;
  return { ...RECIPE_TEMPLATES.balanced, recipeId: 'default-goal-balanced', subjectLabel: `${label}（四轨均衡起步，可按学科结构自定义）` };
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
  if (!value || typeof value !== 'object') return;
  const raw = value as Record<string, unknown>;
  if (factType === 'activity.workbookAttempt' && typeof raw.submittedAt === 'string') {
    try {
      const qs = Array.isArray((raw.paper as { questions?: unknown[] } | undefined)?.questions)
        ? (raw.paper as { questions: unknown[] }).questions.length
        : 4;
      recordTrackDay(target, qs <= 3 ? 'memory' : 'construction', dayOf(raw.submittedAt));
    } catch {
      /* ignore invalid timestamp */
    }
    return;
  }
  if (factType !== 'activity.studyRecord') return;
  if (typeof raw.text === 'string') {
    const micro = parseMicroDrillStudyRecord(raw.text);
    if (micro) {
      recordTrackDay(
        target,
        micro.kind === 'sensory_anchor' || micro.kind === 'fault_microcard'
          ? 'memory'
          : micro.kind === 'dual_source'
            ? 'context_input'
            : 'fluency',
        micro.day,
      );
      return;
    }
  }
  if (raw.offlinePack && typeof raw.submittedAt === 'string') {
    const packId = typeof (raw.offlinePack as { id?: unknown }).id === 'string' ? (raw.offlinePack as { id: string }).id : '';
    const matched = packCandidates().find(p => p.id === packId);
    try {
      recordTrackDay(target, matched ? candidateTrackFor(matched) : 'fluency', dayOf(raw.submittedAt));
    } catch {
      /* ignore */
    }
  }
}

export function projectTodayTrackAllocation(
  recipe: SubjectTrackRecipe,
  scheduled: readonly {
    readonly id: string;
    readonly title: string;
    readonly topic: string;
    readonly kind: string;
    readonly minutes: number;
    readonly state?: 'in-progress' | 'completed';
    readonly refused?: boolean;
  }[],
  effectiveBudgetMinutes?: number,
): TodayAsymmetricAllocationSummary {
  const totalBudgetMinutes = Math.max(
    0,
    Math.floor(
      effectiveBudgetMinutes === undefined ? recipe.totalBudgetMinutes : Math.min(recipe.totalBudgetMinutes, effectiveBudgetMinutes),
    ),
  );
  const minutesByTrack: Record<CurriculumTrack, number> = { memory: 0, fluency: 0, construction: 0, context_input: 0 };
  let totalMinutesUsed = 0,
    itemCount = 0;
  const seen = new Set<string>();
  for (const item of scheduled) {
    if (seen.has(item.id) || item.refused || item.state === 'completed' || !Number.isFinite(item.minutes) || item.minutes <= 0) continue;
    seen.add(item.id);
    minutesByTrack[candidateTrackFor(item)] += item.minutes;
    totalMinutesUsed += item.minutes;
    itemCount += 1;
  }
  const supplyGapTracks = recipe.tracks.filter(r => r.enabled && r.maxMinutes > 0 && minutesByTrack[r.track] === 0).map(r => r.track);
  return { recipeId: recipe.recipeId, totalMinutesUsed, totalBudgetMinutes, minutesByTrack, supplyGapTracks, itemCount };
}

export function resolveTodayHostView(
  settings: TodayHostInput,
  rules: readonly PlanRule[],
  goals: readonly { id: string; text: string | null; status: GoalStatus }[],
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
  const lockedActivityIds = rules
    .filter((r): r is Extract<PlanRule, { kind: 'lock' }> => r.kind === 'lock' && !r.warmup && r.date === today)
    .map(r => r.activityId);
  const deferredIds = new Set<string>();
  for (const r of rules) {
    if ((r.kind === 'defer' && today !== undefined && today < r.until) || (r.kind === 'replace' && r.date === today)) {
      deferredIds.add(r.activityId);
      deferredIds.add(r.activityId.replace(/@\d+$/, ''));
    }
  }
  const inactiveDays = settings.paused
    ? 0
    : inactiveDaysBetween(settings.lastOpenedAt ?? settings.latestActivityAt, settings.now, timeZone);
  const reentryPlan = buildLongBreakReentryPlan({
    inactiveDays,
    concepts: settings.paused
      ? []
      : graphSources.map(s => ({
          conceptId: s.id, title: s.title, examWeight: 1,
          retentionProbability: s.retrievability ?? (s.masteryLevel === 'solid' ? 0.78 : s.masteryLevel === 'fading' || s.masteryLevel === 'weak' ? 0.35 : null),
          ...(deferredIds.has(s.id) || deferredIds.has(`concept:${s.id}`) ? { refused: true as const } : {}),
        })),
    lockedActivityIds: settings.paused ? [] : lockedActivityIds,
  });
  return {
    campaignState,
    reentryPlan,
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
): TomorrowWarmup {
  const zone = timeZone ?? 'Asia/Shanghai';
  try {
    return planTomorrowWarmup(tomorrowWarmupDay(now, zone), paused ? null : input);
  } catch {
    return { day: '', timeZone: zone, state: 'unavailable' };
  }
}

export function applyMicroFilter<
  T extends {
    id: string;
    minutes: number;
    kind?: string;
    input?: 'tap' | 'voice' | 'write';
    oneHandFriendly?: boolean;
    state?: string;
    date?: string;
    open?: { kind: string; id: string; rev: number } | null;
    refused?: boolean;
  },
>(candidates: readonly T[], view: TodayHostView, rules: readonly PlanRule[] = []): readonly T[] {
  if (!view.filter) return candidates;
  const locked = new Set(view.lockedActivityIds);
  if (view.today !== undefined && rules.length > 0) {
    const { warmup } = todayWarmupRules(
      rules,
      view.today,
      view.timeZone,
      candidates.map(c => ({
        id: c.id,
        open: c.open ?? null,
        ...(c.refused !== undefined ? { refused: c.refused } : {}),
        minutes: c.minutes,
      })),
    );
    if (warmup !== null) locked.add(warmup);
  }
  const kept: T[] = [];
  const filterable: T[] = [];
  for (const item of candidates) {
    if (locked.has(item.id) || item.state === 'in-progress' || (item.state === 'completed' && item.date === view.today)) kept.push(item);
    else filterable.push(item);
  }
  if (view.filter.bucket !== undefined) {
    return [
      ...kept,
      ...filterMicroActivities(filterable, {
        bucket: view.filter.bucket,
        inputMode: view.filter.inputMode,
        campaignPhase: view.campaignState.phase,
      }).admitted,
    ];
  }
  return [
    ...kept,
    ...filterable.filter(
      item =>
        (view.filter!.inputMode !== 'one_hand' || isOneHandAllowed(item)) &&
        (view.campaignState.phase !== 'decompress' || !isHeavyForDecompress(item)),
    ),
  ];
}

const asRecLoose = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const strLoose = (v: unknown, max = 240): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const t = v.replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, max) : undefined;
};

/** Collect first-week usage trace events from one already-authorized fact (pure, zero DB/LLM). */
export function collectFirstWeekTrace(
  target: FirstWeekTraceEvent[],
  fact: { readonly type: string; readonly value: unknown; readonly purpose?: readonly string[] },
): void {
  const teachingVisible = !fact.purpose || fact.purpose.includes('teaching') || fact.purpose.includes('all');
  const base = { teachingVisible };
  const value = asRecLoose(fact.value);
  if (fact.type === 'learner.cognitiveRebuttal') {
    const kind = strLoose(value.kind, 40);
    if (kind !== 'lucky_guess' && kind !== 'execution_slip' && kind !== 'feel_shaky' && kind !== 'feel_solid_verify') return;
    const at = strLoose(value.declaredAt, 64);
    if (!at) return;
    const conceptId = strLoose(value.conceptId, 128);
    target.push({
      at,
      kind: kind === 'feel_solid_verify' ? 'correct' : 'struggle',
      ...(conceptId ? { conceptId } : {}),
      label: strLoose(value.note, 48) ?? conceptId ?? '这个知识点',
      durationMin: 8,
      ...base,
    });
    return;
  }
  if (fact.type === 'activity.studyRecord') {
    const text = strLoose(value.text, 4000) ?? '';
    const micro = parseMicroDrillStudyRecord(text);
    if (micro) {
      const at = micro.recordedAt ?? strLoose(value.submittedAt, 64) ?? `${micro.day}T12:00:00.000Z`;
      const microLabel = strLoose(value.title, 48) ?? strLoose(micro.taskId.replace(/^drip:|^personal:/, '').replace(/[:\-_]+/g, ' '), 48);
      target.push({
        at,
        kind: micro.outcome === 'incorrect' ? 'struggle' : micro.outcome === 'correct' ? 'correct' : 'session',
        ...(micro.conceptId ? { conceptId: micro.conceptId } : {}),
        ...(microLabel ? { label: microLabel } : {}),
        durationMin: 3,
        href: `/materials/records/${encodeURIComponent(micro.taskId)}`,
        ...base,
      });
      if (micro.kind === 'sensory_anchor') target.push({ at, kind: 'visual', durationMin: 2, ...base });
      return;
    }
    const submittedAt = strLoose(value.submittedAt, 64);
    if (submittedAt) target.push({ at: submittedAt, kind: 'session', durationMin: 10, ...base });
    return;
  }
  if (fact.type === 'activity.workbookAttempt') {
    const at = strLoose(value.submittedAt, 64);
    if (!at) return;
    const feedback = Array.isArray(value.feedback) ? value.feedback : [];
    const graded = feedback.filter(f => {
      const r = asRecLoose(f).result;
      return r === 'correct' || r === 'incorrect' || r === 'partial';
    });
    const correctCount = feedback.filter(f => asRecLoose(f).result === 'correct').length;
    const outcome = graded.length && correctCount === graded.length ? 'correct' : graded.length && correctCount === 0 ? 'struggle' : 'session';
    const title = strLoose(asRecLoose(value.paper).title, 48);
    target.push({ at, kind: outcome, ...(title ? { label: title } : {}), durationMin: 20, ...base });
  }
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
    if (!scopeId || seen.has(scopeId)) continue;
    seen.add(scopeId);
    const result = attributeExamLoss(scopeId, policy);
    const matched = policy.entries.find(e => e.scopeId === scopeId);
    const item: PostExamLossAttributionItem = { ...result, scopeLabel: scope.label?.trim() || matched?.label?.trim() || scopeId };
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
  readonly rules: readonly PlanRule[];
  readonly queryMode?: string | null;
  readonly c5Signals: TodayC5Signals;
  readonly protectedItems: readonly { readonly title: string; readonly state?: string; readonly date?: string; readonly minutes: number }[];
  readonly items: readonly { readonly candidate: { readonly topic: string } }[];
  readonly schoolPulse?: SchoolPulseResult | null;
  readonly triagePolicy?: TriagePolicy | null;
  readonly examLossScopes?: readonly { readonly scopeId: string; readonly label?: string }[];
}): TodayCopilotExtras {
  const roamMode = isRoamModeActive(input.rules, input.day, input.queryMode, input.c5Signals);
  const schoolStorm = activeStormRule(input.rules, input.day);
  const completedToday = input.protectedItems.filter(i => i.state === 'completed' && i.date === input.day);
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
      fatigueDetected: input.c5Signals.fatigueDetected,
    }),
    preClassHook: buildPreClassHook({
      schoolPulse: input.schoolPulse ?? null,
      mistakeCrystals: input.c5Signals.mistakeCrystals,
      activeTopic: input.items[0]?.candidate.topic ?? null,
      progressTopics: input.rules.filter(r => r.kind === 'progress').map(r => r.topic),
    }),
    homeworkTriage: {
      activeSchoolwork: input.rules
        .filter((r): r is Extract<PlanRule, { kind: 'schoolwork' }> => r.kind === 'schoolwork' && r.date === input.day)
        .map(r => ({ topic: r.topic, minutes: r.minutes })),
    },
    c5Summary: summarizeTodayC5Signals(input.c5Signals),
    ...(examLossAttribution ? { examLossAttribution } : {}),
  };
}
