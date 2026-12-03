import {
  factId,
  stableId,
  isFactNotFound,
  isFactReadDenied,
  mapKernelError,
  readable,
  type FactId,
  type FactSnapshot,
  type PipelineBus,
  type ReadContext,
  type ReadTransaction,
  type Revision,
} from '@mangekyo/kernel';
import todayDeriver from './derivers/today.ts';
import type { GoalStatus } from './goal-values.ts';
import { openPack } from './offline-pack.ts';
import saveRule from './commands/save-rule.ts';
import setGoalStatus from './commands/set-goal-status.ts';
import { createOrganizerTask, setOrganizerTaskDone } from './organizer-task-values.ts';
import { mergePackCandidatesWithCompletion, parseOfflinePackSubmit, parseOrganizerTaskInput, parseOrganizerOpenRev } from './organizer-slice.ts';
import { projectFaultMicrocardDrips, type FaultMicrocardDripProposal } from './asymmetric-recipe.ts';
import { countStabilizedMicrocardsByDrip, parseMicroDrillStudyRecord, type MicroDrillProgressRecord } from './micro-drill-host.ts';
import { planRule, planRuleType, revokedDripIdsFromRules, TomorrowWarmupConflict, type PlanRule } from './rules.ts';
import {
  projectFreshMaterialCandidates,
  projectGraphAndBankCandidates,
  projectPendingCorrectionCandidates,
  todayDuration,
  type PlanCandidate,
} from './today.ts';
import {
  applyMicroFilter,
  collectTrackCompletionFromFact,
  projectTodayTrackAllocation,
  resolveTodayHostView,
  resolveTomorrowWarmupPreview,
  tomorrowWarmupDay,
  buildTodayContinuity,
  type TodayHostView,
} from './today-host-extras.ts';

export function translateOrganizerHostError<E extends Error>(
  error: unknown,
  makeError: (status: number, message: string) => E,
  isKnownError: (error: unknown) => boolean,
): Error {
  if (isKnownError(error)) return error as Error;
  if (error instanceof TomorrowWarmupConflict) return makeError(409, error.message);
  if (isFactNotFound(error)) return makeError(400, '链接的材料或要恢复的版本不存在。');
  if (isFactReadDenied(error)) return makeError(403, '这份材料当前无法链接。');
  return mapKernelError<Error>(error, {
    duplicate_command: () => makeError(409, '同一个请求标识已经用于不同内容。'),
    revision_conflict: () => makeError(409, '这条记录已在别处更新。请刷新后再试。'),
    not_found: () => makeError(404, '这条记录不存在。'),
    retracted: () => makeError(409, '这条记录已经撤回。'),
    otherwise: () => (error instanceof Error ? error : new Error('安排保存失败。')),
  });
}

export function projectOrganizerCandidatesForDay<S>(
  papers: readonly FactSnapshot[],
  completed: ReadonlySet<string | null>,
  day: string,
  now: string,
  freshSources: readonly S[],
  pendingCorrections: ReturnType<typeof projectPendingCorrectionCandidates>,
  graphAndBank: ReturnType<typeof projectGraphAndBankCandidates>,
  todayPaperFn: (fact: FactSnapshot, completed: ReadonlySet<string | null>, day: string) => PlanCandidate | null | undefined,
  freshFn: (sources: readonly S[], now: string) => readonly PlanCandidate[] = projectFreshMaterialCandidates as never,
): PlanCandidate[] {
  return [
    ...papers.flatMap(fact => {
      const item = todayPaperFn(fact, completed, day);
      return item ? [item] : [];
    }),
    ...pendingCorrections,
    ...freshFn(freshSources, now),
    ...graphAndBank,
  ];
}

export async function openOrganizerTargetHost(
  params: URLSearchParams,
  bus: Pick<PipelineBus<FactSnapshot, 'organizer'>, 'resolve'>,
  options: {
    readonly materialType: string;
    readonly workbookPaperType: string;
    readonly validate: <I, V>(parse: (input: I) => V, input: I) => V;
    readonly makeError: (status: number, message: string) => Error;
  },
) {
  const kind = params.get('kind');
  const id = params.get('id') ?? '';
  const rev = options.validate(parseOrganizerOpenRev, params.get('rev'));
  if (kind === 'pack') return { kind, ...options.validate(() => openPack(id, rev), null) };
  const resolve = (type?: string) =>
    readable(() => bus.resolve([{ id: options.validate(factId, id), mode: 'following', rev, ...(type ? { type } : {}) }], 'organizer'));
  if (kind === 'material') {
    if ((await resolve(options.materialType))?.items[0]?.ref.rev === rev) {
      return { kind, id, rev, href: '/materials/saved/' + encodeURIComponent(id) };
    }
    throw options.makeError(404, '这份材料的冻结版本当前不可打开。');
  }
  if (kind !== 'activity') throw options.makeError(400, '活动类型无效。');
  if ((await resolve(options.workbookPaperType))?.items[0]) return { kind, id, rev, href: '/papers/' + id };
  if ((await resolve())?.items[0]) return { kind, id, rev, href: '/materials/records/' + encodeURIComponent(id) };
  throw options.makeError(404, '这份活动的冻结版本当前不可打开。');
}

