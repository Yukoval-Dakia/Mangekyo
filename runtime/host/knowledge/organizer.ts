import { recallStudyCandidates } from '../../../executors/memory-engine/retrieve.ts';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../../executors/python-deriver/host.ts';
import { learningToolError } from '../../../executors/teaching/tool-error.ts';
import { openLearningLimit, type WorkspaceWriteReceipt } from '../../../executors/teaching/workspace-tools.ts';
import { readFactCollection, readValueRevisions } from '../../../kernel/src/commands/fact-collection.ts';
import { readCommandProposals, readRecordedCommand } from '../../../kernel/src/commands/handle.ts';
import { gatherSnapshot } from '../../../kernel/src/derivations/gather.ts';
import {
  commandId, createBusScope, factId, FactReadDeniedError, isFactNotFound, isFactReadDenied, isFactUnavailable, listFactsStatus,
  mapKernelError, readable, readFactCommandBirth, stableId, type CommandHooks, type Db, type FactSnapshot, type Json,
  type ReadTransaction, type Revision,
} from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { allAssessments } from '../../../modules/activity/learning-attempt-read.ts';
import { readGoal, readTasks } from '../../../modules/activity/learning-overview.ts';
import { materialType, storagePurpose, textMaterial } from '../../../modules/activity/library-values.ts';
import { organizerNoteType, organizerNoteView, prepareOrganizerNote } from '../../../modules/activity/organizer-values.ts';
import { isSourceFactId, parseLearningReference, type SourceRefV1 } from '../../../modules/activity/source-values.ts';
import {
  capturedPaperPlanning, collectPendingCorrectionSources, factSubmittedAt, todayCompletion, todayPaper, todaySettings,
  visibleIntakeRepractice,
} from '../../../modules/activity/today-values.ts';
import { studyRecordType, studyTurnType, submitOfflinePack } from '../../../modules/activity/values.ts';
import {
  workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, workbookRubricAssessmentType, WorkbookSourceMismatch,
} from '../../../modules/activity/views/workbook-values.ts';
import { readFrozenWorkbookRecord } from '../../../modules/activity/workbook-bank.ts';
import { workbookCorrectionType } from '../../../modules/activity/workbook-correction.ts';
import { captureSourceType, sourceEnvelope } from '../../../modules/capture/source.ts';
import { intakeDocument, intakeFactType } from '../../../modules/capture/views/intake-document.ts';
import {
  createKnowledgeEdgeCommand, createVerifiedKnowledgeEdgeCommand, KnowledgeEdgeBasisError, knowledgeEdgeEvidenceType,
  KnowledgeEdgeEvidenceError, knowledgeEdgeType, knowledgeEndpointKind, knowledgeUseKey, parseEdgeClaim, parseEdgeWrite,
  withdrawKnowledgeEdgeCommand, type KnowledgeEdge,
} from '../../../modules/content/views/knowledge-edge.ts';
import sourceGapCutDeriver from '../../../modules/content/derivers/source-gap-cut.ts';
import { sourceGapCutInputForMaterial } from '../../../modules/content/views/source-gap-cut.ts';
import { buildSavedEdgeRef, projectConfirmedRelationState, resolveOpenedRelationInputs } from '../../../modules/content/workspace-slice.ts';
import { cognitiveRebuttalType } from '../../../modules/learner/cognitive-rebuttal-values.ts';
import { isCuriosityIsolated } from '../../../modules/learner/curiosity-isolation.ts';
import { readVocabPracticeWords, type MemorizeCognitionDerive } from '../../../modules/learner/memorize-read.ts';
import { collectGraphConceptSources, collectSingleConceptFaultWitnesses } from '../../../modules/learner/views/record-flow.ts';
import type { CognitionOutput } from '../../../modules/learner/views/retention.ts';
import {
  completeVocabRehearsal, nextVocabRehearsal, vocabRehearsalForDay, vocabRehearsalRef,
} from '../../../modules/learner/vocab-rehearsal.ts';
import { projectFaultMicrocardDrips, type FaultMicrocardDripProposal } from '../../../modules/plan/asymmetric-recipe.ts';
import { applyCampaignPhaseGate } from '../../../modules/plan/campaign-arc.ts';
import { projectPostExamAutopsy, type PostExamAutopsyInput, type PostExamReturnReceipt } from '../../../modules/plan/campaign-and-micro.ts';
import saveRule from '../../../modules/plan/commands/save-rule.ts';
import setGoalStatus from '../../../modules/plan/commands/set-goal-status.ts';
import { conceptVisualEnhancementFor } from '../../../modules/plan/concept-visual.ts';
import todayDeriver from '../../../modules/plan/derivers/today.ts';
import { deriveExamTaper, stableExamAssetTopics } from '../../../modules/plan/exam-taper.ts';
import type { GoalStatus } from '../../../modules/plan/goal-values.ts';
import {
  buildCommuteAudioBriefing, buildPocketCheatSheetData, parsePocketCardMarks, reconcilePocketCardMarks, renderPocketCheatSheetHtml,
} from '../../../modules/plan/offline-deliverables.ts';
import { openPack } from '../../../modules/plan/offline-pack.ts';
import {
  mergePackCandidatesWithCompletion, parseOfflinePackSubmit, parseOrganizerOpenRev, parseOrganizerTaskInput,
} from '../../../modules/plan/organizer-slice.ts';
import { createOrganizerTask, setOrganizerTaskDone } from '../../../modules/plan/organizer-task-values.ts';
import { planRule, planRuleType, revokedDripIdsFromRules, TomorrowWarmupConflict, type PlanRule } from '../../../modules/plan/rules.ts';
import { applyRoamMode, isRoamModeActive } from '../../../modules/plan/school-copilot.ts';
import { applySchoolPulseRelief } from '../../../modules/plan/school-pulse.ts';
import { extractTodaySignalsFromC5, filterCandidatesByC5Refusals, type TodayC5Signals } from '../../../modules/plan/today-c5-signals.ts';
import {
  applyMicroFilter, buildTodayContinuity, collectTrackCompletionFromFact, projectTodayCopilotExtras, projectTodayTrackAllocation,
  resolveTodayHostView, resolveTomorrowWarmupPreview, tomorrowWarmupDay, type TodayHostView,
} from '../../../modules/plan/views/today-extras.ts';
import {
  projectFreshMaterialCandidates, projectGraphAndBankCandidates, projectPendingCorrectionCandidates, todayDuration, type PlanCandidate,
} from '../../../modules/plan/today.ts';
import { annotateCompressionMotif } from '../../../modules/plan/graph-candidates.ts';
import { collectCompressionInputs, selectCompressionMotif } from '../../../modules/plan/fire-compression.ts';
import { applyTriageToCandidates } from '../../../modules/plan/triage-policy.ts';
import {
  countStabilizedMicrocardsByDrip, parseMicroDrillStudyRecord, type MicroDrillProgressRecord,
} from '../../../modules/plan/views/micro-drill.ts';
import { projectVocabDeckPractice } from '../../../modules/plan/vocab-deck-practice.ts';
import { projectVocabRehearsal } from '../../../modules/plan/vocab-rehearsal.ts';
import { buildSteadyStateNote } from '../../../modules/plan/views/transfer-bridge.ts';
import { retrievalContentOrder, retrieveStudioContext } from '../companion/studio-retrieval.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { WorkspaceWitness } from '../core/context.ts';
import {
  clientRequest, endpointCommand, endpointRequestId, isRequestError, openStudioEndpointHost, RequestError, requestError,
} from '../core/endpoint-kit.ts';
import { parseRequest, purpose, purposeReader, studioHost, studioLearner, studioModule } from '../core/identity.ts';
import { loadRecordFlowSnapshot } from '../core/record-flow.ts';
import { createLearnerContextAssembler } from './learner-context.ts';
import { readKnowledgeSources, type SourceAccess, type WorkspaceSourceRecipient } from './source-read.ts';
import { openStrategicAlignment } from './strategic-alignment.ts';
const validate = <I, V>(parse: (input: I) => V, input: I): V => parseRequest(() => parse(input), '内容格式无效。');
const todayFactTypes = [
  planRuleType, materialType, intakeFactType, studyTurnType, workbookPaperType,
  workbookAttemptType, workbookRubricAssessmentType, workbookCorrectionType, studyRecordType, captureSourceType,
  cognitiveRebuttalType,
];
const isTeaching = (fact: FactSnapshot) => fact.purpose.includes('teaching') || fact.purpose.includes('all');
const tryOr = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

