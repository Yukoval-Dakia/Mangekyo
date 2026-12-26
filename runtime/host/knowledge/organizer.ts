import { misconceptionWitnesses, readMisconceptions, type LearnerMisconceptions } from './misconceptions.ts';
import { readWarmStartAnchor } from './textbook-reflections.ts';
import { personalTakeaways } from './personal-takeaways.ts';
import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import type { RecallPacket } from '@mangekyo/contracts/recall';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import {
  isRecord, readRecordedCommand, gatherSnapshot, readFactCollection, readValueRevisions, commandId, createBusScope, factId,
  isFactNotFound, isFactReadDenied,
  mapKernelError, readable, stableId, type ExternalSourceCheck, type CommandHooks, type Db, type FactSnapshot, type Json,
  type ExternalSourceRecipient, type LoadedModule, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { readGoal, readTasks } from '@mangekyo/module-activity/views/learning-overview';
import { materialType, storagePurpose } from '@mangekyo/module-activity/views/library-values';
import { organizerNoteType, organizerNoteView } from '@mangekyo/module-activity/views/organizer-note';
import { tryOr } from '@mangekyo/module-activity/views/validation';
import { submitOfflinePack } from '@mangekyo/module-activity/views/turn-values';
import { workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { ERROR_STAGE_META, normalizeWeaknessStatus } from '@mangekyo/module-learner/views/mastery';
import {
  competingIntuition, isGenericStageMisconceptionLabel, type OpenedMisconception,
} from '@mangekyo/module-learner/views/misconception';
import { collectGraphConceptSources } from '@mangekyo/module-learner/views/record-flow';
import { completeVocabRehearsal, vocabRehearsalForDay, vocabRehearsalRef } from '@mangekyo/module-learner/views/vocab-rehearsal';
import { projectPostExamAutopsy, type PostExamAutopsyInput } from '@mangekyo/module-plan/views/campaign-and-micro';
import type { GatherContext, Tick } from '@mangekyo/kernel';
import todaySlot from '@mangekyo/module-plan/slots/today';
import { deriveExamTaper, projectExamReview, stableExamAssetTopics } from '@mangekyo/module-plan/views/exam-taper';
import { buildPocketCheatSheetData, distinctMistakeCrystals } from '@mangekyo/module-plan/views/offline-deliverables';
import { openPack } from '@mangekyo/module-plan/views/offline-pack';
import {
  hasAnxiousSession, mergePackCandidatesWithCompletion, mergeStableTopics, projectOfflineTopics,
} from '@mangekyo/module-plan/views/organizer-slice';
import { TomorrowWarmupConflict } from '@mangekyo/module-plan/views/rules';
import { matchesC5Refusal, type TodayC5Signals } from '@mangekyo/module-plan/views/today-c5-signals';
import {
  buildTodayContinuity, projectTodayCopilotExtras, projectTodayTrackAllocation, resolveTodayHostView, resolveTomorrowWarmupPreview,
  tomorrowWarmupDay, type TodayHostView,
} from '@mangekyo/module-plan/views/today-extras';
import {
  isFirstHourMaterial, planTodayDeriver as todayName, projectTodayCandidates, todayDuration, type PlanCandidate, type TodayInput,
  type TodayPlan,
} from '@mangekyo/module-plan/views/today';
import { integer } from '@mangekyo/module-plan/views/validation';
import { buildSteadyStateNote, type SteadyStateConcept } from '@mangekyo/module-plan/views/transfer-bridge';
import { readFirstLessonReview } from './classroom-authority.ts';
import { retrievalContentOrder, retrieveStudioContext } from './studio-retrieval.ts';
import { prepareOrganizerNote, todaySettings } from '../core/activity-requests.ts';
import { examClock } from '@mangekyo/module-plan/views/campaign-and-micro';
import ruleFact from '@mangekyo/module-plan/facts/rule';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { externalSourceRecipient } from '../core/endpoint-kit.ts';
import { workspaceRouteRevision } from '../core/harness.ts';
import { modelRecipientId } from '../core/identity.ts';
import { loadSettings } from '../core/settings.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import {
  clientRequest, endpointCommand, endpointRequestId, isRequestError, openStudioEndpointHost, RequestError, requestError,
} from '../core/endpoint-kit.ts';
import { loadedCommandSchema, loadedDeriver, purpose, studioLearner, studioModule } from '../core/identity.ts';
import { examDisciplines } from './exam-disciplines.ts';
import { vocabularyReader } from './source-read.ts';
import { projectInterleavedDiscriminationCandidate, readMasterySnapshot, selectInterleavedStrategy } from './graph-mastery-read.ts';
import { readTodayRecoveryRhythm } from './recovery-rhythm.ts';
import { readShadowWarmup } from './shadow-observations.ts';
import { openStrategicAlignment } from './strategic-alignment.ts';
import {
  planningFlow, readTodayC5Signals, teachingConcept, openPlanningDay, vocabularyConcepts,
} from './organizer-planning.ts';
import {
  validate, parseOfflinePackSubmit, type OfflineSnapshot, openOrganizerReview, reviewTitleFlow,
} from './organizer-offline.ts';

export { openRelationReview, openWorkspaceRelation, type OpenedRelationSource } from './organizer-relations.ts';
export { readVocabSchedules, projectOrganizerCandidatesForDay } from './organizer-planning.ts';

type PlanningGraphSource = ReturnType<typeof collectGraphConceptSources>[number] & {
  readonly disciplineIds?: readonly string[];
};

async function planningConcepts(
  tx: ReadTransaction, { flowSnap, held, causes, directHolds }: Awaited<ReturnType<typeof planningFlow>>,
  now: string, timeZone: string, goalId?: string,
) {
  const allowed = (id: string) => !held.has(id) && teachingConcept(flowSnap, id);
  const disciplines = examDisciplines(flowSnap, allowed);
  const { assembled, signals } = await readTodayC5Signals(tx, now, timeZone, flowSnap.suppressedConceptIds, causes, directHolds);
  const refusalScope = signals.refusalScope ?? { targetIds: signals.refusedTopics, offerings: [], unscoped: false };
  const hasRefusal = refusalScope.unscoped || refusalScope.targetIds.length > 0;
  // 展示只用唯一且获准教学的学科。拒绝过滤按稳定身份核对本人可读概念及上游学科。
  const local = hasRefusal ? examDisciplines(flowSnap) : undefined;
  const refused = new Set<string>();
  const graphSources: PlanningGraphSource[] = collectGraphConceptSources(flowSnap, goalId).flatMap(source => {
    const display = allowed(source.id) ? disciplines.concept(source) : undefined;
    if (local) {
      const disciplineIds = [...local.refusalDisciplineIds(source.id, source.subject)];
      if (matchesC5Refusal({ id: source.id, conceptId: source.id, disciplineIds }, refusalScope)) {
        refused.add(source.id);
        return [];
      }
    }
    if (!display) return [];
    const visibleDisciplineIds = [...disciplines.refusalDisciplineIds(source.id, display.subject)];
    return [visibleDisciplineIds.length ? { ...display, disciplineIds: visibleDisciplineIds } : display];
  });
  return { disciplines, local, assembled, c5Signals: signals, refused, graphSources };
}

export async function todayVocabularyTitles(
  tx: ReadTransaction, now: string, timeZone: string, read: ReturnType<typeof vocabularyReader>, permitted: ReadonlySet<string>,
  held?: ReadonlySet<string>, causes?: LearnerMisconceptions,
) {
  const flow = await reviewTitleFlow(tx, held);
  const { graphSources } = await planningConcepts(tx, causes ? { ...flow, causes } : flow, now, timeZone);
  return (await vocabularyConcepts(flow.flowSnap, graphSources, read, permitted)).titles;
}

export function examPocketNotes(input: Parameters<typeof buildPocketCheatSheetData>[0]) {
  const [crystals, , review] = buildPocketCheatSheetData(input).panels;
  return input.examTaperTopics?.pocketTopics?.length ? review.items.filter(i => i.tag === '考前防雷') : crystals.items;
}

export function reviewEvidence(reading?: { independentCount: number; status: string }): Pick<SteadyStateConcept, 'state' | 'condition'> {
  if (!reading?.independentCount) return { state: 'unknown' };
  const { status } = reading;
  if (status === 'steady' || status === 'solid') return { state: 'observed', condition: 'steady' };
  if (normalizeWeaknessStatus(status)) return { state: 'observed', condition: 'shaky' };
  return { state: 'observed' };
}

const recallTopic: Readonly<Record<PlanCandidate['kind'], string>> = {
  review: '复习巩固', probe: '诊断练习', counterexample: '反例辨析',
  exam: '试卷复盘', recovery: '薄弱点补救', lesson: '新课预习',
};

export function nodePracticeRequest(input: Record<string, unknown>, nodeId: string) {
  const { requestId, count, durationMinutes } = input;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) return { error: '这次没能抽题，请重新试一次。' };
  if (count !== undefined && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 5)) {
    return { error: '抽题数量须为 1 到 5。' };
  }
  if (durationMinutes !== undefined && (
    typeof durationMinutes !== 'number' || !Number.isSafeInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 240
  )) {
    return { error: '练习时长无效。' };
  }
  const canonicalId = stableId('graph-quick-paper', nodeId, requestId, String(count), String(durationMinutes));
  return { canonicalId, count, durationMinutes, paperIds: [canonicalId, requestId].map(key => stableId('workbook-paper', key)) };
}