export async function runTodayHostGatherAndDerive<FreshSource>(options: {
  readonly tx: ReadTransaction;
  readonly paused: boolean;
  readonly durationParam: string | null;
  readonly settings: {
    readonly now: string;
    readonly timeZone: string;
    readonly mode?: 'any' | 'one-hand' | 'voice';
    readonly lastOpenedAt?: string;
    readonly dayOf: (iso: string) => string;
  };
  readonly workbookPaperType: string;
  readonly workbookAttemptType: string;
  readonly studyRecordType: string;
  readonly validate: <I, V>(parse: (input: I) => V, input: I) => V;
  readonly gatherWith: (
    work: (ctx: import("@mangekyo/kernel").GatherContext) => Promise<Parameters<typeof todayDeriver.derive>[0]>,
  ) => Promise<{ plan: { kind: string; data?: unknown } }>;
  readonly iterateFacts: (tx: ReadTransaction, read: ReadContext) => AsyncIterable<FactSnapshot>;
  readonly readCurrentGoal: (tx: ReadTransaction, read: ReadContext) => Promise<
    | { state: 'set'; witness: { id: FactId; rev: number }; text: string | null; status: GoalStatus }
    | { state: string }
  >;
  readonly todayCompletion: (fact: FactSnapshot, day: string, dayOf: (iso: string) => string) => string | null;
  readonly factSubmittedAt: (value: unknown) => string | undefined;
  readonly noModel?: (() => Promise<boolean>) | undefined;
  readonly debugOfflinePack?: boolean | undefined;
  readonly rankCandidates?: (tx: ReadTransaction, candidates: readonly PlanCandidate[], now: string, read: ReadContext) => Promise<readonly string[]>;
  readonly todayPaper: (fact: FactSnapshot, completed: ReadonlySet<string | null>, day: string,
    visibleIntakePapers?: ReadonlySet<string>) => PlanCandidate | null | undefined;
  readonly loadGraphAndFaults: (
    tx: ReadTransaction,
    goalId: string | undefined,
    pendingFacts: readonly FactSnapshot[],
    paused: boolean,
    read: ReadContext,
    day: string,
  ) => Promise<{
    graphSources: Parameters<typeof projectGraphAndBankCandidates>[0];
    pendingCorrections: ReturnType<typeof projectPendingCorrectionCandidates>;
    freshSources: readonly FreshSource[];
    vocabRehearsal?: PlanCandidate | undefined;
    visibleIntakePapers?: ReadonlySet<string>;
    singleConceptFaults: (pendingByAttempt: ReadonlyMap<string, ReadonlySet<string>>) => readonly Omit<import("./asymmetric-recipe.ts").FaultWitnessInput, "stabilizedCardCount">[];
  }>;
}) {
  const { tx, paused, settings, validate } = options;
  const { dayOf, ...restSettings } = settings;
  let goal: { id: string; rev: number; text: string | null; status: GoalStatus } | null = null;
  const rules: { id: string; rev: Revision; data: PlanRule }[] = [];
  let hostView: TodayHostView | undefined;
  let tomorrowCandidates: Parameters<typeof todayDeriver.derive>[0]['candidates'] = [];
  let faultMicrocardDrips: readonly FaultMicrocardDripProposal[] = [];
  const debugOfflinePack = options.debugOfflinePack === true;
  const previousCompletions: { submittedAt: string; title: string }[] = [];
  const tomorrowTarget = (() => {
    try {
      return tomorrowWarmupDay(restSettings.now, restSettings.timeZone);
    } catch {
      return null;
    }
  })();

  const gathered = await options.gatherWith(async ({ read, snapshotTick }) => {
    const current = await options.readCurrentGoal(tx, read);
    goal = current.state === 'set' && 'witness' in current
      ? { id: current.witness.id, rev: current.witness.rev, text: current.text, status: current.status }
      : null;
    const day = dayOf(restSettings.now);
    const papers: FactSnapshot[] = [];
    const completed = new Set<string | null>();
    const tomorrowCompleted = new Set<string | null>();
    const pendingFacts: FactSnapshot[] = [];
    const lastCompletedByTrack: Partial<Record<'memory' | 'fluency' | 'construction' | 'context_input', string>> = {};
    const microRecords: MicroDrillProgressRecord[] = [];
    let latestActivityAt: string | undefined;

    for await (const fact of options.iterateFacts(tx, read)) {
      if (fact.type === planRuleType) {
        rules.push({ id: fact.ref.id, rev: fact.ref.rev, data: planRule(fact.value) });
      } else if (fact.type === options.workbookPaperType) {
        papers.push(fact);
      } else if (fact.type === options.workbookAttemptType || fact.type === options.studyRecordType) {
        completed.add(options.todayCompletion(fact, day, dayOf));
        const previousDay = new Date(Date.parse(day + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
        const submittedAt = options.factSubmittedAt(fact.value);
        if (submittedAt !== undefined && dayOf(submittedAt) === previousDay) {
          const title = fact.type === options.workbookAttemptType
            ? (fact.value as { paper?: { title?: unknown } }).paper?.title
            : (fact.value as { title?: unknown }).title;
          if (typeof title === 'string' && title.trim()) previousCompletions.push({ submittedAt, title: title.trim() });
        }
        if (tomorrowTarget) tomorrowCompleted.add(options.todayCompletion(fact, tomorrowTarget.day, dayOf));
        collectTrackCompletionFromFact(lastCompletedByTrack, fact.type, fact.value, dayOf);
        if (fact.type === options.studyRecordType && typeof (fact.value as { text?: unknown })?.text === 'string') {
          const parsed = parseMicroDrillStudyRecord((fact.value as { text: string }).text);
          if (parsed) microRecords.push(parsed);
        }
      }
      if (fact.type === options.workbookAttemptType || fact.type === options.studyRecordType) {
        const at = options.factSubmittedAt(fact.value);
        if (at !== undefined && at > (latestActivityAt ?? '')) latestActivityAt = at;
      }
      if (fact.type !== planRuleType && fact.type !== options.studyRecordType) {
        pendingFacts.push(fact);
      }
    }

    const loaded = await options.loadGraphAndFaults(tx, goal?.id, pendingFacts, paused, read, day);
    const gatheredRules = rules.map(r => r.data);
    hostView = resolveTodayHostView(
      {
        now: restSettings.now,
        timeZone: restSettings.timeZone,
        day,
        paused,
        ...(restSettings.mode !== undefined ? { mode: restSettings.mode } : {}),
        duration: options.durationParam,
        ...(restSettings.lastOpenedAt !== undefined ? { lastOpenedAt: restSettings.lastOpenedAt } : {}),
        ...(latestActivityAt !== undefined ? { latestActivityAt } : {}),
      },
      gatheredRules,
      goal ? [{ id: goal.id, text: goal.text, status: goal.status }] : [],
      loaded.graphSources,
    );

    if (!paused && loaded.pendingCorrections.length) {
      const pendingByAttempt = new Map<string, Set<string>>();
      for (const cand of loaded.pendingCorrections) {
        const pc = cand.pendingCorrection;
        if (!pc) continue;
        const set = pendingByAttempt.get(pc.attemptId) ?? new Set<string>();
        for (const itemId of pc.itemIds) set.add(itemId);
        if (set.size) pendingByAttempt.set(pc.attemptId, set);
      }
      const stabilized = countStabilizedMicrocardsByDrip(microRecords);
      faultMicrocardDrips = projectFaultMicrocardDrips(
        loaded.singleConceptFaults(pendingByAttempt).map(w => ({
          ...w,
          stabilizedCardCount: stabilized.get(`drip:${w.attemptId}:${w.conceptId}`) ?? 0,
        })),
        { maxDrips: 4, revokedIds: revokedDripIdsFromRules(gatheredRules) },
      );
    }

    const graphAndBank = paused ? [] : projectGraphAndBankCandidates(loaded.graphSources, gatheredRules);
    const todayCandidates = paused
      ? []
      : projectOrganizerCandidatesForDay(
          papers,
          completed,
          day,
          restSettings.now,
          loaded.freshSources,
          loaded.pendingCorrections,
          loaded.vocabRehearsal ? [...graphAndBank, loaded.vocabRehearsal] : graphAndBank,
          (fact, done, date) => options.todayPaper(fact, done, date, loaded.visibleIntakePapers),
        );
    tomorrowCandidates = paused || !tomorrowTarget
      ? []
      : projectOrganizerCandidatesForDay(
          papers,
          tomorrowCompleted,
          tomorrowTarget.day,
          tomorrowTarget.startsAt,
          loaded.freshSources,
          loaded.pendingCorrections,
          graphAndBank,
          (fact, done, date) => options.todayPaper(fact, done, date, loaded.visibleIntakePapers),
        );
    const includeBuiltinPacks = debugOfflinePack && todayCandidates.length === 0;
    const builtinCandidates = includeBuiltinPacks
      ? mergePackCandidatesWithCompletion(completed, day)
      : [];
    const candidates = applyMicroFilter([...todayCandidates, ...builtinCandidates], hostView, gatheredRules);
    const contentOrder = !paused && options.rankCandidates ? await options.rankCandidates(tx, candidates, restSettings.now, read) : undefined;
    return {
      ...restSettings,
      observedThrough: snapshotTick,
      ...validate(todayDuration, options.durationParam),
      ...(goal ? { goal } : {}),
      rules: gatheredRules,
      candidates,
      ...(contentOrder?.length ? { contentOrder } : {}),
      includeBuiltinPacks,
      lastCompletedByTrack,
      constraints: { budget_min: null, locks: [], deadlines: [] },
    };
  });

  if (gathered.plan.kind !== 'input') throw new Error('今天的输入未就绪。');
  const input = gathered.plan.data as Parameters<typeof todayDeriver.derive>[0];
  const outcome = await todayDeriver.derive(input);
  if (outcome.kind !== 'value') throw new Error(outcome.reason);
  if (!hostView) throw new Error('今天的活动视图未就绪。');
  const { campaignState, reentryPlan, asymmetricRecipe } = hostView;
  const asymmetricAllocation = projectTodayTrackAllocation(
    asymmetricRecipe,
    [...outcome.value.protectedItems, ...outcome.value.items.map(item => item.candidate)],
    outcome.value.budgetMinutes,
  );
  const tomorrowWarmup = resolveTomorrowWarmupPreview(restSettings.now, restSettings.timeZone, paused, {
    ...input,
    candidates: tomorrowCandidates,
  });
  const continuity = buildTodayContinuity(
    hostView.inactiveDays, previousCompletions, outcome.value.items[0]?.candidate.title,
  );
  return {
    ...outcome.value,
    alternatives: input.candidates.filter(c => outcome.value.shortlist.includes(c.id)),
    rules,
    goal,
    observedThrough: input.observedThrough,
    openedAt: restSettings.now,
    campaignState,
    reentryPlan,
    asymmetricRecipe,
    asymmetricAllocation,
    tomorrowWarmup,
    faultMicrocardDrips,
    continuity,
    reentry: null,
    ...(paused ? { paused: true as const } : {}),
  };
}

export function organizerPlanWrites(ports: {
  clientRequest: (value: unknown) => string;
  validate: <Input, Result>(parse: (input: Input) => Result, value: Input) => Result;
  write: (type: string, requestId: string, input: unknown, deletionWatermark?: string) => Promise<{ id: FactId; rev: FactSnapshot['ref']['rev'] }>;
  submitOfflinePack: string;
}) {
  return {
    rule: async (input: Record<string, unknown>) => {
      const requestId = ports.clientRequest(input.requestId);
      return ports.write(saveRule.type, requestId, ports.validate(saveRule.schema.parse, { ...input, id: input.id ?? stableId('plan-rule', requestId) }));
    },
    goal: async (input: Record<string, unknown>) =>
      ports.write(setGoalStatus.type, ports.clientRequest(input.requestId), ports.validate(setGoalStatus.schema.parse, input)),
    submit: async (input: Record<string, unknown>, deletionWatermark?: string) => {
      const { record, explanation, ...pack } = ports.validate(parseOfflinePackSubmit, input), requestId = ports.clientRequest(input.requestId);
      const ref = await ports.write(ports.submitOfflinePack, requestId,
        { id: factId(stableId('offline-pack-submission', requestId)), data: { consent: input.consent, pack, record } }, deletionWatermark);
      return { ...ref, result: pack.result, explanation };
    },
    task: async (input: unknown) => {
      const requestId = ports.clientRequest(input && typeof input === 'object' ? (input as Record<string, unknown>).requestId : undefined), parsed = ports.validate(parseOrganizerTaskInput, input);
      return parsed.kind === 'done'
        ? ports.write(setOrganizerTaskDone, requestId, parsed.commandInput)
        : ports.write(createOrganizerTask, requestId, { id: factId(stableId('organizer-task', requestId)), data: parsed.data });
    },
  };
}