let sharedOrganizerPythonHost: PythonDeriverHost | undefined;
const deriveOrganizerCognition: MemorizeCognitionDerive = async slice => {
  const result = await (sharedOrganizerPythonHost ??= createPythonDeriverHost()).derive('learner/cognition@6.1', slice, {
    priorBundle: 'shipped',
  });
  return result.kind === 'ok' && result.outcome.kind === 'value' ? (result.outcome.value as CognitionOutput) : null;
};

export function translateOrganizerError(error: unknown): Error {
  if (isRequestError(error)) return error as Error;
  if (error instanceof TomorrowWarmupConflict) return requestError(409, error.message);
  if (isFactNotFound(error)) return requestError(400, '链接的材料或要恢复的版本不存在。');
  if (isFactReadDenied(error)) return requestError(403, '这份材料当前无法链接。');
  return mapKernelError<Error>(error, {
    duplicate_command: () => requestError(409, '同一个请求标识已经用于不同内容。'),
    revision_conflict: () => requestError(409, '这条记录已在别处更新。请刷新后再试。'),
    not_found: () => requestError(404, '这条记录不存在。'),
    retracted: () => requestError(409, '这条记录已经撤回。'),
    otherwise: () => (error instanceof Error ? error : new Error('安排保存失败。')),
  });
}
export function projectOrganizerCandidatesForDay<S>(
  papers: readonly FactSnapshot[], completed: ReadonlySet<string | null>, day: string, now: string, freshSources: readonly S[],
  pendingCorrections: ReturnType<typeof projectPendingCorrectionCandidates>,
  graphAndBank: ReturnType<typeof projectGraphAndBankCandidates>,
  todayPaperFn: (fact: FactSnapshot, completed: ReadonlySet<string | null>, day: string) => PlanCandidate | null | undefined,
  freshFn: (sources: readonly S[], now: string) => readonly PlanCandidate[] = projectFreshMaterialCandidates as unknown as (
    sources: readonly S[], now: string,
  ) => readonly PlanCandidate[],
): PlanCandidate[] {
  return [
    ...papers.map(f => todayPaperFn(f, completed, day)).filter((i): i is PlanCandidate => Boolean(i)),
    ...pendingCorrections,
    ...freshFn(freshSources, now),
    ...graphAndBank,
  ];
}