export function translateOrganizerError(error: unknown): Error {
  if (isRequestError(error)) return error as Error;
  if (error instanceof TomorrowWarmupConflict) return requestError(409, error.message);
  if (isFactNotFound(error)) return requestError(400, '链接的材料或要恢复的版本不存在。');
  if (isFactReadDenied(error)) return requestError(403, '这份材料当前无法链接。');
  return mapKernelError<Error>(error, {
    duplicate_command: () => requestError(409, '内容和上次不同，请刷新后重新提交。'),
    revision_conflict: () => requestError(409, '这条记录已在别处更新。请刷新后再试。'),
    not_found: () => requestError(404, '这条记录不存在。'),
    retracted: () => requestError(409, '这条记录已经撤回。'),
    otherwise: () => (error instanceof Error ? error : new Error('安排保存失败。')),
  });
}

function reviewCrystal(factId: string, value: OpenedMisconception['value'], title?: string) {
  const conceptTitle = title?.trim();
  // Assessment reasons already take precedence in value.rule. Only supplement a generic stage hint.
  const generic = value.errorStage && value.rule === ERROR_STAGE_META[value.errorStage].hint;
  const trap = generic && competingIntuition(value)?.trap.trim();
  const specific = trap && trap !== value.rule && trap !== value.patternKey && !isGenericStageMisconceptionLabel(trap);
  const rule = specific ? `留意「${trap}」这个易错点，${value.rule}` : value.rule;
  return { factId, rule, conceptId: value.conceptId, ...(conceptTitle && { conceptTitle }) };
}

const checkedMisconceptions = (causes: LearnerMisconceptions, check: ExternalSourceCheck, conceptIds?: readonly string[]) =>
  readMisconceptions(causes.tx, causes, conceptIds, {
    check: async fact => { await check(fact); return true; },
  });

