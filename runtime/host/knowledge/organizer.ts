import { propose_revision } from '../core/propose-revision.ts';
import { readMisconceptions } from './misconceptions.ts';
import { readWarmStartAnchor } from './textbook-reflections.ts';
import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import type { RecallPacket } from '@mangekyo/contracts/recall';
import { createPythonDeriverHost, type PythonDeriverHost } from '@mangekyo/python-deriver';
import { learningToolError } from '@mangekyo/teaching/tool-error';
import { openLearningLimit, type WorkspaceWriteReceipt } from '@mangekyo/teaching/workspace-tools';
import {
  gatherSnapshot, readCommandProposals, readFactCollection, readRecordedCommand, readValueRevisions,
  commandId, createBusScope, createCommandReadContext, factId, FactReadDeniedError, isFactNotFound, isFactReadDenied,
  isFactUnavailable, listFactsStatus, mapKernelError, readable, readFactCommandBirth, stableId,
  type ExternalSourceCheck,
  type CommandHooks, type Db, type FactId, type FactSnapshot, type Json, type LoadedModule, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { openMountedWorkbookItems, readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import { allAssessments } from '@mangekyo/module-activity/views/learning-attempt-read';
import { readGoal, readTasks } from '@mangekyo/module-activity/views/learning-overview';
import { materialType, storagePurpose, textMaterial } from '@mangekyo/module-activity/views/library-values';
import { organizerNoteType, organizerNoteView } from '@mangekyo/module-activity/views/organizer-note';
import { isSourceFactId, parseLearningReference, type SourceRefV1 } from '@mangekyo/module-activity/views/source-values';
import { allowsPurpose, tryOr } from '@mangekyo/module-activity/views/validation';
import {
  capturedPaperPlanning, collectPendingCorrectionSources, factSubmittedAt, todayCompletion, todayPaper,
  visibleIntakeRepractice,
} from '@mangekyo/module-activity/views/today-values';
import { studyRecordType, studyTurnType, submitOfflinePack } from '@mangekyo/module-activity/views/turn-values';
import { workbookAttemptView } from '@mangekyo/module-activity/views/workbook-assessment-values';
import {
  workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, workbookRubricAssessmentType, WorkbookSourceMismatch,
} from '@mangekyo/module-activity/views/workbook-values';
import { workbookStudyReaders } from '@mangekyo/module-activity/views/workbook-study-source';
import { readFrozenWorkbookRecord } from '@mangekyo/module-activity/views/workbook-bank';
import { workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { captureSourceType, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import {
  createKnowledgeEdgeCommand, createVerifiedKnowledgeEdgeCommand, KnowledgeEdgeBasisError, knowledgeEdgeEvidenceType,
  KnowledgeEdgeEvidenceError, knowledgeEdgeType, knowledgeEndpointKind, knowledgeUseKey, parseEdgeClaim, parseEdgeWrite,
  withdrawKnowledgeEdgeCommand, type KnowledgeEdge,
} from '@mangekyo/module-content/views/knowledge-edge';
import { projectFirstCut, sourceGapCutInputForMaterial } from '@mangekyo/module-content/views/source-gap-cut';
import {
  buildSavedEdgeRef, projectConfirmedRelationState, resolveOpenedRelationInputs
} from '@mangekyo/module-content/views/workspace-slice';
import cognitiveRebuttalFact from '@mangekyo/module-learner/facts/cognitive-rebuttal';
import vocabEncounter from '@mangekyo/module-learner/facts/vocab-encounter';
import { cognitiveRebuttalType } from '@mangekyo/module-learner/views/cognitive-rebuttal-values';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { ERROR_STAGE_META, normalizeWeaknessStatus } from '@mangekyo/module-learner/views/mastery';
import { competingIntuition, type OpenedMisconception } from '@mangekyo/module-learner/views/misconception';
import {
  countStabilizedDripEncounters, projectVocabSchedule, readVocabPracticeWords, readVocabScheduleEvidence,
} from '@mangekyo/module-learner/views/memorize-read';
import { collectGraphConceptSources, collectSingleConceptFaultWitnesses } from '@mangekyo/module-learner/views/record-flow';
import type { CognitionOutput } from '@mangekyo/module-learner/views/retention';
import { readWorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  completeVocabRehearsal, nextVocabRehearsal, vocabRehearsalForDay, vocabRehearsalRef,
} from '@mangekyo/module-learner/views/vocab-rehearsal';
import { projectFaultMicrocardDrips, type FaultMicrocardDripProposal } from '@mangekyo/module-plan/views/asymmetric-recipe';
import {
  projectPostExamAutopsy, type PostExamAutopsyInput, type PostExamReturnReceipt
} from '@mangekyo/module-plan/views/campaign-and-micro';
import type { GatherContext, Tick } from '@mangekyo/kernel';
import { conceptVisualEnhancementFor } from '@mangekyo/module-plan/views/concept-visual';
import todaySlot from '@mangekyo/module-plan/slots/today';
import { deriveExamTaper, projectExamReview, stableExamAssetTopics } from '@mangekyo/module-plan/views/exam-taper';
import { collectCompressionInputs, compressionGapDays, selectCompressionMotif } from '@mangekyo/module-plan/views/fire-compression';
import { annotateCompressionMotif, projectGraphAndBankCandidates } from '@mangekyo/module-plan/views/graph-candidates';
import { projectFirstWeekArc, type FirstWeekTrace } from '@mangekyo/module-plan/views/first-week-arc';
import {
  buildCommuteAudioBriefing, buildPocketCheatSheetData, distinctMistakeCrystals,
  parsePocketCardMarks, reconcilePocketCardMarks, renderPocketCheatSheetHtml,
} from '@mangekyo/module-plan/views/offline-deliverables';
import { checkPack, openPack } from '@mangekyo/module-plan/views/offline-pack';
import {
  hasAnxiousSession, mergePackCandidatesWithCompletion, mergeStableTopics, projectOfflineExamTopics, projectOfflineTopics,
} from '@mangekyo/module-plan/views/organizer-slice';
import ruleFact from '@mangekyo/module-plan/facts/rule';
import { planRuleType, revokedDripIdsFromRules, TomorrowWarmupConflict, type PlanRule } from '@mangekyo/module-plan/views/rules';
import { emptyRollingLoadDay, isLateNightInstant, projectRollingLoadSignal } from '@mangekyo/module-plan/views/rolling-load';
import { extractTodaySignalsFromC5, matchesC5Refusal, type TodayC5Signals } from '@mangekyo/module-plan/views/today-c5-signals';
import {
  buildTodayContinuity, collectTrackCompletionFromFact, projectTodayCopilotExtras, projectTodayTrackAllocation,
  resolveTodayHostView, resolveTomorrowWarmupPreview, tomorrowWarmupDay, type TodayHostView,
} from '@mangekyo/module-plan/views/today-extras';
import {
  isFirstHourMaterial, planTodayDeriver as todayName, projectFreshMaterialCandidates, projectPendingCorrectionCandidates,
  projectTodayCandidates, todayDuration, type PlanCandidate, type TodayInput, type TodayPlan,
} from '@mangekyo/module-plan/views/today';
import { integer } from '@mangekyo/module-plan/views/validation';
import { projectVocabDeckPractice } from '@mangekyo/module-plan/views/vocab-deck-practice';
import { projectVocabRehearsal } from '@mangekyo/module-plan/views/vocab-rehearsal';
import { buildSteadyStateNote, type SteadyStateConcept } from '@mangekyo/module-plan/views/transfer-bridge';
import { readFirstLessonReview } from './classroom-authority.ts';
import { retrievalContentOrder, retrieveStudioContext } from './studio-retrieval.ts';
import { prepareOrganizerNote, todaySettings } from '../core/activity-requests.ts';
import { readSavedWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import {
  clientRequest, endpointCommand, endpointRequestId, isRequestError, openStudioEndpointHost, RequestError, requestError,
} from '../core/endpoint-kit.ts';
import {
  loadedCommandSchema, loadedDeriver, parseRequest, purpose, purposeReader, studioHost, studioLearner, studioModule,
} from '../core/identity.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { loadRecordFlowSnapshot } from '../core/record-flow.ts';
import { examDisciplines } from './exam-disciplines.ts';
import { projectInterleavedDiscriminationCandidate, readMasterySnapshot } from './graph-mastery-read.ts';
import { readTodayRecoveryRhythm } from './recovery-rhythm.ts';
import { readShadowWarmup } from './shadow-observations.ts';
import { interactiveCheck, interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { createLearnerContextAssembler } from './learner-context.ts';
import { readKnowledgeSources, vocabularyPaperStems, type SourceAccess, type WorkspaceSourceRecipient } from './source-read.ts';
import { openStrategicAlignment } from './strategic-alignment.ts';
const validate = <I, V>(parse: (input: I) => V, input: I): V => parseRequest(() => parse(input), '内容格式无效。');
const candidateFactTypes = [
  materialType, intakeFactType, studyTurnType, workbookPaperType,
  workbookAttemptType, workbookRubricAssessmentType, workbookCorrectionType, studyRecordType, cognitiveRebuttalType,
  interactiveCheckType,
];
const steadyStateCondition = (status: string): SteadyStateConcept['condition'] =>
  status === 'steady' || status === 'solid' ? 'steady' : normalizeWeaknessStatus(status) ? 'shaky' : undefined;
const todayFactTypes = [planRuleType, ...candidateFactTypes, captureSourceType];
const isTeaching = (fact: FactSnapshot) => allowsPurpose(fact.purpose, purpose);
function collectExamReturn(receipts: PostExamReturnReceipt[], fact: FactSnapshot | undefined, intakeAuthorized = true) {
  if (!fact) return;
  const materialId = fact.ref.id;
  const captured = fact.type === captureSourceType;
  const src = captured ? tryOr(() => sourceEnvelope(fact.value)) : undefined;
  if (captured && (src?.kind !== 'paper-return' || src.originals.length !== 1 || src.originals[0]?.blobRef !== materialId)) return;
  const returnedAt = src ? src.recordedAt ?? src.occurredAt : textMaterial(fact.value).savedAt;
  if (!returnedAt) return;
  const id = encodeURIComponent(materialId);
  receipts.push({
    materialId, returnedAt, teachingAuthorized: intakeAuthorized && isTeaching(fact),
    originalHref: captured ? `/api/materials/${id}/original` : `/materials/saved/${id}`,
  });
}

function recordRollingAttempt(
  row: ReturnType<typeof emptyRollingLoadDay>, fact: FactSnapshot, submittedAt: string, timeZone: string,
) {
  row.active = true;
  row.lateNight ||= isLateNightInstant(submittedAt, timeZone);
  if (fact.type === vocabEncounter.type) return;
  if (fact.type !== workbookAttemptType) {
    const text = (fact.value as { text?: unknown }).text;
    row.emptySession ||= typeof text !== 'string' || !text.trim();
    return;
  }
  const attempt = tryOr(() => workbookAttempt(fact.value));
  if (!attempt) return;
  row.totalItems += attempt.feedback.length;
  row.skippedItems += attempt.pacing
    ? attempt.pacing.items.filter(item => item.skipped && !item.returned).length
    : attempt.feedback.filter(item => item.result === 'unanswered').length;
  row.activeMinutes += (attempt.effectiveDurationMs ?? 0) / 60_000;
}
const recallTopic: Readonly<Record<PlanCandidate['kind'], string>> = {
  review: '复习巩固', probe: '诊断练习', counterexample: '反例辨析',
  exam: '试卷复盘', recovery: '薄弱点补救', lesson: '新课预习',
};

let sharedOrganizerPythonHost: PythonDeriverHost | undefined;
const organizerPythonHost = () => sharedOrganizerPythonHost ??= createPythonDeriverHost();

export async function readVocabSchedules(tx: ReadTransaction, asOf: string, engine = organizerPythonHost) {
  const evidence = await readVocabScheduleEvidence(tx, asOf);
  let output: CognitionOutput | null = null;
  if (evidence) {
    try {
      const result = await engine().derive('learner/cognition@6.1', evidence.slice, { priorBundle: 'shipped' });
      if (result.kind === 'ok' && result.outcome.kind === 'value') output = result.outcome.value as CognitionOutput;
    } catch {
      // 引擎不可用时仍按同一快照里的最后一次作答排程。
    }
  }
  return projectVocabSchedule(evidence, output);
}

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

function parseOfflinePackSubmit(input: Record<string, unknown>) {
  if (input.actor !== undefined || input.consent !== 'teaching') throw new Error('请确认保存本次学习记录。');
  const idOfPack = typeof input.id === 'string' ? input.id : '';
  return checkPack(idOfPack, integer(input.rev, 1, 2147483647), integer(input.choice, 0, 2147483647));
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
export function projectOrganizerCandidatesForDay(
  papers: readonly FactSnapshot[], completed: ReadonlySet<string | null>, day: string, now: string,
  freshSources: Parameters<typeof projectFreshMaterialCandidates>[0],
  pendingCorrections: readonly PlanCandidate[], graphAndBank: readonly PlanCandidate[], visibleIntakePapers?: ReadonlySet<string>,
): PlanCandidate[] {
  return [
    ...papers.flatMap(fact => todayPaper(fact, completed, day, visibleIntakePapers) ?? []),
    ...pendingCorrections,
    ...projectFreshMaterialCandidates(freshSources, now),
    ...graphAndBank,
  ];
}

function reviewCrystal(factId: string, value: OpenedMisconception['value'], title?: string) {
  const conceptTitle = title?.trim();
  // Assessment reasons already take precedence in value.rule. Only supplement a generic stage hint.
  const generic = value.errorStage && value.rule === ERROR_STAGE_META[value.errorStage].hint;
  const trap = generic && competingIntuition(value)?.trap.trim();
  const specific = trap && trap !== value.rule && trap !== value.patternKey && !/^常见.+误区$/u.test(trap);
  const rule = specific ? `留意「${trap}」这个易错点，${value.rule}` : value.rule;
  return { factId, rule, ...(conceptTitle && { conceptTitle }) };
}

const checkedMisconceptions = (tx: ReadTransaction, check: ExternalSourceCheck, conceptIds?: readonly string[]) =>
  readMisconceptions(tx, () => true, conceptIds, {
    check: async fact => { await check(fact); return true; },
  });

export async function examMisconceptions(
  tx: ReadTransaction, conceptIds: readonly string[], check: ExternalSourceCheck, titles?: ReadonlyMap<string, string>,
) {
  if (!conceptIds.length) return [];
  const { items } = await checkedMisconceptions(tx, check, conceptIds);
  return distinctMistakeCrystals(items.map(({ value }) => reviewCrystal(value.id, value, titles?.get(value.conceptId))));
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

  const calendar = (params: URLSearchParams) => validate(
    p => todaySettings(p, now()),
    params.get('mode') === 'roam' ? new URLSearchParams([...params].filter(([k]) => k !== 'mode').concat([['mode', 'any']])) : params,
  );
  async function planningFlow(tx: ReadTransaction) {
    const directHolds = await listMemoryHolds(tx);
    const flowSnap = await loadRecordFlowSnapshot(tx, directHolds);
    const held = flowSnap.suppressedConceptIds ? new Set([...directHolds, ...flowSnap.suppressedConceptIds]) : directHolds;
    return { directHolds, held, flowSnap };
  }
  const teachingConcept = (snap: Awaited<ReturnType<typeof loadRecordFlowSnapshot>>, id: string) =>
    allowsPurpose(snap.factsById.get(id)?.purpose ?? [], purpose);

  async function dailyMistakeCrystals(
    tx: ReadTransaction, check: ExternalSourceCheck, signals: TodayC5Signals,
    flow: Awaited<ReturnType<typeof planningFlow>>, graph: ReturnType<typeof collectGraphConceptSources>, paused?: boolean,
  ) {
    if (!signals.mistakeCrystals.length || signals.carePaused || (paused ?? await carePause?.paused(tx))) return [];
    const { items } = await checkedMisconceptions(tx, check);
    // C5 以主事实 ID 定位错因，按它的窗口和顺序回填。
    const byFact = new Map<string, OpenedMisconception['value']>(items.map(({ fact, value }) => [fact.ref.id, value]));
    const concepts = new Map(graph.map(source => [source.id, source]));
    return signals.mistakeCrystals.flatMap(({ factId }) => {
      const value = byFact.get(factId);
      if (!value || flow.held.has(value.conceptId)) return [];
      const concept = concepts.get(value.conceptId);
      if (concept && matchesC5Refusal({ title: concept.title, topic: concept.subject ?? '' }, signals.refusedTopics)) return [];
      const title = teachingConcept(flow.flowSnap, value.conceptId) ? concept?.title : undefined;
      return [reviewCrystal(factId, value, title)];
    });
  }
  const assembleTodayC5 = (tx: ReadTransaction, at: string, timeZone: string, suppressedConceptIds?: ReadonlySet<string>) =>
    createLearnerContextAssembler(tx, { ...(suppressedConceptIds && { suppressedConceptIds }) }).assemble({
      surface: 'today', privacyProfile: 'standard', purposeMask: ['teaching'], recipientCheck: async () => true, now: at, timeZone,
    });
  const readPlanRules = async (tx: ReadTransaction) => {
    const all: PlanRule[] = [];
    const candidateRules: PlanRule[] = [];
    for await (const fact of readFactCollection(tx, host.read(tx, storagePurpose), [planRuleType])) {
      const rule = ruleFact.schema.parse(fact.value);
      all.push(rule);
      if (!isCuriosityIsolated(fact)) candidateRules.push(rule);
    }
    return { all, candidateRules };
  };
  async function gatherToday(
    tx: ReadTransaction, params: URLSearchParams, settings: ReturnType<typeof calendar>,
    check: ExternalSourceCheck,
    offline?: {
      flow: Awaited<ReturnType<typeof planningFlow>>;
      candidateRules: PlanRule[];
      graphSources: ReturnType<typeof collectGraphConceptSources>;
      assembled: Awaited<ReturnType<typeof assembleTodayC5>>; signals: TodayC5Signals;
    },
  ) {
    const flow = offline?.flow ?? await planningFlow(tx);
    const { held, directHolds, flowSnap } = flow;
    const alignment = await strategic.getAlignmentInTx(tx, params, settings.now).catch(() => null);
    const paused = (await carePause?.paused(tx)) === true;
    const { dayOf, ...restSettings } = settings;
    const [durationParam, rawMode] = [params.get('duration'), params.get('mode')];
    const tomorrowTarget = offline ? null : tryOr(() => tomorrowWarmupDay(restSettings.now, restSettings.timeZone)) ?? null;
    type Goal = NonNullable<TodayInput['goal']> & { rev: number };
    let goal: Goal | null = null;
    let lastInterleavedAt: string | undefined;
    let hostView!: TodayHostView;
    let assembled!: Awaited<ReturnType<typeof assembleTodayC5>>;
    let c5Signals!: TodayC5Signals;
    let recallMeta: Pick<RecallPacket, 'receipt' | 'degraded' | 'omissions'> | undefined;
    let tomorrowCandidates: PlanCandidate[] = [];
    let faultMicrocardDrips: readonly FaultMicrocardDripProposal[] = [];
    let stableExamTopics: readonly string[] = [];
    let steadyStateNote: ReturnType<typeof buildSteadyStateNote> = null;
    let graphSources!: ReturnType<typeof collectGraphConceptSources>;
    const [rules, returnReceipts, examCorrections, previousCompletions]: [
      { id: string; rev: Revision; data: PlanRule }[], PostExamReturnReceipt[],
      NonNullable<PostExamAutopsyInput['corrections']>[number][], { submittedAt: string; title: string }[],
    ] = [[], [], [], []];

    const day = dayOf(restSettings.now);
    const previousDay = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const pendingFacts: FactSnapshot[] = [];
    const microcards: ReturnType<typeof vocabEncounter.schema.parse>[] = [];
    const weekTraces: FirstWeekTrace[] = [];
    const weekPainPoints: FirstWeekTrace[] = [];
    const weekTraceFactIds = new Map<string, FactId>();
    const [completed, tomorrowCompleted] = [new Set<string | null>(), new Set<string | null>()];
    const materials = new Map<string, FactSnapshot>();
    const paperById = new Map<string, FactSnapshot>();
    const attemptsById = new Map<string, FactSnapshot>();
    const rollingDays = new Map<string, ReturnType<typeof emptyRollingLoadDay>>();
    const lastCompletedByTrack: Parameters<typeof collectTrackCompletionFromFact>[0] = {};
    let latestActivityAt: string | undefined;
    let texts = '';
    const firstIntake = new Map<string, ReturnType<typeof intakeDocument> | null>();

    function rollingDay(key: string) {
      if (offline || paused || key > day) return null;
      const existing = rollingDays.get(key);
      if (existing) return existing;
      const row = emptyRollingLoadDay(key);
      rollingDays.set(key, row);
      return row;
    }

    function recordCompletion(fact: FactSnapshot) {
      const submittedAt = factSubmittedAt(fact.value);
      const submittedDay = submittedAt && dayOf(submittedAt);
      if (tomorrowTarget && submittedDay === tomorrowTarget.day)
        tomorrowCompleted.add(todayCompletion(fact, tomorrowTarget.day, dayOf));
      else completed.add(todayCompletion(fact, day, dayOf));
      if (submittedAt && submittedAt > (latestActivityAt ?? '')) latestActivityAt = submittedAt;
      if (offline) return;
      if (submittedAt && submittedDay) {
        const row = rollingDay(submittedDay);
        if (row) recordRollingAttempt(row, fact, submittedAt, restSettings.timeZone);
      }
      if (fact.type === workbookAttemptType) attemptsById.set(fact.ref.id, fact);
      collectTrackCompletionFromFact(lastCompletedByTrack, fact.type, fact.value, dayOf);
      if (!submittedAt || submittedDay !== previousDay) return;
      const title = fact.type === workbookAttemptType
        ? (fact.value as { paper?: { title?: unknown } }).paper?.title : (fact.value as { title?: unknown }).title;
      if (typeof title === 'string' && title.trim()) previousCompletions.push({ submittedAt, title: title.trim() });
    }
    async function indexFacts(read: GatherContext['read']) {
      const sealed: { materialId: string; authorized: boolean }[] = [];
      const seenStudyRecords = new Set<string>();
      const types = offline ? candidateFactTypes : todayFactTypes;
      for await (const fact of readFactCollection(tx, read, types, { pinTypes: [workbookPaperType] })) {
        if (isCuriosityIsolated(fact)) continue;
        const { id, rev } = fact.ref;
        switch (fact.type) {
          case planRuleType:
            rules.push({ id, rev, data: ruleFact.schema.parse(fact.value) });
            continue;
          case workbookPaperType:
            paperById.set(id, fact);
            break;
          case workbookAttemptType:
          case studyRecordType:
            if (fact.type === studyRecordType) seenStudyRecords.add(id);
            recordCompletion(fact);
            break;
          case interactiveCheckType: {
            const check = tryOr(() => interactiveCheck(fact.value));
            const occurredAt = check && tryOr(() => new Date(check.occurredAt).toISOString());
            if (!check || !occurredAt) break;
            if (check.intent === 'discriminate' && isTeaching(fact) && occurredAt > (lastInterleavedAt ?? ''))
              lastInterleavedAt = occurredAt;
            if (occurredAt > (latestActivityAt ?? '')) latestActivityAt = occurredAt;
            const occurredDay = !offline && dayOf(occurredAt);
            if (occurredDay) {
              const row = rollingDay(occurredDay);
              if (row) {
                row.active = true;
                row.lateNight ||= isLateNightInstant(occurredAt, restSettings.timeZone);
              }
            }
            break;
          }
          case cognitiveRebuttalType: {
            if (offline || !isTeaching(fact)) break;
            const rebuttal = tryOr(() => cognitiveRebuttalFact.schema.parse(fact.value));
            if (rebuttal && !held.has(rebuttal.conceptId)) {
              weekTraceFactIds.set(id, fact.ref.id);
              weekTraces.push({
                id,
                at: rebuttal.declaredAt,
                title: rebuttal.note ?? rebuttal.conceptId,
                conceptId: rebuttal.conceptId,
                ...(rebuttal.kind === 'lucky_guess' || rebuttal.kind === 'feel_shaky' ? { outcome: 'partial' as const } : {}),
                format: 'practice',
                purpose: fact.purpose,
              });
            }
            break;
          }
          case materialType:
            materials.set(id, fact);
            if (!paused && isTeaching(fact) && texts.length < 2000) {
              texts += tryOr(() => `\n${textMaterial(fact.value).text.slice(0, 2000)}`) ?? '';
            }
            break;
          case intakeFactType: {
            const doc = intakeDocument(fact.value);
            // 首份交入没有教学授权时，不得改取同材料的后续交入。
            const authorized = isTeaching(fact);
            if (!firstIntake.has(doc.materialId)) firstIntake.set(doc.materialId, authorized ? doc : null);
            if (!offline && doc.title.startsWith('【考后封存】')) sealed.push({ materialId: doc.materialId, authorized });
            break;
          }
          case captureSourceType: {
            collectExamReturn(returnReceipts, fact);
            const source = tryOr(() => sourceEnvelope(fact.value));
            const capturedAt = source?.recordedAt ?? source?.occurredAt;
            if (source?.kind === 'paper-return' && capturedAt) {
              const row = rollingDay(dayOf(capturedAt));
              if (row) {
                row.schoolIngestWeight += 1;
                row.lateNight ||= isLateNightInstant(capturedAt, restSettings.timeZone);
              }
            }
            break;
          }
        }
        if (fact.type !== studyRecordType) pendingFacts.push(fact);
      }
      for await (const fact of readFactCollection(tx, host.read(tx, purpose), [studyRecordType])) {
        if (!seenStudyRecords.has(fact.ref.id) && !isCuriosityIsolated(fact)) recordCompletion(fact);
      }
      if (!offline) for await (const fact of readFactCollection(tx, host.read(tx, purpose), [vocabEncounter.type])) {
        if (isCuriosityIsolated(fact) || held.has(fact.ref.id)) continue;
        const card = tryOr(() => vocabEncounter.schema.parse(fact.value));
        if (!card?.dripId || (card.conceptId && held.has(card.conceptId))) continue;
        const { conceptId, signal } = card;
        const at = tryOr(() => new Date(card.createdAt).toISOString());
        if (!at) continue;
        const outcome = signal.outcome !== 'correct' ? 'incorrect' : signal.hintUsed ? 'partial' : 'correct';
        microcards.push({ ...card, createdAt: at });
        if (at > (latestActivityAt ?? '')) latestActivityAt = at;
        if (card.day > (lastCompletedByTrack.memory ?? '')) lastCompletedByTrack.memory = card.day;
        const row = rollingDay(dayOf(at));
        if (row) recordRollingAttempt(row, fact, at, restSettings.timeZone);
        const id = fact.ref.id;
        weekTraceFactIds.set(id, id);
        weekTraces.push({
          id, at, title: card.key, ...(conceptId ? { conceptId } : {}), outcome, format: 'practice', purpose: fact.purpose,
        });
      }
      for (const { materialId, authorized } of sealed) collectExamReturn(returnReceipts, materials.get(materialId), authorized);
    }

    async function projectCorrections(
      read: GatherContext['read'], pendingCorrections: readonly PlanCandidate[], gatheredRules: PlanRule[],
    ) {
      const returnedMaterials = new Set(returnReceipts.filter(r => r.teachingAuthorized).map(r => r.materialId));
      const pendingByAttempt = new Map<string, Set<string>>();
      for (const c of pendingCorrections) {
        const corr = c.pendingCorrection;
        if (!corr) continue;
        const set = pendingByAttempt.get(corr.attemptId) ?? new Set<string>();
        for (const itemId of corr.itemIds) set.add(itemId);
        if (set.size) pendingByAttempt.set(corr.attemptId, set);
        const paper = c.open?.kind === 'activity' ? paperById.get(c.open.id) : undefined;
        const item = corr.itemIds[0];
        if (!paper || !item || !isTeaching(paper)) continue;
        const materialId = workbookPaper(paper.value).materialId;
        if (!materialId || !returnedMaterials.has(materialId)) continue;
        const attempt = attemptsById.get(corr.attemptId);
        if (!attempt || workbookAttempt(attempt.value).paper.materialId !== materialId) continue;
        const available = await readable(() => readFrozenWorkbookRecord(read, attempt).then(() => true)).catch(e =>
          e instanceof WorkbookSourceMismatch ? false : Promise.reject(e),
        );
        if (available) examCorrections.push({
          materialId, title: c.title,
          href: `/papers/${paper.ref.id}?${new URLSearchParams({ from: '/today', attempt: corr.attemptId, item })}`,
        });
      }
      if (pendingByAttempt.size) {
        const stabilized = countStabilizedDripEncounters(microcards);
        faultMicrocardDrips = projectFaultMicrocardDrips(
          collectSingleConceptFaultWitnesses(flowSnap, pendingByAttempt)
            .filter(w => !held.has(w.attemptId) && !held.has(w.conceptId)).map(w => ({
              ...w, stabilizedCardCount: stabilized.get(`drip:${w.attemptId}:${w.conceptId}`) ?? 0,
            })),
          { maxDrips: 4, revokedIds: revokedDripIdsFromRules(gatheredRules) },
        );
      }
    }

    async function projectCandidates(
      read: GatherContext['read'], gatheredRules: PlanRule[], snapshotTick: Tick,
    ) {
      if (paused) return [];
      const storageRead = host.read(tx, storagePurpose);
      const teaching = host.read(tx, purpose);
      const study = workbookStudyReaders(tx, storageRead, teaching);
      const [captures, vocab, words, assessments, visibleIntakePapers] = await Promise.all([
        capturedPaperPlanning(pendingFacts, read, held, flowSnap.neighborsById),
        nextVocabRehearsal(tx, teaching, day),
        readVocabSchedules(tx, restSettings.now).then(({ schedules }) =>
          readVocabPracticeWords(tx, study, storageRead, study.answer, day, schedules)),
        allAssessments(tx),
        visibleIntakeRepractice(pendingFacts, read),
      ]);
      if (!offline) {
        const canTeachFact = async (fact: FactSnapshot) =>
          isTeaching(fact) && await teaching.fact(fact.ref.id, { mode: 'following' }).then(() => true, () => false);
        const retainedTraces: FirstWeekTrace[] = [];
        for (const trace of weekTraces) {
          const sourceId = weekTraceFactIds.get(trace.id);
          if (!sourceId || await teaching.fact(sourceId, { mode: 'following' }).then(() => true, () => false)) {
            retainedTraces.push(trace);
          }
        }
        weekTraces.length = 0;
        weekTraces.push(...retainedTraces);
        const readMountedItem = openMountedWorkbookItems(tx, createCommandReadContext(tx, storagePurpose));
        for (const fact of attemptsById.values()) {
          if (!(await canTeachFact(fact))) continue;
          const submittedAt = factSubmittedAt(fact.value);
          const attempt = submittedAt === undefined ? undefined : tryOr(() => workbookAttempt(fact.value));
          if (!attempt || submittedAt === undefined) continue;
          const questions = attempt.paper.questions;
          const attemptAssessments = assessments.get(fact.ref.id) ?? [];
          const appeals = await readWorkbookAppealGrades(storageRead, attempt.paperId, fact.ref, questions).catch(() => undefined);
          const paper = paperById.get(attempt.paperId);
          const birth = await readActivitySubmissionBirth(tx, fact.ref, workbookAttemptType).catch(() => undefined);
          const cutoff = birth?.tick ?? snapshotTick;
          const formal = paper && attempt.paperRev !== undefined && questions.some(q => q.kind === 'bank')
            ? await readSavedWorkbookAssessment(
              tx, { id: paper.ref.id, rev: attempt.paperRev }, fact, paper,
            ).catch(() => undefined)
            : undefined;
          const feedback = workbookAttemptView(fact.ref.id, attempt, attemptAssessments, formal?.result, appeals).feedback;
          const pacingByItem = new Map(attempt.pacing?.items.map(item => [item.questionId, item.effectiveDurationMs]) ?? []);
          const multi = questions.length > 1;
          const totalMinutes = attempt.effectiveDurationMs !== undefined && attempt.effectiveDurationMs > 0
            ? attempt.effectiveDurationMs / 60_000
            : undefined;
          if (multi && totalMinutes !== undefined) {
            weekTraces.push({
              id: `session:${fact.ref.id}`,
              at: submittedAt,
              title: attempt.paper.title.slice(0, 120),
              minutes: totalMinutes,
              format: 'practice',
              purpose: fact.purpose,
            });
          }
          for (const question of questions) {
            if (held.has(fact.ref.id) || question.conceptIds?.some(id => held.has(id))) continue;
            const fbResult = feedback.find(item => item.questionId === question.id)?.result;
            const rubricResult = fbResult === 'pending'
              ? attemptAssessments.find(item => item.questionId === question.id)?.verdict
              : undefined;
            const outcome = rubricResult ?? fbResult;
            if (outcome !== 'correct' && outcome !== 'partial' && outcome !== 'incorrect') continue;
            const helpItem = outcome === 'correct'
              ? await readMountedItem(
                { learner: tx.learner, id: fact.ref.id, rev: fact.ref.rev },
                { id: factId(attempt.paperId), rev: attempt.paperRev ?? paper?.ref.rev ?? (1 as Revision) },
                question.id,
                cutoff,
              ).catch(() => undefined)
              : undefined;
            const nonIndependent =
              (question.kind === 'exact' && question.selfCheck) || helpItem?.process.exposure.kind === 'exposed';
            const itemMs = pacingByItem.get(question.id);
            const itemMinutes = itemMs !== undefined && itemMs > 0 ? itemMs / 60_000 : (multi ? undefined : totalMinutes);
            const baseTrace: FirstWeekTrace = {
              id: `${fact.ref.id}:${question.id}`,
              at: submittedAt,
              title: question.prompt.slice(0, 120),
              ...(question.conceptIds?.[0] ? { conceptId: question.conceptIds[0] } : {}),
              outcome,
              format: 'practice',
              ...(nonIndependent ? { independent: false } : {}),
              purpose: fact.purpose,
              href: `/papers/${attempt.paperId}?from=/today&attempt=${fact.ref.id}&item=${question.id}`,
            };
            weekTraces.push(multi || itemMinutes === undefined ? baseTrace : { ...baseTrace, minutes: itemMinutes });
            if (multi && (outcome === 'incorrect' || outcome === 'partial')) {
              weekPainPoints.push(itemMinutes === undefined ? baseTrace : { ...baseTrace, minutes: itemMinutes });
            }
          }
        }
        for (const source of captures.freshSources) {
          const material = materials.get(source.id);
          if (!material || !source.redPenErrorCount || !(await canTeachFact(material))) continue;
          weekPainPoints.push({
            id: `fresh:${source.id}`,
            at: source.savedAt,
            title: source.title,
            outcome: 'incorrect',
            purpose: material.purpose,
            href: `/materials/saved/${source.id}`,
          });
        }
      }
      const cutSignals = !captures.freshSources.length ? [] : graphSources.flatMap(({ id, title, masteryLevel, errorStageCount }) => {
        if (masteryLevel !== 'fragile' && masteryLevel !== 'developing') return [];
        const status = masteryLevel === 'fragile' ? 'weak' as const : 'shaky' as const;
        return [{ conceptId: id, label: title, state: 'observed' as const, status,
          ...(errorStageCount > 0 && { mistakeLabel: `${title}错因` }) }];
      });
      const freshSources = captures.freshSources.map(source => {
        const material = materials.get(source.id);
        if (!material || !isTeaching(material)) return source;
        const doc = firstIntake.get(source.id);
        const text = doc?.extraction.text?.trim() || textMaterial(material.value).text;
        const pages = doc?.extraction.pageExtractions?.filter(page => page.text.trim())
          .map(page => ({ page: page.page, text: page.text })) ?? [];
        const questions = doc?.extraction.drafts?.questions ?? [];
        const cut = projectFirstCut(sourceGapCutInputForMaterial({
          materialId: source.id, materialRev: material.ref.rev, title: doc?.title ?? source.title,
          purpose: material.purpose, text, ...(pages.length && { pages }), questionCount: questions.length,
          questionChars: questions.reduce((sum, question) => sum + question.stem.length, 0),
        }, cutSignals));
        return cut.status === 'not_applicable' ? source : { ...source, firstCut: cut };
      });
      let stems = '';
      if (words.length >= 3) for (const fact of paperById.values()) {
        if (stems.length >= 2000) break;
        if (isTeaching(fact)) stems += await vocabularyPaperStems(tx, fact.value, access.maySend);
      }
      const titles = graphSources.filter(source => teachingConcept(flowSnap, source.id));
      const contextHits = [texts, stems, titles.map(s => s.title).join('\n')].map(text => text.slice(0, 2000));
      const vocabRehearsal = projectVocabDeckPractice({ words, contextHits, day }) ?? (vocab && projectVocabRehearsal(vocab));
      const corrections = await collectPendingCorrectionSources(
        pendingFacts, assessments, storageRead, directHolds, flowSnap.suppressedErrorKeys, flowSnap.suppressedConceptIds,
      );
      const pendingCorrections = [...projectPendingCorrectionCandidates(corrections), ...captures.pending];
      if (!offline) await projectCorrections(read, pendingCorrections, gatheredRules);
      const { lastOpenedAt, now } = restSettings;
      const selection = !offline && !paused && lastOpenedAt && hostView.inactiveDays >= compressionGapDays
        ? selectCompressionMotif({ ...collectCompressionInputs(flowSnap, now, graphSources), lastOpenedAt, now, requirePractice: true })
        : null;
      const graphAndBank = projectGraphAndBankCandidates(
        graphSources, gatheredRules, selection ? { motifConceptId: selection.motifConceptId } : undefined,
      );
      if (offline && goal) for (const candidate of graphAndBank) candidate.goalId = goal.id;
      const papers = [...paperById.values()];
      const forDay = (done: ReadonlySet<string | null>, date: string, at: string) =>
        projectOrganizerCandidatesForDay(
          papers, done, date, at, freshSources, pendingCorrections,
          date === day ? annotateCompressionMotif(graphAndBank, selection) : graphAndBank, visibleIntakePapers,
        );
      const todayCandidates = forDay(completed, day, restSettings.now);
      if (vocabRehearsal) todayCandidates.push(vocabRehearsal);
      if (tomorrowTarget) tomorrowCandidates = forDay(tomorrowCompleted, tomorrowTarget.day, tomorrowTarget.startsAt);
      return todayCandidates;
    }

    function rollingLoadFor(gatheredRules: readonly PlanRule[]) {
      if (offline || paused) return undefined;
      let proposedMinutesToday = 0;
      const declaredMinutes = new Map<string, number>();
      for (const rule of gatheredRules) {
        if (rule.kind !== 'schoolwork' && rule.kind !== 'session') continue;
        if (rule.date === day) proposedMinutesToday += rule.minutes;
        else if (rule.date < day) declaredMinutes.set(rule.date, (declaredMinutes.get(rule.date) ?? 0) + rule.minutes);
      }
      for (const [date, minutes] of declaredMinutes) {
        const row = rollingDay(date);
        if (row && row.activeMinutes === 0) {
          row.active = true;
          row.activeMinutes = minutes;
        }
      }
      const { daysSinceExam } = hostView.campaignState;
      const result = projectRollingLoadSignal({
        now: restSettings.now, timeZone: restSettings.timeZone, days: [...rollingDays.values()],
        inactiveDays: hostView.inactiveDays, proposedMinutesToday,
        postExamReentry: daysSinceExam !== null && daysSinceExam <= 3,
        intensity: params.get('intensity') === 'normal' ? 'normal' : 'auto',
      });
      return result.state === 'steady' ? undefined : result;
    }

    async function planInput({ read, snapshotTick }: GatherContext) {
      const current = await readGoal(tx, access, read);
      if (current.state === 'set' && 'witness' in current)
        goal = { id: current.witness.id, rev: current.witness.rev, text: current.text, status: current.status };
      await indexFacts(read);
      let gatheredRules = offline?.candidateRules ?? rules.map(r => r.data);
      graphSources = offline?.graphSources ?? collectGraphConceptSources(flowSnap, goal?.id).filter(s => !held.has(s.id));
      const disciplines = !offline && gatheredRules.some(rule => rule.kind === 'exam') ? examDisciplines(flowSnap) : undefined;
      if (disciplines) {
        gatheredRules = gatheredRules.map(disciplines.rule);
        graphSources = graphSources.map(disciplines.concept);
      }
      hostView = resolveTodayHostView(
        { ...restSettings, day, paused, duration: durationParam, ...(latestActivityAt !== undefined ? { latestActivityAt } : {}) },
        gatheredRules, goal ? [goal] : [], graphSources,
      );

      const todayCandidates = await projectCandidates(read, gatheredRules, snapshotTick);
      assembled = offline?.assembled ?? await assembleTodayC5(tx, restSettings.now, restSettings.timeZone, flowSnap.suppressedConceptIds);
      const rawSignals = offline?.signals ?? extractTodaySignalsFromC5(assembled);
      c5Signals = disciplines && rawSignals.refusedTopics.length
        ? { ...rawSignals, refusedTopics: disciplines.refused(rawSignals.refusedTopics) } : rawSignals;
      const rollingLoad = c5Signals.carePaused ? undefined : rollingLoadFor(gatheredRules);
      if (!offline && !paused) {
        const strategy = await projectInterleavedDiscriminationCandidate(tx, {
          day, now: restSettings.now, mode: rawMode, rules: gatheredRules,
          daysToExam: hostView.campaignState.daysToExam, carePaused: c5Signals.carePaused,
          lightDay: Boolean(rollingLoad?.compressed || c5Signals.fatigue || params.get('reducedPressure') === '1'),
          restDay: c5Signals.restWeekdays?.includes(new Date(day).getUTCDay()) ?? false,
          returned: hostView.reentryPlan.triggered || params.get('reentryWeek') === '1',
          activityDays: [...rollingDays.values()].filter(row => row.active).map(row => row.day),
          ...(lastInterleavedAt && { lastInterleavedAt }),
        }, c5Signals.refusedTopics, held);
        if (strategy) todayCandidates.push(strategy);
      }
      const useBuiltinPacks = (
        params.get('debugPack') === '1' ||
        process.env.MANGEKYO_DEBUG_OFFLINE_PACK === '1' ||
        (noModel ? await noModel().catch(() => false) : false)
      ) && todayCandidates.every(candidate => isFirstHourMaterial(candidate, Date.parse(restSettings.now)));
      const taper = deriveExamTaper(gatheredRules, day);
      if (taper?.stage === 'quiet') stableExamTopics = stableExamAssetTopics(taper, graphSources, c5Signals.refusedTopics);
      const campaignPhase = alignment?.campaignArc.phase ?? hostView.campaignState.phase;
      const reentry = hostView.reentryPlan.triggered;
      const reviewWindow = taper?.stage === 'exam_day' ? null : taper;
      let examPocketTopics: readonly string[] | undefined;
      let examCrystals: TodayC5Signals['mistakeCrystals'] | undefined;
      if (!paused && !c5Signals.carePaused && (reviewWindow || campaignPhase === 'shield' || reentry)) {
        const snapshot = await readMasterySnapshot(tx, storagePurpose, check, restSettings.now, purpose, python);
        const subjects = new Map(graphSources.map(source => [source.id, source.subject]));
        const available = snapshot.graph.nodes.filter(node => node.entityKind === 'concept' && !held.has(node.id));
        const concepts = available.map(({ id, title, discipline }) => {
          const reading = snapshot.mastery.get(id);
          const condition = reading?.independentCount ? steadyStateCondition(reading.status) : undefined;
          const subject = subjects.get(id) ?? discipline;
          const concept = { conceptId: id, title, ...(subject ? { subject } : {}) };
          return condition
            ? { ...concept, state: 'observed' as const, condition }
            : { ...concept, state: 'unknown' as const };
        });
        const visibleAttempts = snapshot.attempts.filter(a => !held.has(a.submission.id) && !held.has(a.conceptId));
        const review = reviewWindow && projectExamReview(
          reviewWindow, todayCandidates, c5Signals.refusedTopics, concepts, visibleAttempts,
        );
        examPocketTopics = review?.pocketTopics;
        if (review) {
          const titles = new Map(review.concepts.filter(c => teachingConcept(flowSnap, c.conceptId)).map(c => [c.conceptId, c.title]));
          examCrystals = await examMisconceptions(tx, review.concepts.map(c => c.conceptId), check, titles);
        }
        if (!offline) steadyStateNote = buildSteadyStateNote({
          campaignPhase, reentry, concepts: review?.concepts ?? concepts,
          ...(review ? { pocketTopics: review.pocketTopics } : {}),
        });
      }
      const mistakeCrystals = examCrystals ?? await dailyMistakeCrystals(tx, check, c5Signals, flow, graphSources, paused);
      c5Signals = { ...c5Signals, mistakeCrystals };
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
        undefined, new Date(restSettings.now),
      );
      const contentOrder = retrieval && retrievalContentOrder(candidates, retrieval);
      const conceptTitles = new Map(graphSources.map(source => [source.id, source.title]));
      // Facts carry logical ticks, not wall-clock creation, so the first real trace anchors Day 1.
      const firstTraceAt = weekTraces.map(trace => trace.at).filter(at => Number.isFinite(Date.parse(at))).sort()[0];
      const firstTraceDay = firstTraceAt ? dayOf(firstTraceAt) : day;
      const accountAgeDays = Math.max(0, Math.round(
        (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${firstTraceDay}T00:00:00Z`)) / 86_400_000,
      ));
      const enrichTrace = (trace: FirstWeekTrace): FirstWeekTrace => ({
        ...trace,
        ...(trace.conceptId ? { conceptTitle: conceptTitles.get(trace.conceptId) ?? trace.title } : {}),
      });
      const enrichedTraces = weekTraces.map(enrichTrace);
      const enrichedPain = weekPainPoints.map(enrichTrace);
      const painIds = new Set(enrichedPain.map(trace => trace.id));
      const firstWeekArc = offline || paused
        ? { active: false as const }
        : projectFirstWeekArc({
            accountAgeDays,
            now: restSettings.now,
            timeZone: restSettings.timeZone,
            traces: enrichedTraces,
            ...(enrichedPain.length
              ? { painPoints: [...enrichedPain, ...enrichedTraces.filter(trace => !painIds.has(trace.id))] }
              : {}),
          });
      return {
        ...restSettings, observedThrough: snapshotTick, ...validate(todayDuration, durationParam),
        ...(goal ? { goal } : {}), rules: gatheredRules, candidates, firstWeekArc,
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
    return {
      input, stableExamTopics, goal: goal as Goal | null, paused, rawMode, hostView, c5Signals, rules, alignment,
      steadyStateNote: steadyStateNote as ReturnType<typeof buildSteadyStateNote>,
      tomorrowTarget, tomorrowCandidates, faultMicrocardDrips, previousCompletions, returnReceipts, examCorrections,
      assembled, recallMeta,
    };
  }

  const loadOfflineContext = (params: URLSearchParams) =>
    host.readGuarded(async (tx, check) => {
      const calendarSettings = calendar(params);
      const { dayOf, ...settings } = calendarSettings;
      const day = dayOf(settings.now);
      const [flow, { all, candidateRules }] = await Promise.all([planningFlow(tx), readPlanRules(tx)]);
      const { held, flowSnap } = flow;
      const assembled = await assembleTodayC5(tx, settings.now, settings.timeZone, flowSnap.suppressedConceptIds);
      const disciplines = examDisciplines(flowSnap);
      const graphSources = collectGraphConceptSources(flowSnap).filter(s => !held.has(s.id)).map(disciplines.concept);
      const rawSignals = extractTodaySignalsFromC5(assembled);
      const signals = { ...rawSignals, refusedTopics: disciplines.refused(rawSignals.refusedTopics) };
      const { weakTopics, exam } = projectOfflineTopics(
        day, all.map(disciplines.rule), graphSources.filter(s => teachingConcept(flowSnap, s.id)),
        signals.refusedTopics, flowSnap.suppressedConceptTitles,
      );
      const offline = { day, ...settings, ...signals, weakTopics };
      if (!exam) {
        const mistakeCrystals = await dailyMistakeCrystals(tx, check, signals, flow, graphSources);
        return { ...offline, mistakeCrystals };
      }
      try {
        const gathered = await gatherToday(tx, params, calendarSettings, check, {
          flow, graphSources, assembled, signals, candidateRules: candidateRules.map(disciplines.rule),
        });
        return {
          ...offline, mistakeCrystals: gathered.c5Signals.mistakeCrystals,
          examTaperTopics: projectOfflineExamTopics(exam, graphSources, signals.refusedTopics, gathered),
        };
      } catch (error) {
        console.warn('离线复习主题无法筛选，采用考试范围。', error instanceof RequestError ? error.status : 'unavailable');
        return { ...offline, mistakeCrystals: [], examTaperTopics: projectOfflineExamTopics(exam, graphSources, signals.refusedTopics) };
      }
    });

  async function rehearsal(tx: ReadTransaction, id: unknown, rev: number, params: URLSearchParams) {
    const ref = validate(() => vocabRehearsalRef(id, rev), null);
    const settings = calendar(params);
    const source = await vocabRehearsalForDay(host.read(tx, purpose), ref, settings.dayOf(settings.now));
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

    snapshot: (includeHistory = true, visualNoteId?: string | null) =>
      host.snapshot(async tx => {
        const read = host.read(tx, storagePurpose);
        const taskOverview = await readTasks(tx, access, null);
        const notes = [];
        for await (const current of readFactCollection(tx, read, [organizerNoteType], { newestFirst: true })) {
          const note = organizerNoteView(current, includeHistory ? await readValueRevisions(tx, read, current.ref.id) : []);
          const visual =
            note.id === visualNoteId && (!note.source || (await read.fact(note.source.id, { mode: 'following' }).catch(() => undefined)))
              ? conceptVisualEnhancementFor({ id: note.id, rev: note.rev, title: note.title, text: note.markdown })
              : undefined;
          notes.push(visual ? { ...note, conceptVisual: visual } : note);
        }
        return { tasks: 'items' in taskOverview ? taskOverview.items : [], notes };
      }),

    today: (params: URLSearchParams) =>
      host.readGuarded(async (tx, check) => {
        const restSettings = calendar(params);
        const {
          input, stableExamTopics, steadyStateNote, goal, paused, rawMode, hostView, c5Signals, rules, alignment,
          tomorrowTarget, tomorrowCandidates, faultMicrocardDrips,
          previousCompletions, returnReceipts, examCorrections, assembled, recallMeta,
        } = await gatherToday(tx, params, restSettings, check);
        const outcome = await planTodayDeriver.derive(input);
        if (outcome.kind !== 'value') throw new Error(outcome.reason);
        const { campaignState, reentryPlan, asymmetricRecipe } = hostView;
        const { examTaper: taper, ...today } = outcome.value;
        const { day, protectedItems, items } = today;
        const scheduled = [...protectedItems, ...items.map(i => i.candidate)];
        const shortlist = new Set(today.shortlist);
        const pocketNotes = taper && taper.stage !== 'exam_day' && !paused && !c5Signals.carePaused
          ? buildPocketCheatSheetData({ day, mistakeCrystals: c5Signals.mistakeCrystals, examTaperTopics: taper })
              .panels.flatMap(p => p.items).filter(i => i.tag === '错因结晶' || i.tag === '考前防雷').slice(0, 3)
          : [];
        const examTaper = taper && {
          pocketNotes,
          ...taper,
          ...(reentryPlan.triggered && reentryPlan.inactiveDays >= 14 ? { longBreakReentry: true } : {}),
          stableTopics: mergeStableTopics(stableExamTopics, taper.stableTopics, taper.pocketTopics),
          reviews: taper.stage === 'exam_day' ? [] : scheduled
            .flatMap(c => (c.open && c.state !== 'completed' ? [{ title: c.title, open: c.open }] : [])),
        };
        const campaignPhase = alignment?.campaignArc.phase ?? campaignState.phase;
        const recoveryRhythm = today.resting ? undefined : await readTodayRecoveryRhythm(tx, check, scheduled, {
          asOf: restSettings.now, timeZone: restSettings.timeZone, carePaused: paused || Boolean(c5Signals.carePaused),
          calmShield: campaignPhase === 'shield' || Boolean(alignment?.campaignArc.policy.calmShield),
        });
        const shadowWarmup = paused || today.resting || taper?.stage === 'exam_day'
          ? undefined : await readShadowWarmup(tx, restSettings.now, check);
        const reentry = reentryPlan?.triggered === true;
        const warmStartAnchor = reentry && !taper ? await readWarmStartAnchor(tx, check, reentryPlan) : null;
        return {
          ...today,
          ...(recoveryRhythm ? { recoveryRhythm } : {}),
          ...(examTaper ? { examTaper } : {}),
          anxious: hasAnxiousSession(input.rules ?? [], day, restSettings.now),
          alternatives: input.candidates.filter(c => shortlist.has(c.id)),
          rules, goal, observedThrough: input.observedThrough, openedAt: restSettings.now,
          ...(input.rollingLoad ? { rollingLoad: input.rollingLoad } : {}),
          campaignState, asymmetricRecipe,
          reentryPlan: taper ? null : { ...reentryPlan, warmStartAnchor },
          steadyStateNote,
          ...(shadowWarmup ? { shadowWarmup } : {}),
          asymmetricAllocation: projectTodayTrackAllocation(asymmetricRecipe, scheduled, today.budgetMinutes),
          firstLessonReview: paused || taper || today.resting || input.reducedPressure || input.roamMode
            ? null : await readFirstLessonReview(tx, check, day, restSettings.timeZone),
          tomorrowWarmup: resolveTomorrowWarmupPreview(restSettings.now, restSettings.timeZone, paused || Boolean(taper), {
            ...input, rollingLoad: null, candidates: tomorrowCandidates,
          }, tomorrowTarget),
          faultMicrocardDrips: taper ? [] : faultMicrocardDrips,
          continuity: buildTodayContinuity(hostView.inactiveDays, previousCompletions, items[0]?.candidate.title),
          reentry: null,
          postExamAutopsy: paused ? null : projectPostExamAutopsy({
            now: restSettings.now, timeZone: restSettings.timeZone,
            examDates: rules.flatMap(({ id, data }) => (data.kind === 'exam' ? [{ date: data.date, ref: id }] : [])),
            receipts: returnReceipts, corrections: examCorrections,
          }),
          ...projectTodayCopilotExtras({
            now: restSettings.now, timeZone: restSettings.timeZone, day, rules,
            queryMode: rawMode, c5Signals, protectedItems, items, carePaused: paused,
            ...(alignment ? { calmShieldActive: alignment.campaignArc.policy.calmShield } : {}),
            schoolPulse: alignment?.schoolPulse ?? null,
          }),
          ...(alignment
            ? {
                campaignArc: alignment.campaignArc, schoolPulse: alignment.schoolPulse,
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
      const rec = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
      const body = rec && rec.markdown === undefined && typeof rec.body === 'string' ? { ...rec, markdown: rec.body } : input;
      const command = validate(data => prepareOrganizerNote(activity, data, factId(stableId('organizer-note', requestId))), body);
      return write(command.type, requestId, command.input, wm);
    },
    pocketCheatsheet: async (params: URLSearchParams) => {
      const ctx = await loadOfflineContext(params);
      const data = buildPocketCheatSheetData({ ...ctx, weakConcepts: ctx.weakTopics, playbookTips: ctx.ruleDirectives });
      return params.get('format') === 'html' ? { html: renderPocketCheatSheetHtml(data), data } : { data };
    },
    reconcilePocketCheatsheet: async (input: Record<string, unknown>, wm?: string) => {
      const reqId = endpointRequestId(input);
      const res = reconcilePocketCardMarks(validate(parsePocketCardMarks, input.marks));
      const notesCreated = [];
      for (const [i, item] of res.flaggedFollowUps.entries()) {
        const suffix = (item.code || String(i)).replace(/[^A-Za-z0-9_-]/g, '');
        const saved = await organizerApi.note(
          { requestId: `${reqId.slice(0, 72)}_flag_${suffix}`, title: item.noteTitle, markdown: item.noteMarkdown }, wm,
        );
        notesCreated.push({ ...saved, code: item.code, topic: item.topic, title: item.noteTitle });
      }
      const acknowledgment = res.ackMarkdown
        ? await organizerApi.note(
            { requestId: `${reqId.slice(0, 88)}_ack`, title: `口袋卡已看完 · ${now().slice(0, 10)}`, markdown: res.ackMarkdown }, wm,
          )
        : undefined;
      return {
        stabilizedCount: res.stabilizedTopics.length, flaggedCount: res.flaggedFollowUps.length,
        notesCreated, ...(acknowledgment ? { acknowledgment } : {}), summary: res.summary,
      };
    },
    commuteAudio: async (params: URLSearchParams) => buildCommuteAudioBriefing(await loadOfflineContext(params)),
  };
  return organizerApi;
}

export type OpenedRelationSource = { ref: SourceRefV1; witness: WorkspaceWitness };
const ownerAccess: SourceAccess = { recipient: 'learner' };
const reviewAccess: SourceAccess = { recipient: 'workspace', maySend: () => true };
const reopenRelationAction = (refs: string | string[]) => ({ tool: 'open_learning' as const, args: { refs }, why: '请先重新打开当前获准的来源与核验证明。' });
const retryRelationAction = { tool: 'save_relation' as const, args: {}, why: '按工具声明提供关系类型、起止节点引用和适用边界。' };
const searchRelationAction = { tool: 'search_workspace' as const, args: {}, why: '重新检索当前获准的学习记录。' };

export function openWorkspaceRelation(options: {
  db: Db; turn: string; opened: ReadonlyMap<string, OpenedRelationSource>; maySend: WorkspaceSourceRecipient;
  modelBasis?(): readonly WorkspaceWitness[]; authorize(tx: ReadTransaction): Promise<void>;
  saved(key: string, receipt: WorkspaceWriteReceipt): void; afterFactsChanged?: CommandHooks['onFactsChanged'];
}) {
  const host = studioHost(options.db, { actor: 'companion' });
  const access: SourceAccess = { recipient: 'workspace', maySend: options.maySend };
  const read = (tx: ReadTransaction) => purposeReader(tx, options.maySend);

  return async (args: Record<string, unknown>, step: number) => {
    const { kind, from, to, scope: relationScope, sources = [], verification, variant } = args;
    if (!Array.isArray(sources) || sources.length > openLearningLimit - 2)
      return learningToolError('invalid_args', 'sources', '请传至多 6 个补充来源引用。', retryRelationAction);
    const rawInputs: [string, unknown][] = [
      ['from', from], ['to', to], ...sources.map((ref): [string, unknown] => ['sources', ref]),
      ...(verification === undefined ? [] : [['verification', verification] as [string, unknown]]),
    ];
    const resolved = resolveOpenedRelationInputs(
      rawInputs.map(([field, raw]) => ({
        field, ref: typeof raw === 'string' && raw.length <= 4096 ? parseLearningReference(raw) : undefined,
      })),
      options.opened, openLearningLimit, options.modelBasis?.() ?? [], verification !== undefined,
    );
    if (!resolved.ok)
      return learningToolError(
        resolved.code, resolved.field, resolved.message,
        resolved.retryKind === 'reopen' ? reopenRelationAction(resolved.reopenRefs) : retryRelationAction,
      );
    const { picked, refs, uses, proof } = resolved;
    const id = factId(stableId('knowledge-edge', options.turn, String(step)));
    const key = commandId(stableId('save-relation-command', options.turn, String(step)));
    try {
      const endpoints = await host.snapshot(tx =>
        Promise.all([0, 1].map(async i => ({
          kind: knowledgeEndpointKind(await read(tx).reopen({ ...uses[i]!, mode: 'pinned', type: picked[i]!.witness.type })),
          sourceUse: uses[i]!,
        }))),
      );
      let edge: KnowledgeEdge;
      try {
        edge = parseEdgeClaim({
          kind, from: endpoints[0], to: endpoints[1], scope: relationScope,
          sourceUses: [...new Map(uses.map(use => [knowledgeUseKey(use), use])).values()],
          ...(variant === undefined ? {} : { variant }),
        });
      } catch (error) {
        return learningToolError('invalid_args', 'args', error instanceof Error ? error.message : '知识边参数无效。', retryRelationAction);
      }
      const authorize = async (tx: ReadTransaction) => {
        await readKnowledgeSources(tx, edge, access);
        await readKnowledgeSources(tx, edge, ownerAccess);
        if (proof) await read(tx).reopen({ ...proof, mode: 'pinned', type: knowledgeEdgeEvidenceType });
        await options.authorize(tx);
      };
      await host.snapshot(authorize);
      const handle = host.boundHandler([await studioModule('content')], {
        ...createStudioCommandHooks({
          async afterFactsChanged(tx, tick, changes) {
            await authorize(tx);
            await options.afterFactsChanged?.(tx, tick, changes);
          },
        }),
        beforeProposal: authorize,
      });
      const result = await propose_revision(handle, {
        actor: 'companion', purpose, id: key,
        type: proof ? createVerifiedKnowledgeEdgeCommand : createKnowledgeEdgeCommand,
        input: { id, purpose, edge, ...(proof ? { verification: proof } : {}) } as unknown as Json,
      }, { review: !proof });
      const { receipt } = result;
      if (result.autonomy !== 'green') {
        options.saved(key, { id, rev: 1, title: '知识关系提议', relation: { status: 'proposed', proposalId: key } });
        return { ok: true, status: 'proposed', proposalId: result.proposal_id };
      }
      const written = receipt.wrote[0]!;
      options.saved(key, { id: written.id, rev: written.rev, title: '已核验的知识关系', relation: { status: 'saved', undo_token: key } });
      return {
        ok: true, status: 'saved', ref: buildSavedEdgeRef(written.id, written.rev), rev: written.rev, undo_token: result.undo_token,
      };
    } catch (error) {
      if (error instanceof KnowledgeEdgeEvidenceError) {
        return learningToolError('invalid_args', 'verification', error.message, {
          tool: 'open_learning', args: { refs: proof!.id }, why: '核对证明对应的有向边及来源，再决定是否使用这份证明。',
        });
      }
      if (error instanceof KnowledgeEdgeBasisError || (error instanceof FactReadDeniedError && error.reason === 'changed'))
        return learningToolError('basis_stale', 'sources', '写入依据已变化，请重新打开。', reopenRelationAction(refs));
      if (isFactUnavailable(error))
        return learningToolError('access_revoked', 'sources', '本轮打开的依据当前不可用。', searchRelationAction);
      throw error;
    }
  };
}

export function openRelationReview(db: Db, contentModule: LoadedModule, afterFactsChanged?: CommandHooks['onFactsChanged']) {
  const host = studioHost(db);
  const handle = host.commandHandler([contentModule], createStudioCommandHooks(afterFactsChanged ? { afterFactsChanged } : {}));
  const unavailableBasis = (e: unknown) =>
    isFactUnavailable(e) || e instanceof KnowledgeEdgeBasisError || e instanceof KnowledgeEdgeEvidenceError;
  const acceptKey = (id: string) => commandId(stableId('accept-knowledge-edge', id));

  async function pendingDescription(tx: ReadTransaction, edge: KnowledgeEdge) {
    const current = await listFactsStatus(tx, edge.sourceUses.map(use => use.id));
    if (edge.sourceUses.some(
      u => !current.some(r => r.id === u.id && r.currentRev === u.rev && r.accessEpoch === u.accessEpoch && r.retractedRev === null),
    )) return undefined;
    try {
      await readKnowledgeSources(tx, edge, reviewAccess);
      return await readKnowledgeSources(tx, edge, ownerAccess);
    } catch (error) {
      if (unavailableBasis(error)) return undefined;
      throw error;
    }
  }
  const translate = (error: unknown): never => {
    if (unavailableBasis(error)) throw new RequestError(409, '知识边依据已变化或不可读。');
    throw mapKernelError(error, {
      proposal_not_found: () => new RequestError(404, '找不到知识边提议。'),
      proposal_decided: () => new RequestError(409, '知识边状态已变化。'),
      revision_conflict: () => new RequestError(409, '知识边状态已变化。'),
    });
  };
  return {
    proposal: (id: string) =>
      host.snapshot(async tx => {
        const [proposal] = await readCommandProposals(tx, createKnowledgeEdgeCommand, {}, commandId(id));
        if (!proposal) throw new RequestError(404, '找不到知识边提议。');
        if (proposal.state === 'rejected') {
          const expired = (await readRecordedCommand(tx, acceptKey(id)))?.state === 'rejected';
          return { proposalId: proposal.id, status: expired ? ('expired' as const) : ('rejected' as const) };
        }
        const { edge, id: edgeId } = parseEdgeWrite(proposal.input);
        const status = proposal.state === 'confirmed' ? (await listFactsStatus(tx, [edgeId], knowledgeEdgeType))[0] : undefined;
        const result = proposal.state === 'confirmed'
          ? projectConfirmedRelationState(
              status && { current_rev: status.currentRev, retracted_rev: status.retractedRev },
              edgeId, stableId('accept-knowledge-edge', id),
            )
          : undefined;
        const decision = { proposalId: proposal.id, status: proposal.state, ...(result ? { result } : {}) };
        const description = proposal.state === 'pending'
          ? await pendingDescription(tx, edge)
          : await readKnowledgeSources(tx, edge, ownerAccess).catch((e: unknown) =>
              proposal.state === 'confirmed' && unavailableBasis(e) ? undefined : Promise.reject(e),
            );
        if (!description) return proposal.state === 'pending' ? { proposalId: proposal.id, status: 'expired' as const } : decision;
        return {
          ...decision, kind: edge.kind, scope: edge.scope, from: description.from.sourceRef, to: description.to.sourceRef,
          fromTitle: description.from.title, toTitle: description.to.title, sources: description.sources,
          ...(edge.variant ? { variant: edge.variant } : {}),
        };
      }).catch(translate),
    async accept(id: string) {
      const [proposalId, key] = [commandId(id), acceptKey(id)];
      const receipt = await handle.decideProposal(
        { ...host.scope, id: key, type: createKnowledgeEdgeCommand, purpose, proposalId, selection: 'accept' },
        async (tx, input) => ((await pendingDescription(tx, parseEdgeWrite(input).edge)) ? (input as Json) : null),
      ).catch(translate);
      const written = receipt.wrote[0];
      return written
        ? {
            status: 'saved', proposalId, commandId: key, ref: buildSavedEdgeRef(written.id, written.rev),
            rev: written.rev, undo_token: key,
          }
        : { status: 'expired' as const, proposalId };
    },
    async reject(id: string) {
      const proposalId = commandId(id);
      await handle.decideProposal(
        {
          ...host.scope, id: commandId(stableId('reject-knowledge-edge', id)), type: createKnowledgeEdgeCommand,
          purpose, proposalId, selection: 'reject',
        },
        async () => null,
      ).catch(translate);
      return { status: 'rejected' as const, proposalId };
    },
    async undo(id: string, input: Record<string, unknown>) {
      const token = input.undo_token;
      if (!isSourceFactId(token)) throw new RequestError(400, '没能确认要撤回的改动，请刷新后重试。');
      const born = isSourceFactId(id)
        ? await host.snapshot(tx => readFactCommandBirth(tx, factId(id), {
            rev: 1, commandId: commandId(token), factType: knowledgeEdgeType,
            commandTypes: [createVerifiedKnowledgeEdgeCommand, createKnowledgeEdgeCommand],
          }))
        : undefined;
      const cmdInput = born?.commandInput as { input?: Record<string, unknown> } | undefined;
      if (!born || !(born.commandType === createVerifiedKnowledgeEdgeCommand
        ? born.author === 'companion' : Boolean(cmdInput?.input && 'proposalId' in cmdInput.input))) {
        throw new RequestError(404, '找不到可撤回的知识边。');
      }
      const written = (await host.runCommand(handle, {
        id: commandId(stableId('withdraw-knowledge-edge', token)),
        type: withdrawKnowledgeEdgeCommand, purpose: 'storage', input: { id, expectedRev: born.rev },
      }).catch(translate)).wrote[0]!;
      return { status: 'withdrawn', ref: { id: written.id, rev: written.rev } };
    },
  };
}