export function openOrganizer(
  db: Db, activity: LoadedModule, plan: LoadedModule, hooks: CommandHooks = createStudioCommandHooks(),
  carePause?: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> },
  noModel?: () => Promise<boolean>, now = () => new Date().toISOString(),
) {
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
  const assembleTodayC5 = (tx: ReadTransaction, at: string, timeZone: string) =>
    createLearnerContextAssembler(tx).assemble({
      surface: 'today', privacyProfile: 'standard', purposeMask: ['teaching'], recipientCheck: async () => true, now: at, timeZone,
    });
  const readPlanRules = async (tx: ReadTransaction) => {
    const out: PlanRule[] = [];
    for await (const fact of readFactCollection(tx, host.read(tx, storagePurpose), [planRuleType])) out.push(planRule(fact.value));
    return out;
  };
  const loadOfflineContext = async (params: URLSearchParams) => {
    const { policy, graphSources, ...offline } = await host.snapshot(async tx => {
      const { dayOf, ...settings } = calendar(params);
      const day = dayOf(settings.now);
      const [signals, flowSnap, rules] = await Promise.all([
        assembleTodayC5(tx, settings.now, settings.timeZone).then(extractTodaySignalsFromC5),
        loadRecordFlowSnapshot(tx), readPlanRules(tx),
      ]);
      const graphSources = collectGraphConceptSources(flowSnap);
      const weakTopics = graphSources.filter(c => c.retrievability === null || c.retrievability < 0.7)
        .sort((a, b) => (a.retrievability ?? 0.5) - (b.retrievability ?? 0.5)).slice(0, 6).map(c => ({ id: c.id, title: c.title }));
      return { day, ...settings, ...signals, weakTopics, policy: deriveExamTaper(rules, day), graphSources };
    });
    if (!policy || policy.stage === 'exam_day') return offline;
    const p = await organizerApi.today(params).catch(() => null);
    const examTaperTopics = {
      pocketTopics: p?.examTaper?.pocketTopics.length ? p.examTaper.pocketTopics : policy.scope.slice(0, 3),
      stableTopics: p?.examTaper?.stableTopics ?? (policy.stage === 'quiet' ? stableExamAssetTopics(policy, graphSources) : []),
    };
    return { ...offline, examTaperTopics };
  };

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
        const [day, rules] = [dayOf(at), await readPlanRules(tx)];
        return {
          policy: deriveExamTaper(rules, day),
          anxious: rules.some(r => r.kind === 'session' && r.condition === 'anxious' && r.date === day && r.expiresAt > at),
        };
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

    today: async (params: URLSearchParams) => {
      const alignment = await strategic.getAlignment(params).catch(() => null);
      return host.snapshot(async tx => {
        const paused = (await carePause?.paused(tx)) === true;
        const { dayOf, ...restSettings } = calendar(params);
        const [durationParam, rawMode] = [params.get('duration'), params.get('mode')];
        const tomorrowTarget = tryOr(() => tomorrowWarmupDay(restSettings.now, restSettings.timeZone)) ?? null;
        let goal: { id: string; rev: number; text: string | null; status: GoalStatus } | null = null;
        let hostView!: TodayHostView;
        let c5Signals!: TodayC5Signals;
        let contextMeta!: {
          readonly digest: string; readonly omissions: readonly unknown[]; readonly activeRefusalCount: number;
          readonly activePreferenceCount: number; readonly totalEstimatedTokens: number;
        };
        let tomorrowCandidates: Parameters<typeof todayDeriver.derive>[0]['candidates'] = [];
        let faultMicrocardDrips: readonly FaultMicrocardDripProposal[] = [];
        let stableExamTopics: readonly string[] = [];
        let steadyNoteConcepts: Parameters<typeof buildSteadyStateNote>[0]['concepts'] = [];
        const [rules, returnReceipts, examCorrections, previousCompletions]: [
          { id: string; rev: Revision; data: PlanRule }[], PostExamReturnReceipt[],
          NonNullable<PostExamAutopsyInput['corrections']>[number][], { submittedAt: string; title: string }[],
        ] = [[], [], [], []];

        const gathered = await gatherSnapshot(
          { ...db, snapshot: (_, fn) => fn(tx) },
          { learner: studioLearner, purpose: storagePurpose },
          ctx =>
            todayDeriver.gather(ctx, async ({ read, snapshotTick }) => {
              const current = await readGoal(tx, access, read);
              if (current.state === 'set' && 'witness' in current)
                goal = { id: current.witness.id, rev: current.witness.rev, text: current.text, status: current.status };
              const day = dayOf(restSettings.now);
              const previousDay = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
              const [papers, pendingFacts, microRecords]: [FactSnapshot[], FactSnapshot[], MicroDrillProgressRecord[]] = [[], [], []];
              const [completed, tomorrowCompleted] = [new Set<string | null>(), new Set<string | null>()];
              const materials = new Map<string, FactSnapshot>();
              const paperById = new Map<string, FactSnapshot>();
              const attemptsById = new Map<string, FactSnapshot>();
              const lastCompletedByTrack: Partial<Record<'memory' | 'fluency' | 'construction' | 'context_input', string>> = {};
              let latestActivityAt: string | undefined;
              let [texts, stems] = ['', ''];

              for await (const fact of readFactCollection(tx, read, todayFactTypes, { pinTypes: [workbookPaperType] })) {
                if (isCuriosityIsolated(fact)) continue;
                if (fact.type === planRuleType) rules.push({ id: fact.ref.id, rev: fact.ref.rev, data: planRule(fact.value) });
                else if (fact.type === workbookPaperType) {
                  papers.push(fact);
                  paperById.set(String(fact.ref.id), fact);
                  if (!paused && stems.length < 2000)
                    stems += ((fact.value as { questions?: readonly { prompt?: unknown }[] }).questions ?? [])
                      .filter((q): q is { prompt: string } => typeof q.prompt === 'string')
                      .map(q => `\n${q.prompt.slice(0, 400)}`).join('');
                } else if (fact.type === workbookAttemptType || fact.type === studyRecordType) {
                  if (fact.type === workbookAttemptType) attemptsById.set(String(fact.ref.id), fact);
                  completed.add(todayCompletion(fact, day, dayOf));
                  const submittedAt = factSubmittedAt(fact.value);
                  if (submittedAt !== undefined) {
                    if (submittedAt > (latestActivityAt ?? '')) latestActivityAt = submittedAt;
                    const title = dayOf(submittedAt) === previousDay
                      ? fact.type === workbookAttemptType
                        ? (fact.value as { paper?: { title?: unknown } }).paper?.title
                        : (fact.value as { title?: unknown }).title
                      : undefined;
                    if (typeof title === 'string' && title.trim()) previousCompletions.push({ submittedAt, title: title.trim() });
                  }
                  if (tomorrowTarget) tomorrowCompleted.add(todayCompletion(fact, tomorrowTarget.day, dayOf));
                  collectTrackCompletionFromFact(lastCompletedByTrack, fact.type, fact.value, dayOf);
                  const parsed = fact.type === studyRecordType && typeof (fact.value as { text?: unknown })?.text === 'string'
                    ? parseMicroDrillStudyRecord((fact.value as { text: string }).text) : null;
                  if (parsed) microRecords.push(parsed);
                } else if (fact.type === materialType) {
                  materials.set(String(fact.ref.id), fact);
                  const matText = !paused && isTeaching(fact) && texts.length < 2000
                    ? tryOr(() => textMaterial(fact.value).text.slice(0, 2000)) : undefined;
                  if (matText !== undefined) texts += `\n${matText}`;
                } else if (fact.type === captureSourceType) {
                  const src = tryOr(() => sourceEnvelope(fact.value));
                  const returnedAt = src?.recordedAt ?? src?.occurredAt;
                  if (
                    src?.kind === 'paper-return' && returnedAt && src.originals.length === 1 &&
                    src.originals[0]?.blobRef === fact.ref.id
                  ) {
                    returnReceipts.push({
                      materialId: fact.ref.id, returnedAt, teachingAuthorized: isTeaching(fact),
                      originalHref: `/api/materials/${encodeURIComponent(fact.ref.id)}/original`,
                    });
                  }
                }
                if (fact.type !== planRuleType && fact.type !== studyRecordType) pendingFacts.push(fact);
              }
              for (const fact of pendingFacts.filter(f => f.type === intakeFactType)) {
                const doc = intakeDocument(fact.value);
                const mat = doc.title.startsWith('【考后封存】') ? materials.get(doc.materialId) : undefined;
                const savedAt = mat && textMaterial(mat.value).savedAt;
                if (mat && savedAt)
                  returnReceipts.push({
                    materialId: doc.materialId, returnedAt: savedAt, teachingAuthorized: isTeaching(fact) && isTeaching(mat),
                    originalHref: `/materials/saved/${encodeURIComponent(doc.materialId)}`,
                  });
              }

              const flowSnap = await loadRecordFlowSnapshot(tx);
              const graphSources = collectGraphConceptSources(flowSnap, goal?.id);
              steadyNoteConcepts = graphSources.map(source => ({
                conceptId: source.id, title: source.title,
                state: source.masteryLevel === 'unknown' ? 'unknown' : 'observed',
                ...(source.masteryLevel === 'solid' ? { condition: 'steady' as const }
                  : source.masteryLevel === 'fragile' ? { condition: 'shaky' as const } : {}),
              }));
              const gatheredRules = rules.map(r => r.data);
              hostView = resolveTodayHostView(
                {
                  now: restSettings.now, timeZone: restSettings.timeZone, day, paused, duration: durationParam,
                  ...(restSettings.mode !== undefined ? { mode: restSettings.mode } : {}),
                  ...(restSettings.lastOpenedAt !== undefined ? { lastOpenedAt: restSettings.lastOpenedAt } : {}),
                  ...(latestActivityAt !== undefined ? { latestActivityAt } : {}),
                },
                gatheredRules,
                goal ? [{ id: goal.id, text: goal.text, status: goal.status }] : [],
                graphSources,
              );

              let todayCandidates: PlanCandidate[] = [];
              if (!paused) {
                const [captures, vocab, words, assessments, visibleIntakePapers] = await Promise.all([
                  capturedPaperPlanning(pendingFacts, read),
                  nextVocabRehearsal(tx, host.read(tx, purpose), day),
                  readVocabPracticeWords(tx, host.read(tx, storagePurpose), day, {
                    derive: deriveOrganizerCognition, asOf: restSettings.now,
                  }),
                  allAssessments(tx),
                  visibleIntakeRepractice(pendingFacts, read),
                ]);
                if (sourceGapCutDeriver.name !== 'content/source-gap-cut') throw new Error('首切推导器接线不一致。');
                const cutSignals = graphSources.flatMap(source => {
                  const status = source.masteryLevel === 'fragile' ? 'weak' as const
                    : source.masteryLevel === 'developing' ? 'shaky' as const : null;
                  return status ? [{ conceptId: source.id, label: source.title, state: 'observed' as const, status,
                    ...(source.errorStageCount > 0 ? { mistakeLabel: `${source.title}错因` } : {}) }] : [];
                });
                const freshSources = await Promise.all(captures.freshSources.map(async source => {
                  const material = materials.get(source.id);
                  if (!material || !isTeaching(material)) return source;
                  const docFact = pendingFacts.find(f => f.type === intakeFactType && intakeDocument(f.value).materialId === source.id);
                  const doc = docFact && isTeaching(docFact) ? intakeDocument(docFact.value) : null;
                  const text = doc?.extraction.text?.trim() || textMaterial(material.value).text;
                  const pages = doc?.extraction.pageExtractions?.filter(page => page.text.trim())
                    .map(page => ({ page: page.page, text: page.text })) ?? [];
                  const questions = doc?.extraction.drafts?.questions ?? [];
                  const outcome = await sourceGapCutDeriver.derive(sourceGapCutInputForMaterial({
                    materialId: source.id, materialRev: material.ref.rev, title: doc?.title ?? source.title,
                    purpose: material.purpose, text, ...(pages.length ? { pages } : {}), questionCount: questions.length,
                    questionChars: questions.reduce((sum, question) => sum + question.stem.length, 0),
                  }, cutSignals));
                  return outcome.kind !== 'value' || outcome.value.status === 'not_applicable' ? source : { ...source, firstCut: outcome.value };
                }));
                const vocabRehearsal = projectVocabDeckPractice({
                  words,
                  contextHits: [texts.slice(0, 2000), stems.slice(0, 2000), graphSources.map(s => s.title).join('\n').slice(0, 2000)],
                  day,
                }) ?? (vocab && projectVocabRehearsal(vocab));
                const pendingCorrections = [
                  ...projectPendingCorrectionCandidates(
                    await collectPendingCorrectionSources(pendingFacts, assessments, host.read(tx, storagePurpose)),
                  ),
                  ...captures.pending,
                ];
                const returnedMaterials = new Set(returnReceipts.filter(r => r.teachingAuthorized).map(r => r.materialId));
                const pendingByAttempt = new Map<string, Set<string>>();
                for (const c of pendingCorrections) {
                  const corr = 'pendingCorrection' in c ? c.pendingCorrection : undefined;
                  if (!corr) continue;
                  const set = pendingByAttempt.get(corr.attemptId) ?? new Set<string>();
                  for (const itemId of corr.itemIds) set.add(itemId);
                  if (set.size) pendingByAttempt.set(corr.attemptId, set);
                  const paper = c.open?.kind === 'activity' ? paperById.get(c.open.id) : undefined;
                  const item = corr.itemIds[0];
                  const materialId = paper && item && isTeaching(paper) ? workbookPaper(paper.value).materialId : undefined;
                  const attempt = materialId && returnedMaterials.has(materialId) ? attemptsById.get(corr.attemptId) : undefined;
                  if (
                    !paper || !item || !materialId || !attempt ||
                    workbookAttempt(attempt.value).paper.materialId !== materialId
                  ) continue;
                  if (
                    await readable(() => readFrozenWorkbookRecord(read, attempt).then(() => true)).catch(e =>
                      e instanceof WorkbookSourceMismatch ? false : Promise.reject(e),
                    )
                  ) {
                    examCorrections.push({
                      materialId, title: c.title,
                      href: `/papers/${paper.ref.id}?${new URLSearchParams({ from: '/today', attempt: corr.attemptId, item })}`,
                    });
                  }
                }
                const taper = deriveExamTaper(gatheredRules, day);
                if (taper?.stage === 'quiet') stableExamTopics = stableExamAssetTopics(taper, graphSources);
                if (pendingByAttempt.size) {
                  const stabilized = countStabilizedMicrocardsByDrip(microRecords);
                  faultMicrocardDrips = projectFaultMicrocardDrips(
                    collectSingleConceptFaultWitnesses(flowSnap, pendingByAttempt).map(w => ({
                      ...w, stabilizedCardCount: stabilized.get(`drip:${w.attemptId}:${w.conceptId}`) ?? 0,
                    })),
                    { maxDrips: 4, revokedIds: revokedDripIdsFromRules(gatheredRules) },
                  );
                }
                const compressionSelection = restSettings.lastOpenedAt
                  ? selectCompressionMotif({
                      ...collectCompressionInputs(
                        [...flowSnap.factsById.values()].map(f => ({ id: f.id, type: f.type, data: f.data })),
                        graphSources.map(s => ({
                          conceptId: s.id, retention: s.retrievability, mastery: s.masteryLevel,
                          due: s.retrievability !== null ? s.retrievability < 0.7 : s.masteryLevel !== 'solid',
                        })),
                      ),
                      lastOpenedAt: restSettings.lastOpenedAt,
                      now: restSettings.now,
                      conceptLabels: Object.fromEntries(graphSources.map(s => [s.id, s.title])),
                    })
                  : null;
                const graphAndBank = [...annotateCompressionMotif(projectGraphAndBankCandidates(graphSources, gatheredRules), compressionSelection)];
                const toPaper = (fact: FactSnapshot, done: ReadonlySet<string | null>, date: string) =>
                  todayPaper(fact, done, date, visibleIntakePapers);
                todayCandidates = projectOrganizerCandidatesForDay(
                  papers, completed, day, restSettings.now, freshSources, pendingCorrections,
                  vocabRehearsal ? [...graphAndBank, vocabRehearsal] : graphAndBank, toPaper,
                );
                if (tomorrowTarget)
                  tomorrowCandidates = projectOrganizerCandidatesForDay(
                    papers, tomorrowCompleted, tomorrowTarget.day, tomorrowTarget.startsAt,
                    freshSources, pendingCorrections, graphAndBank, toPaper,
                  );
              }

              const includeBuiltinPacks = (
                params.get('debugPack') === '1' ||
                process.env.MANGEKYO_DEBUG_OFFLINE_PACK === '1' ||
                (noModel ? await noModel().catch(() => false) : false)
              ) && todayCandidates.length === 0;
              const assembled = await assembleTodayC5(tx, restSettings.now, restSettings.timeZone);
              c5Signals = extractTodaySignalsFromC5(assembled);
              contextMeta = {
                digest: assembled.digest, omissions: assembled.omissions, totalEstimatedTokens: assembled.totalEstimatedTokens,
                activeRefusalCount: assembled.blocks.find(b => b.id === 'B0')?.items.length ?? 0,
                activePreferenceCount: assembled.blocks.find(b => b.id === 'B2')?.items.length ?? 0,
              };
              const roamState = isRoamModeActive(gatheredRules, day, rawMode, c5Signals);
              let candidates = filterCandidatesByC5Refusals(
                applyMicroFilter(
                  [...todayCandidates, ...(includeBuiltinPacks ? mergePackCandidatesWithCompletion(completed, day) : [])],
                  hostView, gatheredRules,
                ),
                c5Signals,
              );
              if (roamState.active) candidates = applyRoamMode(candidates, true, new Set(hostView.lockedActivityIds)).candidates;
              if (alignment) {
                const mapped = candidates.map(c => ({
                  candidate: c, id: c.id, scopeId: c.open?.id ?? c.topic, chapterId: c.topic, kind: c.kind,
                  isNewBlindSpot: c.kind === 'probe' && c.uncertainty?.kind === 'unknown',
                  ...(c.uncertainty?.kind === 'unknown' ? { masteryState: 'unknown' as const } : {}),
                }));
                candidates = applySchoolPulseRelief(
                  applyTriageToCandidates(applyCampaignPhaseGate(mapped, alignment.campaignArc).admitted, alignment.triagePolicy).admitted,
                  alignment.schoolPulse,
                ).kept.map(i => i.candidate);
              }
              const contentOrder = !paused
                ? retrievalContentOrder(
                    candidates,
                    await retrieveStudioContext(
                      tx, { scene: 'today_plan', query: '', anchors: candidates.map(c => c.open?.id ?? c.id), maxHard: 0 },
                      'learner', recallStudyCandidates, undefined, new Date(restSettings.now),
                    ),
                  )
                : undefined;
              return {
                ...restSettings, observedThrough: snapshotTick, ...validate(todayDuration, durationParam),
                ...(goal ? { goal } : {}), rules: gatheredRules, candidates,
                ...(contentOrder?.length ? { contentOrder } : {}), includeBuiltinPacks, lastCompletedByTrack,
                explicitProbeOptIn: params.get('probe') === '1' || params.get('explicitProbeOptIn') === '1',
                reducedPressure: params.get('reducedPressure') === '1',
                c5Signals, roamMode: roamState.active, constraints: { budget_min: null, locks: [], deadlines: [] },
              };
            }),
        );

        if (gathered.plan.kind !== 'input') throw new Error('今天的输入未就绪。');
        const input = gathered.plan.data as Parameters<typeof todayDeriver.derive>[0];
        const outcome = await todayDeriver.derive(input);
        if (outcome.kind !== 'value') throw new Error(outcome.reason);
        const { campaignState, reentryPlan, asymmetricRecipe } = hostView;
        const taper = outcome.value.examTaper;
        return {
          ...outcome.value,
          ...(taper
            ? { examTaper: { ...taper, stableTopics: [...new Set([...stableExamTopics, ...taper.stableTopics])].slice(0, 3) } }
            : {}),
          alternatives: input.candidates.filter(c => outcome.value.shortlist.includes(c.id)),
          rules, goal, observedThrough: input.observedThrough, openedAt: restSettings.now,
          campaignState, reentryPlan: taper ? null : reentryPlan, asymmetricRecipe,
          steadyStateNote: buildSteadyStateNote({
            campaignPhase: alignment?.campaignArc.phase ?? campaignState.phase,
            reentry: reentryPlan?.triggered === true, concepts: steadyNoteConcepts,
          }),
          asymmetricAllocation: projectTodayTrackAllocation(
            asymmetricRecipe, [...outcome.value.protectedItems, ...outcome.value.items.map(i => i.candidate)], outcome.value.budgetMinutes,
          ),
          tomorrowWarmup: resolveTomorrowWarmupPreview(restSettings.now, restSettings.timeZone, paused || Boolean(taper), {
            ...input, candidates: tomorrowCandidates,
          }),
          faultMicrocardDrips: taper ? [] : faultMicrocardDrips,
          continuity: buildTodayContinuity(hostView.inactiveDays, previousCompletions, outcome.value.items[0]?.candidate.title),
          reentry: null,
          postExamAutopsy: paused ? null : projectPostExamAutopsy({
            now: restSettings.now, timeZone: restSettings.timeZone,
            examDates: rules.flatMap(({ id, data }) => (data.kind === 'exam' ? [{ date: data.date, ref: id }] : [])),
            receipts: returnReceipts, corrections: examCorrections,
          }),
          ...projectTodayCopilotExtras({
            now: restSettings.now, timeZone: restSettings.timeZone, day: outcome.value.day, rules: rules.map(r => r.data),
            queryMode: rawMode, c5Signals, protectedItems: outcome.value.protectedItems, items: outcome.value.items,
            schoolPulse: alignment?.schoolPulse ?? null,
          }),
          ...(alignment
            ? {
                campaignArc: alignment.campaignArc, schoolPulse: alignment.schoolPulse,
                stopLossOrder: alignment.capacityLedger.stopLossOrder, alignmentBrief: alignment.alignmentBrief,
              }
            : {}),
          contextMeta,
          ...(paused || c5Signals.carePaused ? { paused: true as const } : {}),
        };
      });
    },

    open: async (params: URLSearchParams) => {
      const [kind, id] = [params.get('kind'), params.get('id') ?? ''];
      if (kind === 'vocab')
        return id === 'session'
          ? { kind: 'vocab', id: 'session', rev: 1, href: '/memorize/session?plan=today&from=/today' }
          : host.snapshot(tx => rehearsal(tx, id, Number(params.get('rev')), params), { lockLearner: true });
      const rev = validate(parseOrganizerOpenRev, params.get('rev'));
      if (kind === 'pack') return { kind, ...validate(() => openPack(id, rev), null) };
      const resolve = (type?: string) =>
        readable(() => bus.resolve([{ id: validate(factId, id), mode: 'following', rev, ...(type ? { type } : {}) }], 'organizer'));
      if (kind === 'material') {
        if ((await resolve(materialType))?.items[0]?.ref.rev === rev)
          return { kind, id, rev, href: `/materials/saved/${encodeURIComponent(id)}` };
        throw requestError(404, '这份材料的冻结版本当前不可打开。');
      }
      if (kind !== 'activity') throw requestError(400, '活动类型无效。');
      if ((await resolve(workbookPaperType))?.items[0]) return { kind, id, rev, href: `/papers/${id}` };
      if ((await resolve())?.items[0]) return { kind, id, rev, href: `/materials/records/${encodeURIComponent(id)}` };
      throw requestError(404, '这份活动的冻结版本当前不可打开。');
    },
    rule: async (input: Record<string, unknown>, wm?: string) => {
      const requestId = clientRequest(input.requestId);
      const parsed = validate(saveRule.schema.parse, { ...input, id: input.id ?? stableId('plan-rule', requestId) });
      return write(saveRule.type, requestId, parsed, wm);
    },
    goal: async (input: Record<string, unknown>, wm?: string) =>
      write(setGoalStatus.type, clientRequest(input.requestId), validate(setGoalStatus.schema.parse, input), wm),
    task: async (input: unknown) => {
      const requestId = clientRequest(input && typeof input === 'object' ? (input as Record<string, unknown>).requestId : undefined);
      const parsed = validate(parseOrganizerTaskInput, input);
      return parsed.kind === 'done'
        ? write(setOrganizerTaskDone, requestId, parsed.commandInput)
        : write(createOrganizerTask, requestId, { id: factId(stableId('organizer-task', requestId)), data: parsed.data });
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
      const command = validate(data => prepareOrganizerNote(data, factId(stableId('organizer-note', requestId))), body);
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
            { requestId: `${reqId.slice(0, 88)}_ack`, title: `口袋卡已稳核销 · ${now().slice(0, 10)}`, markdown: res.ackMarkdown }, wm,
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
      const receipt = await handle({
        actor: 'companion', purpose, id: key,
        type: proof ? createVerifiedKnowledgeEdgeCommand : createKnowledgeEdgeCommand,
        input: { id, purpose, edge, ...(proof ? { verification: proof } : {}) } as unknown as Json,
      });
      if (receipt.state === 'proposed') {
        options.saved(key, { id, rev: 1, title: '知识关系提议', relation: { status: 'proposed', proposalId: key } });
        return { ok: true, status: 'proposed', proposalId: key };
      }
      const written = receipt.wrote[0]!;
      options.saved(key, { id: written.id, rev: written.rev, title: '已核验的知识关系', relation: { status: 'saved', undo_token: key } });
      return { ok: true, status: 'saved', ref: buildSavedEdgeRef(written.id, written.rev), rev: written.rev, undo_token: key };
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
      if (!isSourceFactId(token)) throw new RequestError(400, '撤回凭据无效。');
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