export async function examMisconceptions(
  causes: LearnerMisconceptions, conceptIds: readonly string[], check: ExternalSourceCheck, titles?: ReadonlyMap<string, string>,
) {
  if (!conceptIds.length) return { crystals: [], sourceIds: [] };
  const { items } = await checkedMisconceptions(causes, check, conceptIds);
  // 分组 ID 保持节目期次稳定，授权复核使用背后的主事实和证据。
  return {
    crystals: distinctMistakeCrystals(items.map(({ value }) => reviewCrystal(value.id, value, titles?.get(value.conceptId)))),
    sourceIds: items.flatMap(item => misconceptionWitnesses(item).map(s => s.ref.id)),
  };
}

/** 仅解析当日原题对。重算出的替补组合须由本人重新选择。 */
export async function reopenBlindStrategy(
  tx: ReadTransaction, reference: string, maySend: ExternalSourceRecipient, now = new Date().toISOString(),
) {
  const parsed = /^([A-F0-9]{26})@([A-Za-z0-9_+./-]{1,80})$/.exec(reference);
  if (!parsed || (await readCarePauseStatus(tx, Date.parse(now))).active) return null;
  const { timeZone, dayOf } = todaySettings(new URLSearchParams({ timeZone: parsed[2]! }), now);
  const day = dayOf(now);
  const { held, flowSnap, causes } = await planningFlow(tx);
  const { signals } = await readTodayC5Signals(tx, now, timeZone, flowSnap.suppressedConceptIds, causes);
  const rules = [...flowSnap.factsById.values()].filter(f => f.type === ruleFact.type).map(f => ruleFact.schema.parse(f.data));
  const exams = rules.filter(r => r.kind === 'exam').sort((a, b) => a.date.localeCompare(b.date));
  const selected = await selectInterleavedStrategy(tx, {
    day, now, mode: null, rules, daysToExam: examClock(exams, day).daysToExam, carePaused: signals.carePaused,
    lightDay: Boolean(signals.fatigue), restDay: !!signals.restWeekdays?.includes(new Date(day).getUTCDay()),
    returned: false, activityDays: [],
  }, signals.refusalScope ?? signals.refusedTopics, held, flowSnap, maySend);
  return selected?.id === parsed[1] ? selected : null;
}

export function openOrganizer(
  db: Db, activity: LoadedModule, plan: LoadedModule, hooks: CommandHooks = createStudioCommandHooks(),
  carePause?: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> },
  noModel?: () => Promise<boolean>, now = () => new Date().toISOString(),
  python?: Pick<PythonDeriverHost, 'derive'>,
) {
  const saveRule = loadedCommandSchema(plan, 'plan.saveRule');
  const setGoalStatus = loadedCommandSchema(plan, 'plan.setGoalStatus');
  const planTodayDeriver = loadedDeriver<
    (ctx: GatherContext) => Promise<TodayInput>, TodayInput & { observedThrough: Tick }, TodayPlan
  >(plan, `${todayName}@1`, todaySlot.type);
  const host = openStudioEndpointHost(db);
  const strategic = openStrategicAlignment(db, { now });
  const access = { callerPurpose: storagePurpose, maySend: () => true };
  const bus = createBusScope(
    { db, learner: studioLearner },
    { actor: 'learner', purpose: storagePurpose, maySend: access.maySend, defaultPreset: 'organizer',
      presets: new Map([['organizer', (fact: FactSnapshot) => fact]]) },
    host.commandHandler([activity, plan], hooks),
  );

  async function write(type: string, requestId: string, input: unknown, deletionWatermark?: string) {
    const command = endpointCommand(storagePurpose, type, stableId('organizer-command', type, requestId), input as Json, deletionWatermark);
    const { wrote: [ref] } = await bus.mutate(command).catch(error => {
      throw translateOrganizerError(error);
    });
    if (!ref) throw new RequestError(500, '这次写入没有返回记录。');
    return { id: ref.id, rev: ref.rev };
  }

  async function dailyMistakeCrystals(
    causes: LearnerMisconceptions, check: ExternalSourceCheck, signals: TodayC5Signals,
    graph: Awaited<ReturnType<typeof planningConcepts>>['graphSources'], paused: boolean,
  ) {
    if (!graph.length || !signals.mistakeCrystals.length || signals.carePaused || paused) return [];
    const { items } = await checkedMisconceptions(causes, check);
    // C5 uses the licensed witness. Several concepts may share a submission.
    const byFact = Map.groupBy(items, item => misconceptionWitnesses(item)[0]?.ref.id as string | undefined);
    const concepts = new Map(graph.map(source => [source.id, source]));
    const refusalScope = signals.refusalScope ?? signals.refusedTopics;
    return signals.mistakeCrystals.flatMap(({ factId, rule }) => {
      const matches = byFact.get(factId);
      const index = matches?.findIndex(item => item.value.rule.trim() === rule) ?? -1;
      if (!matches || index < 0) return [];
      const { value } = matches.splice(index, 1)[0]!;
      // 错因正文也受概念的教学授权、暂缓与拒绝约束。
      const concept = concepts.get(value.conceptId);
      if (!concept || matchesC5Refusal({
        id: value.conceptId, conceptId: value.conceptId,
        ...(concept.disciplineIds ? { disciplineIds: concept.disciplineIds } : {}),
      }, refusalScope)) return [];
      return [reviewCrystal(value.id, value, concept.title)];
    });
  }

  const { calendar, readPlanRules, deliverables, openBookmark } = openOrganizerReview(
    host, now, gatherToday, async (tx, requestId, draft, wm) => {
      const id = factId(stableId('organizer-note', requestId));
      const command = prepareOrganizerNote(activity, draft, id);
      const key = commandId(stableId('organizer-command', command.type, requestId));
      const { wrote: [ref] } = await host.boundHandler([activity], hooks, tx)(
        endpointCommand(storagePurpose, command.type, key, command.input as Json, wm),
      ).catch(error => { throw translateOrganizerError(error); });
      if (!ref || ref.id !== id) throw new RequestError(500, '无法确认纸卡保存结果。');
      return { id, rev: ref.rev };
    },
  );

  async function gatherToday(
    tx: ReadTransaction, params: URLSearchParams, settings: ReturnType<typeof todaySettings>,
    check: ExternalSourceCheck,
    offline?: OfflineSnapshot,
  ) {
    const flow = offline?.flow ?? await planningFlow(tx);
    const { held, flowSnap, causes } = flow;
    // 只有考前复习引用待订正候选。日常口袋卡和考试当天仍独立组装 C5、错因与掌握依据。
    const needsCandidates = offline?.needsCandidates ?? true;
    const alignment = needsCandidates ? await strategic.getAlignmentInTx(tx, params, settings.now).catch(() => null) : null;
    const paused = (await carePause?.paused(tx)) === true;
    const { dayOf, ...restSettings } = settings;
    const [durationParam, rawMode] = [params.get('duration'), params.get('mode')];
    const tomorrowTarget = offline ? null : tryOr(() => tomorrowWarmupDay(restSettings.now, restSettings.timeZone)) ?? null;
    type Goal = NonNullable<TodayInput['goal']> & { rev: number };
    let goal: Goal | null = null;
    let hostView!: TodayHostView;
    let assembled!: Awaited<ReturnType<typeof readTodayC5Signals>>['assembled'];
    let c5Signals!: TodayC5Signals;
    let recallMeta: Pick<RecallPacket, 'receipt' | 'degraded' | 'omissions'> | undefined;
    let stableExamTopics: readonly string[] = [];
    let pocketConceptIds: readonly (string | null)[] = [];
    let examDates: PostExamAutopsyInput['examDates'] = [];
    const examSubjects = new Map<string, string>();
    let reviewConcepts: readonly SteadyStateConcept[] | undefined;
    const reviewSourceIds = new Set<string>();
    let graphSources!: Awaited<ReturnType<typeof planningConcepts>>['graphSources'];
    const day = dayOf(restSettings.now);
    const planning = openPlanningDay(host, tx, flow, settings, {
      day, paused, offline: Boolean(offline), tomorrowTarget,
    }, access.maySend);
    const { rules, completed, lastCompletedByTrack } = planning;
    // Only concept activities carry independent-answer practice evidence. Scope it to the
    // candidate list each plan sees so today's filters never erase the tomorrow preview's evidence.
    const conceptPractice = (list: readonly PlanCandidate[], nowMs: number) =>
      Object.fromEntries(list.flatMap(({ id, open }) => {
        if (open?.kind !== 'activity' || id !== `concept:${open.id}@${open.rev}`) return [];
        const stats = flowSnap.practice?.get(open.id);
        return stats && stats.lastAtMs <= nowMs ? [[id, stats] as const] : [];
      }));

    async function planInput({ read, snapshotTick }: GatherContext) {
      const current = await readGoal(tx, access, read);
      if (current.state === 'set' && 'witness' in current)
        goal = { id: current.witness.id, rev: current.witness.rev, text: current.text, status: current.status };
      const { latestActivityAt, latestDraftAt, latestVocabDay, lastInterleavedAt } =
        needsCandidates ? await planning.indexFacts(read) : {};
      const concepts = await planningConcepts(tx, flow, restSettings.now, restSettings.timeZone, goal?.id);
      const { disciplines, local, refused } = concepts;
      ({ assembled, c5Signals, graphSources } = concepts);
      const gatheredRules = (offline?.candidateRules ?? rules.map(r => r.data)).map(disciplines.rule);
      if (offline) {
        for (const id of local?.sourceIds ?? []) reviewSourceIds.add(id);
        for (const id of disciplines.sourceIds) reviewSourceIds.add(id);
      }
      if (!offline && planning.returnReceipts.length && !paused) {
        examDates = rules.flatMap(({ id, data }) => {
          const rule = disciplines.rule(data);
          return rule.kind === 'exam' ? [{ date: rule.date, ref: id, scope: rule.scope }] : [];
        });
        for (const source of graphSources)
          if (source.subject) examSubjects.set(source.id, source.subject);
      }
      const recovering = alignment?.campaignArc.phase === 'reset' || (examDates.length > 0 && projectPostExamAutopsy({
        ...restSettings, examDates, policy: null, receipts: planning.returnReceipts, losses: [],
      }).state === 'window');
      const resolveView = (sources: Parameters<typeof resolveTodayHostView>[3]) => resolveTodayHostView(
        { ...restSettings, day, paused, recovering, duration: durationParam,
          ...(latestActivityAt && { latestActivityAt }), ...(latestDraftAt && { latestDraftAt }),
          ...(latestVocabDay && { latestVocabDay }) },
        gatheredRules, goal ? [goal] : [], sources,
      );
      hostView = resolveView(graphSources);

      const todayCandidates = needsCandidates ? await planning.projectCandidates(
        read, gatheredRules, snapshotTick, graphSources, hostView, goal, examSubjects, refused,
      ) : [];
      const rollingLoad = c5Signals.carePaused ? undefined : planning.rollingLoadFor(gatheredRules, hostView, params);
      const refusalScope = c5Signals.refusalScope ?? c5Signals.refusedTopics;
      if (!offline && !paused) {
        const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
        const restDay = (c5Signals.restWeekdays?.includes(weekday) ?? false) || gatheredRules.some(
          r => (r.kind === 'rest_weekday' && r.weekday === weekday) || (r.kind === 'rest' && r.date === day),
        );
        const strategy = await projectInterleavedDiscriminationCandidate(tx, {
          day, now: restSettings.now, mode: rawMode, rules: gatheredRules,
          daysToExam: hostView.campaignState.daysToExam, carePaused: c5Signals.carePaused,
          lightDay: Boolean(rollingLoad?.compressed || c5Signals.fatigue || params.get('reducedPressure') === '1'),
          restDay,
          returned: hostView.reentryPlan.triggered || params.get('reentryWeek') === '1',
          activityDays: planning.activityDays(),
          ...(lastInterleavedAt && { lastInterleavedAt }),
        }, refusalScope, held, flowSnap);
        if (strategy) todayCandidates.push(strategy);
      }
      const useBuiltinPacks = !offline && (
        params.get('debugPack') === '1' ||
        process.env.MANGEKYO_DEBUG_OFFLINE_PACK === '1' ||
        (noModel ? await noModel().catch(() => false) : false)
      ) && todayCandidates.every(candidate => isFirstHourMaterial(candidate, Date.parse(restSettings.now)));
      const taper = deriveExamTaper(gatheredRules, day);
      if (offline && taper) {
        for (const rule of offline.examRules) if (rule.date === taper.date) reviewSourceIds.add(rule.id);
      }
      const campaignPhase = alignment?.campaignArc.phase ?? hostView.campaignState.phase;
      const reentry = hostView.reentryPlan.triggered;
      const reviewWindow = taper?.stage === 'exam_day' ? null : taper;
      let examPocketTopics: readonly string[] | undefined;
      let examCrystals: TodayC5Signals['mistakeCrystals'] | undefined;
      const canReview = !paused && !c5Signals.carePaused && !(offline && taper?.stage === 'exam_day');
      if (canReview && (offline || reviewWindow || campaignPhase === 'shield' || reentry)) {
        // 暂缓按受影响的概念过滤，保留同卷其他题位的独立证据。
        const snapshot = await readMasterySnapshot(tx, storagePurpose, check, restSettings.now, purpose, python, {
          causes, held, suppressedConcepts: flowSnap.suppressedConceptIds,
        });
        const subjects = new Map(graphSources.map(s => [s.id, s.subject]));
        const disciplineIdsByConcept = new Map(graphSources.map(s => [s.id, s.disciplineIds]));
        const available = snapshot.graph.nodes.filter(node => node.entityKind === 'concept' && subjects.has(node.id));
        const concepts = available.map(({ id, title, discipline }) => {
          const reading = snapshot.mastery.get(id);
          const subject = subjects.get(id) ?? discipline;
          const disciplineIds = disciplineIdsByConcept.get(id);
          return {
            conceptId: id, title, ...(subject ? { subject } : {}),
            ...(disciplineIds?.length ? { disciplineIds } : {}), ...reviewEvidence(reading),
          };
        });
        const visibleAttempts = snapshot.attempts.filter(a => !held.has(a.submission.id) && !held.has(a.conceptId));
        const review = reviewWindow && projectExamReview(
          reviewWindow, todayCandidates, refusalScope, concepts, visibleAttempts,
        );
        examPocketTopics = review?.pocketTopics;
        if (review) {
          pocketConceptIds = review.pocketConceptIds;
          const titles = new Map(review.concepts.map(c => [c.conceptId, c.title]));
          const exam = await examMisconceptions(causes, review.concepts.map(c => c.conceptId), check, titles);
          examCrystals = exam.crystals;
          for (const id of exam.sourceIds) reviewSourceIds.add(id);
        }
        reviewConcepts = review?.concepts ?? concepts;
        if (reentry && !taper) {
          hostView = resolveView(concepts.map(({ conceptId: id, title, condition }) => ({
            id, title, ...(condition && { condition }),
            retrievability: condition ? snapshot.mastery.get(id)?.retrievability ?? null : null,
          })));
        }
        if (offline) {
          for (const paperId of review?.pendingPaperIds ?? []) {
            for (const id of planning.correctionSources.get(paperId) ?? []) reviewSourceIds.add(id);
          }
          for (const edge of snapshot.masteryEdges) if (edge.ref) reviewSourceIds.add(edge.ref.id);
          // 掌握依据可能不在 C5 窗口内。沿用实际推导输入，不单独计算掌握度。
          const selected = new Set(reviewConcepts.map(c => c.conceptId));
          for (const ref of snapshot.cognition?.basis ?? []) reviewSourceIds.add(ref.id);
          for (const [id, reading] of snapshot.mastery) {
            if (selected.has(id)) for (const ref of reading.basisRefs) reviewSourceIds.add(ref.id);
          }
          for (const row of visibleAttempts) {
            if (!selected.has(row.conceptId)) continue;
            reviewSourceIds.add(row.submission.id);
            reviewSourceIds.add(row.questionId);
            for (const ref of row.basisRefs) reviewSourceIds.add(ref.id);
          }
        }
        if (taper?.stage === 'quiet') stableExamTopics = stableExamAssetTopics(taper, reviewConcepts, refusalScope);
      }
      const mistakeCrystals = examCrystals ?? await dailyMistakeCrystals(causes, check, c5Signals, graphSources, paused);
      c5Signals = { ...c5Signals, mistakeCrystals: mistakeCrystals.filter(c => !c.conceptId || !refused.has(c.conceptId)) };
      const source = useBuiltinPacks ? [...todayCandidates, ...mergePackCandidatesWithCompletion(completed, day)] : todayCandidates;
      const { candidates, roamMode } = projectTodayCandidates(source, hostView, gatheredRules, day, rawMode, c5Signals, alignment);
      const retrieval = offline || paused ? undefined : await retrieveStudioContext(
        tx, {
          scene: 'today_plan',
          // The planner may see storage-only titles. Embed activity categories and keep fact IDs local.
          query: [...new Set(candidates.map(candidate => recallTopic[candidate.kind]))].join(' '),
          anchors: candidates.map(candidate => candidate.open?.id ?? candidate.id),
        },
        'learner',
        async (inner, request, ports) => {
          const result = await recallStudy(inner, { ...request, recipient: 'learner' }, ports);
          const { receipt, degraded, omissions } = result.packet;
          recallMeta = { receipt, degraded, omissions };
          return result;
        },
        undefined, new Date(restSettings.now), flow.directHolds, undefined, causes,
      );
      const contentOrder = retrieval && retrievalContentOrder(candidates, retrieval);
      const firstWeekArc = planning.firstWeekArc(graphSources, candidates);
      const { lastOpenedAt, ...calendarSettings } = restSettings;
      return {
        ...calendarSettings, ...(lastOpenedAt && reentry && { lastOpenedAt }),
        observedThrough: snapshotTick, ...validate(todayDuration, durationParam),
        ...(goal ? { goal } : {}), rules: gatheredRules, candidates, firstWeekArc,
        practice: conceptPractice(candidates, Date.parse(restSettings.now)),
        ...(examPocketTopics ? { examPocketTopics } : {}),
        ...(rollingLoad ? { rollingLoad } : {}),
        // The catalog already passed duration, lock, refusal and campaign filters. Do not refill it.
        ...(contentOrder?.length ? { contentOrder } : {}), includeBuiltinPacks: false, lastCompletedByTrack,
        explicitProbeOptIn: params.get('probe') === '1' || params.get('explicitProbeOptIn') === '1',
        reducedPressure: params.get('reducedPressure') === '1',
        c5Signals, roamMode, constraints: { budget_min: null, locks: [], deadlines: [] },
      };
    }
    const gathered = await gatherSnapshot(
      { ...db, snapshot: (_, fn) => fn(tx) },
      { learner: studioLearner, purpose: storagePurpose },
      ctx => planTodayDeriver.gather(ctx, planInput),
    );
    if (gathered.plan.kind !== 'input') throw new Error('今天的输入未就绪。');
    const input = gathered.plan.data as Parameters<typeof planTodayDeriver.derive>[0];
    const planningResults = planning.results();
    return {
      input, stableExamTopics, goal: goal as Goal | null, paused, rawMode, hostView, c5Signals, rules, alignment,
      reviewConcepts, reviewSourceIds, pocketConceptIds, held,
      tomorrowTarget, examDates, ...planningResults,
      tomorrowPractice: conceptPractice(planningResults.tomorrowCandidates, Date.parse(restSettings.now)),
      assembled, recallMeta,
    };
  }

  async function rehearsal(tx: ReadTransaction, id: unknown, rev: number, params: URLSearchParams) {
    const ref = validate(() => vocabRehearsalRef(id, rev), null);
    const settings = calendar(params);
    const source = await vocabRehearsalForDay(vocabularyReader(tx, host.read(tx, purpose)), ref, settings.dayOf(settings.now));
    if (!source) throw new RequestError(404, '这条原句当前无法回看。');
    return source;
  }

  const organizerApi = {
    examTaper: (params: URLSearchParams) =>
      host.snapshot(async tx => {
        const { now: at, dayOf } = calendar(params);
        const day = dayOf(at);
        const { all } = await readPlanRules(tx);
        return { policy: deriveExamTaper(all, day), anxious: hasAnxiousSession(all, day, at) };
      }),

    snapshot: (includeHistory = true) =>
      host.snapshot(async tx => {
        const read = host.read(tx, storagePurpose);
        const taskOverview = await readTasks(tx, access, null);
        const notes = [];
        for await (const current of readFactCollection(tx, read, [organizerNoteType], { newestFirst: true })) {
          const note = organizerNoteView(current, includeHistory ? await readValueRevisions(tx, read, current.ref.id) : []);
          notes.push(note);
        }
        return { tasks: 'items' in taskOverview ? taskOverview.items : [], notes };
      }),

    today: (params: URLSearchParams) =>
      host.readGuarded(async (tx, check) => {
        const restSettings = calendar(params);
        const {
          input, stableExamTopics, reviewConcepts, goal, paused, rawMode, hostView, c5Signals, rules, alignment,
          tomorrowTarget, tomorrowCandidates, tomorrowPractice, faultMicrocardDrips,
          previousCompletions, returnReceipts, examLosses, examDates, assembled, recallMeta, pocketConceptIds, held,
        } = await gatherToday(tx, params, restSettings, check);
        const outcome = await planTodayDeriver.derive(input);
        if (outcome.kind !== 'value') throw new Error(outcome.reason);
        const { campaignState, reentryPlan, asymmetricRecipe } = hostView;
        const { examTaper: taper, ...today } = outcome.value;
        const { day, protectedItems, items } = today;
        const { lossScopes, ...postExamAutopsy } = projectPostExamAutopsy({
          now: restSettings.now, timeZone: restSettings.timeZone,
          examDates, policy: alignment?.triagePolicy ?? null,
          receipts: returnReceipts, losses: examLosses,
        });
        const scheduled = [...protectedItems, ...items.map(i => i.candidate)];
        const recovering = today.campaign === 'recovery' || postExamAutopsy.state === 'window' || alignment?.campaignArc.phase === 'reset';
        const quietExtras = paused || today.resting || recovering || !!taper || !!c5Signals.carePaused;
        const shortlist = new Set(today.shortlist);
        const showPocket = taper && taper.stage !== 'exam_day' && !paused && !c5Signals.carePaused;
        const words = showPocket ? await personalTakeaways(tx, new Set(reviewConcepts?.map(c => c.conceptId)), held) : [];
        const ownWordsByConcept = Object.fromEntries([...words].map(([id, entry]) => [id, entry.text]));
        const pocketNotes = showPocket
          ? examPocketNotes({
              day, mistakeCrystals: c5Signals.mistakeCrystals, ownWordsByConcept,
              examTaperTopics: { ...taper, pocketConceptIds },
              reviewTopics: projectOfflineTopics(reviewConcepts ?? [], c5Signals.refusalScope ?? c5Signals.refusedTopics,
                ownWordsByConcept, taper.pocketTopics),
            })
          : [];
        const examTaper = taper && {
          pocketNotes,
          ...taper,
          ...(reentryPlan.triggered && reentryPlan.inactiveDays >= 14 ? { longBreakReentry: true } : {}),
          stableTopics: mergeStableTopics(stableExamTopics, [], taper.pocketTopics, reviewConcepts),
          reviews: taper.stage === 'exam_day' ? [] : scheduled.flatMap(c => {
            if (!c.open || c.state === 'completed') return [];
            const target = c.pendingCorrection?.itemAttempts?.[0];
            return [{ title: c.title, open: c.open, ...(target && { target }) }];
          }),
        };
        const campaignPhase = alignment?.campaignArc.phase ?? campaignState.phase;
        const recoveryRhythm = today.resting ? undefined : await readTodayRecoveryRhythm(tx, check, scheduled, {
          asOf: restSettings.now, timeZone: restSettings.timeZone, carePaused: paused || Boolean(c5Signals.carePaused),
          calmShield: campaignPhase === 'shield' || Boolean(alignment?.campaignArc.policy.calmShield),
        });
        const shadowWarmup = quietExtras
          ? undefined : await readShadowWarmup(tx, restSettings.now, check);
        const reentry = !recovering && reentryPlan.triggered;
        const warmStartAnchor = reentry && !taper ? await readWarmStartAnchor(tx, check, reentryPlan) : null;
        const { likelyStillSolid, likelyFaded, uncertainNeedsProbe } = reentryPlan.buckets;
        const titles = (items: typeof likelyStillSolid) => [...new Set(items.map(item => item.title))];
        return {
          ...today,
          ...(today.overview && reentry && !quietExtras && reviewConcepts?.length ? {
            overview: {
              retained: titles(likelyStillSolid), faded: titles(likelyFaded), unknown: titles(uncertainNeedsProbe),
            },
          } : {}),
          ...(recoveryRhythm ? { recoveryRhythm } : {}),
          ...(examTaper ? { examTaper } : {}),
          anxious: hasAnxiousSession(input.rules ?? [], day, restSettings.now),
          alternatives: input.candidates.filter(c => shortlist.has(c.id)),
          rules, goal, observedThrough: input.observedThrough, openedAt: restSettings.now,
          ...(input.rollingLoad ? { rollingLoad: input.rollingLoad } : {}),
          campaignState, asymmetricRecipe,
          quietExtras,
          reentryPlan: taper ? null : { ...reentryPlan, triggered: reentry, warmStartAnchor },
          steadyStateNote: reviewConcepts ? buildSteadyStateNote({
            campaignPhase, reentry, concepts: reviewConcepts,
            ...(input.examPocketTopics && { pocketTopics: input.examPocketTopics }),
            ...(examTaper?.stage === 'quiet' && { quietTopics: examTaper.stableTopics }),
          }) : null,
          ...(shadowWarmup ? { shadowWarmup } : {}),
          asymmetricAllocation: projectTodayTrackAllocation(asymmetricRecipe, scheduled, today.budgetMinutes),
          firstLessonReview: quietExtras || input.reducedPressure || input.roamMode
            ? null : await readFirstLessonReview(tx, check, day, restSettings.timeZone),
          tomorrowWarmup: resolveTomorrowWarmupPreview(restSettings.now, restSettings.timeZone, paused || Boolean(taper), {
            ...input, rollingLoad: null, candidates: tomorrowCandidates, practice: tomorrowPractice,
          }, tomorrowTarget, today.resting || reentry || recovering ? undefined : scheduled.find(c => c.state !== 'completed')),
          faultMicrocardDrips: taper ? [] : faultMicrocardDrips,
          continuity: buildTodayContinuity(hostView.inactiveDays, previousCompletions, items[0]?.candidate.title),
          reentry: null,
          postExamAutopsy: paused ? null : postExamAutopsy,
          ...projectTodayCopilotExtras({
            ...(!paused && alignment && lossScopes && { triagePolicy: alignment.triagePolicy, examLossScopes: lossScopes }),
            now: restSettings.now, timeZone: restSettings.timeZone, day, rules,
            queryMode: rawMode, c5Signals, protectedItems, items, carePaused: paused, quietExtras,
            ...(alignment ? { calmShieldActive: alignment.campaignArc.policy.calmShield } : {}),
            schoolPulse: alignment?.schoolPulse ?? null,
          }),
          ...(alignment
            ? {
                campaignArc: alignment.campaignArc,
                schoolPulse: quietExtras && alignment.schoolPulse
                  ? { ...alignment.schoolPulse, paperPageRoutes: [], lookaheadPaving: [] } : alignment.schoolPulse,
                stopLossOrder: alignment.capacityLedger.stopLossOrder, alignmentBrief: alignment.alignmentBrief,
              }
            : {}),
          contextMeta: {
            digest: assembled.digest, omissions: assembled.omissions, totalEstimatedTokens: assembled.totalEstimatedTokens,
            activeRefusalCount: assembled.blocks.find(b => b.id === 'B0')?.items.length ?? 0,
            activePreferenceCount: assembled.blocks.find(b => b.id === 'B2')?.items.length ?? 0,
            ...(recallMeta ? { recall: recallMeta } : {}),
          },
          ...(paused || c5Signals.carePaused ? { paused: true as const } : {}),
        };
      }),

    open: async (params: URLSearchParams) => {
      const [kind, id] = [params.get('kind'), params.get('id') ?? ''];
      if (kind === 'strategy') {
        const settings = await loadSettings('companion');
        const revision = await workspaceRouteRevision(settings);
        if (!revision) return { available: false };
        const recipient = externalSourceRecipient(modelRecipientId(settings, revision));
        return host.snapshot(async tx => ({ available: !!await reopenBlindStrategy(tx, id, recipient, now()) }));
      }
      if (kind === 'vocab')
        return id === 'session'
          ? { kind: 'vocab', id: 'session', rev: 1, href: '/memorize/session?plan=today&from=/today' }
          : host.snapshot(tx => rehearsal(tx, id, Number(params.get('rev')), params), { lockLearner: true });
      const rev = validate(raw => integer(Number(raw), 1, 2147483647) as Revision, params.get('rev'));
      if (kind === 'pack') return { kind, ...validate(() => openPack(id, rev), null) };
      const resolve = (type?: string) =>
        readable(() => bus.resolve([{ id: validate(factId, id), mode: 'following', rev, ...(type ? { type } : {}) }], 'organizer'));
      if (kind === 'material') {
        if ((await resolve(materialType))?.items[0]?.ref.rev === rev)
          return { kind, id, rev, href: `/materials/saved/${encodeURIComponent(id)}` };
        throw requestError(404, '暂时无法打开这份材料的原版本。');
      }
      if (kind !== 'activity') throw requestError(400, '活动类型无效。');
      if ((await resolve(workbookPaperType))?.items[0]) return { kind, id, rev, href: `/papers/${id}` };
      if ((await resolve())?.items[0]) return { kind, id, rev, href: `/materials/records/${encodeURIComponent(id)}` };
      throw requestError(404, '暂时无法打开这次活动的原始记录。');
    },
    rule: async (input: Record<string, unknown>, wm?: string) => {
      const requestId = clientRequest(input.requestId);
      const parsed = validate(saveRule.schema.parse, { ...input, id: input.id ?? stableId('plan-rule', requestId) });
      return write(saveRule.type, requestId, parsed, wm);
    },
    goal: async (input: Record<string, unknown>, wm?: string) =>
      write(setGoalStatus.type, clientRequest(input.requestId), validate(setGoalStatus.schema.parse, input), wm),
    task: async (input: unknown) => {
      const requestId = endpointRequestId(input);
      const value = input as Record<string, unknown>;
      const update = typeof value.id === 'string' && value.id.length > 0;
      const command = loadedCommandSchema(plan, update ? 'activity.organizerSetTaskDone' : 'activity.organizerCreateTask');
      const target = update ? { ...value, expectedRev: value.expectedRev ?? value.rev }
        : { id: factId(stableId('organizer-task', requestId)), data: input };
      return write(command.type, requestId, validate(command.schema.parse, target));
    },
    submit: async (input: Record<string, unknown>, wm?: string) => {
      if (input.kind !== 'vocab') {
        const { record, explanation, ...pack } = validate(parseOfflinePackSubmit, input);
        const requestId = clientRequest(input.requestId);
        return {
          ...(await write(
            submitOfflinePack, requestId,
            { id: factId(stableId('offline-pack-submission', requestId)), data: { consent: input.consent, pack, record } }, wm,
          )),
          result: pack.result, explanation,
        };
      }
      const { id, rev, timeZone } = input;
      if (typeof timeZone !== 'string' || typeof rev !== 'number') throw new RequestError(400, '回看请求无效。');
      return host.lockedTx(async tx => {
        const { cueId, cueRev, materialId, day, completed } = await rehearsal(tx, id, rev, new URLSearchParams({ timeZone }));
        if (day !== input.day) throw new RequestError(409, '日期已变化，请重新打开这条回看。');
        if (!completed) {
          await host.boundHandler([await studioModule('learner')], hooks, tx)({
            purpose, type: completeVocabRehearsal, id: commandId(stableId(completeVocabRehearsal, cueId, String(cueRev), day)),
            input: { cueId, cueRev, materialId, day }, ...(wm === undefined ? {} : { deletionWatermark: wm }),
          });
        }
        return { completed: true };
      });
    },
    note: async (input: unknown, wm?: string) => {
      const requestId = endpointRequestId(input);
      const rec = isRecord(input) ? input : null;
      if (rec && (rec.commute !== undefined || /^commute_[A-F0-9]{26}$/.test(requestId))) {
        if (wm === undefined || rec.deletionWatermark !== wm) throw new RequestError(400, '请核对删除进度。');
        const reopen = openBookmark(rec.commute, requestId);
        return host.preparedWrite(
          wm,
          async (tx, check) => {
            const draft = await reopen(tx, check);
            const id = factId(stableId('organizer-note', requestId));
            const command = prepareOrganizerNote(activity, draft, id);
            const key = commandId(stableId('organizer-command', command.type, requestId));
            return { id, command, key };
          },
          async (tx, prepared) => {
            const { id, command, key } = prepared;
            // 同一期的问候语会随时段变化。核权后按首次命令重试，保留用户后续编辑。
            const prior = await readRecordedCommand(tx, key);
            if (prior) {
              if (prior.state !== 'done' || !await host.readOrNull(tx, storagePurpose, id, { mode: 'following' }))
                throw new RequestError(410, '这条笔记已撤回。');
            }
            const original = isRecord(prior?.input) ? prior.input.input : command.input;
            const { wrote: [ref] } = await host.boundHandler([activity], hooks, tx)(
              endpointCommand(storagePurpose, command.type, key, original as Json, wm),
            );
            if (!ref || ref.id !== id) throw new RequestError(500, '无法确认书签保存结果。');
            return { id, rev: ref.rev, requestId };
          },
          {
            conflict: {
              code: 'commute_bookmark_stale',
              message: '这段串讲或授权已变化，请重新打开。',
            },
          },
        ).catch(error => {
          if (isFactReadDenied(error) || isFactNotFound(error)) throw new RequestError(410, '这段串讲已失效，请重新打开。');
          throw translateOrganizerError(error);
        });
      }
      const body = rec && rec.markdown === undefined && typeof rec.body === 'string' ? { ...rec, markdown: rec.body } : input;
      const command = validate(data => prepareOrganizerNote(activity, data, factId(stableId('organizer-note', requestId))), body);
      return write(command.type, requestId, command.input, wm);
    },
    ...deliverables,
  };
  return organizerApi;
}
