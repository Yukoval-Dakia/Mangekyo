import { createPythonDeriverHost, type PythonDeriverHost } from '@mangekyo/python-deriver';
import { learnerMisconceptions, type LearnerMisconceptions } from './misconceptions.ts';
import {
  bindFactMemoryHolds, createCommandReadContext, factId, isFactMemoryHeld, listLiveFactRows,
  readable, readFactCollection, snapshotFactReaders,
  type FactId, type FactSnapshot, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import { parseRefusalClaim } from '@mangekyo/module-companion/views/claim';
import { studioProjectType, type StudioProject } from '@mangekyo/module-content/views/critique-project';
import { isProcessTracePurposeAllowed } from '@mangekyo/module-activity/views/process-trace-asset';
import { surfaceRefusals } from '@mangekyo/module-companion/views/surface-activity';
import { openMountedWorkbookItems, readActivitySubmissionBirth } from '@mangekyo/module-activity/views/evidence-read';
import { planningAssessments } from '@mangekyo/module-activity/views/learning-attempt-read';
import { materialType, storagePurpose, textMaterial } from '@mangekyo/module-activity/views/library-values';
import { allowsPurpose, tryOr } from '@mangekyo/module-activity/views/validation';
import {
  capturedPaperPlanning, collectPendingCorrectionSources, factSubmittedAt, todayCompletion, todayPaper, visibleIntakeRepractice,
} from '@mangekyo/module-activity/views/today-values';
import { studyRecordType, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { workbookAttemptView } from '@mangekyo/module-activity/views/workbook-assessment-values';
import {
  workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, workbookRubricAssessmentType, WorkbookSourceMismatch,
} from '@mangekyo/module-activity/views/workbook-values';
import { workbookStudyReaders } from '@mangekyo/module-activity/views/workbook-study-source';
import { readFrozenWorkbookRecord } from '@mangekyo/module-activity/views/workbook-bank';
import { workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { captureSourceType, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { defaultPaperRunId, paperRun, paperRunType } from '@mangekyo/module-capture/views/paper';
import { intakeDocument, intakeFactType, type IntakeDocument } from '@mangekyo/module-capture/views/intake-document';
import { projectFirstCut, sourceGapCutInputForMaterial } from '@mangekyo/module-content/views/source-gap-cut';
import cognitiveRebuttalFact from '@mangekyo/module-learner/facts/cognitive-rebuttal';
import vocabEncounter from '@mangekyo/module-learner/facts/vocab-encounter';
import { cognitiveRebuttalType } from '@mangekyo/module-learner/views/cognitive-rebuttal-values';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { eventAttributedKcIds } from '@mangekyo/module-learner/views/evidence-slice-v2';
import {
  countStabilizedDripEncounters, projectVocabSchedule, readVocabPracticeWords, readVocabScheduleEvidence,
} from '@mangekyo/module-learner/views/memorize-read';
import { type collectGraphConceptSources, collectSingleConceptFaultWitnesses } from '@mangekyo/module-learner/views/record-flow';
import type { CognitionOutput } from '@mangekyo/module-learner/views/retention';
import {
  readWorkbookAppealGrade, readWorkbookAppealGrades, type WorkbookAppealGrades,
} from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { nextVocabRehearsal } from '@mangekyo/module-learner/views/vocab-rehearsal';
import { projectFaultMicrocardDrips, type FaultMicrocardDripProposal } from '@mangekyo/module-plan/views/asymmetric-recipe';
import type { PostExamAutopsyInput, PostExamReturnReceipt } from '@mangekyo/module-plan/views/campaign-and-micro';
import type { GatherContext, Tick } from '@mangekyo/kernel';
import { collectCompressionInputs, compressionGapDays, selectCompressionMotif } from '@mangekyo/module-plan/views/fire-compression';
import { annotateCompressionMotif, projectGraphAndBankCandidates } from '@mangekyo/module-plan/views/graph-candidates';
import { projectFirstWeekArc, type FirstWeekTrace } from '@mangekyo/module-plan/views/first-week-arc';
import ruleFact from '@mangekyo/module-plan/facts/rule';
import { planRuleType, revokedDripIdsFromRules, type PlanRule } from '@mangekyo/module-plan/views/rules';
import { emptyRollingLoadDay, isLateNightInstant, projectRollingLoadSignal } from '@mangekyo/module-plan/views/rolling-load';
import {
  extractTodaySignalsFromC5, type VerifiedTodaySignalFact,
} from '@mangekyo/module-plan/views/today-c5-signals';
import { collectTrackCompletionFromFact, type tomorrowWarmupDay, type TodayHostView } from '@mangekyo/module-plan/views/today-extras';
import {
  projectFreshMaterialCandidates, projectPendingCorrectionCandidates, type PlanCandidate, type TodayInput,
} from '@mangekyo/module-plan/views/today';
import { projectVocabDeckPractice } from '@mangekyo/module-plan/views/vocab-deck-practice';
import { projectVocabRehearsal } from '@mangekyo/module-plan/views/vocab-rehearsal';
import type { todaySettings } from '../core/activity-requests.ts';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { readSavedWorkbookAssessment, readWorkbookAssessment } from '../core/workbook-assessment-read.ts';
import type { openStudioEndpointHost } from '../core/endpoint-kit.ts';
import { intakeIdFor, purpose } from '../core/identity.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { FLOW_DERIVATION_SLOT_TYPES } from '@mangekyo/module-learner/views/record-flow';
import { loadFlowDirectorySnapshot } from '../core/record-flow.ts';
import { interactiveCheck, interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { createLearnerContextAssembler } from './learner-context.ts';
import { vocabularyMaterials, vocabularyPaperStems, vocabularyReader, vocabularyTexts, vocabularyTitleAllowed } from './source-read.ts';

const candidateFactTypes = [
  materialType, intakeFactType, studyTurnType, workbookPaperType,
  workbookAttemptType, workbookRubricAssessmentType, workbookCorrectionType, studyRecordType, cognitiveRebuttalType,
  interactiveCheckType,
];
const todayFactTypes = [planRuleType, ...candidateFactTypes, captureSourceType];
const isTeaching = (fact: FactSnapshot) => allowsPurpose(fact.purpose, purpose);
async function collectExamReturn(
  read: GatherContext['read'], receipts: PostExamReturnReceipt[], fact: FactSnapshot | undefined,
  teachingAuthorized: boolean, event?: string | null,
) {
  if (!fact) return;
  const materialId = fact.ref.id;
  const captured = fact.type === captureSourceType;
  const src = captured ? tryOr(() => sourceEnvelope(fact.value)) : undefined;
  if (captured && (src?.kind !== 'paper-return' || src.originals.length !== 1 || src.originals[0]?.blobRef !== materialId)) return;
  const returnedAt = src ? src.recordedAt ?? src.occurredAt : event === undefined ? textMaterial(fact.value).savedAt : event;
  if (!returnedAt) return;
  let batch;
  if (src?.paperReturn) {
    const { issuanceId, retryId, page } = src.paperReturn;
    const runId = retryId ?? await defaultPaperRunId(issuanceId);
    const saved = await readable(() => read.fact(runId, { mode: 'following' }));
    const run = saved?.type === paperRunType && tryOr(() => paperRun(saved.value));
    if (!run || run.issuanceId !== issuanceId) return;
    const entry = run.pages.find(p => p.number === page);
    if (!entry || entry.hash !== src.originals[0]?.sha256 || entry.original !== 0 ||
      entry.source.id !== materialId || entry.source.rev > fact.ref.rev) return;
    batch = { runId, page };
  }
  const id = encodeURIComponent(materialId);
  receipts.push({
    materialId, returnedAt, teachingAuthorized, ...batch,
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

export async function planningFlow(tx: ReadTransaction, preloadedHeld?: ReadonlySet<string>) {
  const directHolds = preloadedHeld ?? await listMemoryHolds(tx);
  const { snap: flowSnap } = await loadFlowDirectorySnapshot(tx, {
    purpose: 'storage',
    directory: 'planning',
    includeDerivations: FLOW_DERIVATION_SLOT_TYPES,
    propagateHolds: true,
    excludedIds: directHolds,
    workbookEvidence: 'practice',
  });
  const held = flowSnap.suppressedConceptIds
    ? new Set([...directHolds, ...flowSnap.suppressedConceptIds]) : directHolds;
  return { directHolds, held, flowSnap, causes: learnerMisconceptions(tx, directHolds) };
}

type PlanningFlowSnap = Awaited<ReturnType<typeof planningFlow>>['flowSnap'];

export const teachingConcept = (snap: PlanningFlowSnap, id: string) =>
  allowsPurpose(snap.factsById.get(id)?.purpose ?? [], purpose);

/** 选词只使用今天可推荐的概念标题。首切引用标题时也要核对同一份上游材料。 */
export async function vocabularyConcepts(
  flowSnap: PlanningFlowSnap, sources: ReturnType<typeof collectGraphConceptSources>,
  read: ReturnType<typeof vocabularyReader>, permitted: ReadonlySet<string>, needCut = false,
) {
  const signals = [];
  let titles = '';
  for (const source of sources) {
    const { id, title, masteryLevel, errorStageCount } = source;
    const cut = needCut && (masteryLevel === 'fragile' || masteryLevel === 'developing');
    if (!cut && titles.length >= 2000) continue;
    const fact = flowSnap.factsById.get(id);
    if (!fact || !await vocabularyTitleAllowed(read, fact, permitted)) continue;
    if (titles.length < 2000) titles += (titles ? '\n' : '') + title;
    if (cut) {
      const status = masteryLevel === 'fragile' ? 'weak' as const : 'shaky' as const;
      signals.push({ conceptId: id, label: title, state: 'observed' as const, status,
        ...(errorStageCount > 0 && { mistakeLabel: `${title}错因` }) });
    }
  }
  return { titles: titles.slice(0, 2000), signals };
}

export const assembleTodayC5 = (
  tx: ReadTransaction, at: string, timeZone: string, suppressedConceptIds?: ReadonlySet<string>,
  causes?: LearnerMisconceptions, preloadedHeld?: ReadonlySet<string>,
) =>
  createLearnerContextAssembler(tx, {
    ...(suppressedConceptIds && { suppressedConceptIds }),
    ...(causes && { causes }),
    ...(preloadedHeld && { preloadedHeld }),
  }).assemble({
    surface: 'today', privacyProfile: 'standard', purposeMask: ['teaching'], recipientCheck: async () => true,
    now: at, timeZone,
  });

export async function readTodayC5Signals(
  tx: ReadTransaction, at: string, timeZone: string,
  suppressedConceptIds?: ReadonlySet<string>, causes?: LearnerMisconceptions,
  preloadedHeld?: ReadonlySet<string>,
) {
  const parsedNow = Date.parse(at);
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const [assembled, care, refusals] = await Promise.all([
    assembleTodayC5(tx, at, timeZone, suppressedConceptIds, causes, preloadedHeld),
    readCarePauseStatus(tx, nowMs),
    surfaceRefusals(tx, nowMs),
  ]);
  const blockIds = (blocks: readonly ('B0' | 'B2' | 'B3')[]) => [...new Set(
    assembled.blocks
      .filter(b => blocks.includes(b.id as 'B0' | 'B2' | 'B3'))
      .flatMap(b => b.items.flatMap(item => (item.factId ? [factId(item.factId)] : []))),
  )];
  const b0Ids = blockIds(['B0']);
  const b23Ids = blockIds(['B2', 'B3']);
  const holdRead = b23Ids.length && !preloadedHeld ? bindFactMemoryHolds({}, tx) : undefined;
  const [b0Rows, b23Rows, heldFlags] = await Promise.all([
    b0Ids.length ? listLiveFactRows(tx, { ids: b0Ids }) : Promise.resolve([]),
    b23Ids.length ? listLiveFactRows(tx, { ids: b23Ids, purposes: [purpose] }) : Promise.resolve([]),
    preloadedHeld ? Promise.resolve(b23Ids.map(id => preloadedHeld.has(id)))
      : holdRead ? Promise.all(b23Ids.map(id => isFactMemoryHeld(holdRead, id))) : Promise.resolve([]),
  ]);
  const heldB23 = new Set<string>(suppressedConceptIds ?? []);
  b23Ids.forEach((id, i) => { if (heldFlags[i]) heldB23.add(id); });
  const verifiedById = new Map<string, VerifiedTodaySignalFact>();
  for (const row of b23Rows) {
    if (heldB23.has(row.id)) continue;
    verifiedById.set(row.id, { factId: row.id, rev: row.currentRev, type: row.type, data: row.data });
  }
  for (const row of b0Rows) {
    verifiedById.set(row.id, { factId: row.id, rev: row.currentRev, type: row.type, data: row.data });
  }
  const extracted = extractTodaySignalsFromC5(assembled, [...verifiedById.values()], {
    nowMs, parseRefusal: parseRefusalClaim,
  });
  const baseScope = extracted.refusalScope ?? { targetIds: extracted.refusedTopics, offerings: [], unscoped: false };
  const targetIds = new Set(baseScope.targetIds);
  const offerings = [...baseScope.offerings];
  const offeringKeys = new Set(offerings.map(o => `${o.goal}:${o.intentKey}`));
  let unscoped = baseScope.unscoped;
  for (const row of refusals) {
    if (row.unscoped) unscoped = true;
    for (const id of row.targetIds) targetIds.add(id);
    if (row.offering) {
      const key = `${row.offering.goal}:${row.offering.intentKey}`;
      if (!offeringKeys.has(key)) {
        offeringKeys.add(key);
        offerings.push(row.offering);
      }
    }
  }
  const mergedTargetIds = [...targetIds];
  const signals = {
    ...extracted,
    ...(care.active && !extracted.carePaused ? { carePaused: true } : {}),
    refusedTopics: mergedTargetIds,
    refusalScope: { targetIds: mergedTargetIds, offerings, unscoped },
  };
  return { assembled, signals };
}

type PlanningDay = {
  day: string;
  paused: boolean;
  offline: boolean;
  tomorrowTarget: ReturnType<typeof tomorrowWarmupDay> | null;
};

export function openPlanningDay(
  host: ReturnType<typeof openStudioEndpointHost>, tx: ReadTransaction, flow: Awaited<ReturnType<typeof planningFlow>>,
  restSettings: ReturnType<typeof todaySettings>, { day, paused, offline, tomorrowTarget }: PlanningDay, maySend: () => boolean,
) {
  const { held, directHolds, flowSnap } = flow;
  const { dayOf } = restSettings;
  let lastInterleavedAt: string | undefined;
  let tomorrowCandidates: PlanCandidate[] = [];
  let faultMicrocardDrips: readonly FaultMicrocardDripProposal[] = [];
  const examLosses = new Map<string, PostExamAutopsyInput['losses'][number]>();
  const [rules, returnReceipts, previousCompletions]: [
    { id: string; rev: Revision; data: PlanRule }[], PostExamReturnReceipt[],
    { submittedAt: string; title: string }[],
  ] = [[], [], []];

  const previousDay = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const pendingFacts: FactSnapshot[] = [];
  const correctionSources = new Map<string, Set<string>>();
  const microcards: ReturnType<typeof vocabEncounter.schema.parse>[] = [];
  const weekTraces: FirstWeekTrace[] = [];
  const weekPainPoints: FirstWeekTrace[] = [];
  const weekTraceFactIds = new Map<string, FactId>();
  const [completed, tomorrowCompleted] = [new Set<string | null>(), new Set<string | null>()];
  const materials = new Map<string, FactSnapshot>();
  const paperById = new Map<string, FactSnapshot>();
  const attemptsById = new Map<string, FactSnapshot>();
  const attemptedPapers = new Map<string, { at: number; latest: string | null }>();
  const rollingDays = new Map<string, ReturnType<typeof emptyRollingLoadDay>>();
  const lastCompletedByTrack: Parameters<typeof collectTrackCompletionFromFact>[0] = {};
  let latestActivityAt: string | undefined;
  const firstIntake = new Map<string, IntakeDocument | null>();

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
    if (fact.type === workbookAttemptType) {
      attemptsById.set(fact.ref.id, fact);
      // Include private retries in recency checks so losing access never revives an older grade.
      const { paperId, submittedAt } = workbookAttempt(fact.value);
      const at = Date.parse(submittedAt);
      const previous = attemptedPapers.get(paperId);
      if (!previous || at > previous.at) attemptedPapers.set(paperId, { at, latest: fact.ref.id });
      else if (at === previous.at) previous.latest = null;
    }
    collectTrackCompletionFromFact(lastCompletedByTrack, fact.type, fact.value, dayOf);
    if (!submittedAt || submittedDay !== previousDay) return;
    const title = fact.type === workbookAttemptType
      ? (fact.value as { paper?: { title?: unknown } }).paper?.title : (fact.value as { title?: unknown }).title;
    if (typeof title === 'string' && title.trim()) previousCompletions.push({ submittedAt, title: title.trim() });
  }
  async function indexFacts(read: GatherContext['read']) {
    // 只读快照里的用途是事实与当前修订的交集，封存原件仍可由本人打开。
    const canAnalyze = (id: string) => !held.has(id) && teachingConcept(flowSnap, id);
    const examReturns = new Map<FactId, string | null | undefined>();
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
          break;
        case intakeFactType: {
          const { materialId, examReturn } = fact.value as Pick<IntakeDocument, 'materialId' | 'examReturn'>;
          // 首份交入没有教学授权时，不得改取同材料的后续交入。
          if (!firstIntake.has(materialId)) firstIntake.set(materialId, canAnalyze(id) ? intakeDocument(fact.value) : null);
          if (!offline && examReturn === true && id === intakeIdFor(materialId)) {
            examReturns.set(materialId, (fact.value as IntakeDocument).examReturnedAt);
          }
          break;
        }
        case captureSourceType: {
          await collectExamReturn(read, returnReceipts, fact, canAnalyze(id));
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
    let latestDraftAt: string | undefined;
    let latestVocabDay: string | undefined;
    if (!offline) for await (const fact of readFactCollection(tx, host.read(tx, purpose), [vocabEncounter.type, studioProjectType])) {
      if (isCuriosityIsolated(fact) || held.has(fact.ref.id)) continue;
      if (fact.type === studioProjectType) {
        if (paused || !isProcessTracePurposeAllowed(fact.purpose)) continue;
        // A critique, a grant change and a replay do not change the draft's submission timestamp.
        const draft = (fact.value as StudioProject).drafts?.at(-1)?.createdAt;
        if (draft && Date.parse(draft) <= Date.parse(restSettings.now) && draft > (latestDraftAt ?? '')) latestDraftAt = draft;
        continue;
      }
      const card = tryOr(() => vocabEncounter.schema.parse(fact.value));
      if (!card || (card.conceptId && held.has(card.conceptId)) || (card.deckId && held.has(card.deckId))) continue;
      const { conceptId, signal } = card;
      const at = tryOr(() => new Date(card.createdAt).toISOString());
      if (!at) continue;
      // createdAt is the receipt time. An offline answer belongs to its original study day.
      if (signal.outcome !== 'revealed' && card.day <= day && card.day <= dayOf(at) && card.day > (latestVocabDay ?? ''))
        latestVocabDay = card.day;
      if (!card.dripId) continue;
      const outcome = signal.outcome !== 'correct' ? 'incorrect' : signal.hintUsed ? 'partial' : 'correct';
      microcards.push({ ...card, createdAt: at });
      if (card.day > (lastCompletedByTrack.memory ?? '')) lastCompletedByTrack.memory = card.day;
      const row = rollingDay(dayOf(at));
      if (row) recordRollingAttempt(row, fact, at, restSettings.timeZone);
      const id = fact.ref.id;
      weekTraceFactIds.set(id, id);
      weekTraces.push({
        id, at, title: card.key, ...(conceptId ? { conceptId } : {}), outcome, format: 'practice', purpose: fact.purpose,
      });
    }
    for (const [id, event] of examReturns) {
      await collectExamReturn(read, returnReceipts, materials.get(id), canAnalyze(id) && canAnalyze(intakeIdFor(id)), event);
    }
    return { latestActivityAt, latestDraftAt, latestVocabDay, lastInterleavedAt };
  }

  // 只为本次推荐计算排除项。冻结题面、当前题面、题源关联和有效评分均可能指向被拒概念。
  function refusedWorkbookItems(refused: ReadonlySet<string>) {
    const excluded = new Set<string>();
    if (!refused.size) return excluded;
    for (const fact of pendingFacts) {
      if (fact.type !== workbookAttemptType || directHolds.has(fact.ref.id)) continue;
      const attempt = workbookAttempt(fact.value);
      const paper = paperById.get(attempt.paperId);
      if (!paper || directHolds.has(attempt.paperId)) continue;
      for (const question of [...attempt.paper.questions, ...workbookPaper(paper.value).questions]) {
        const key = `${fact.ref.id}:${question.id}`;
        const source = question.sourceQuestionRef?.id;
        const links = source ? flowSnap.neighborsById.get(source) : undefined;
        const criteria = flowSnap.assessmentsByKey.get(key)?.projectedCriteria;
        if (question.conceptIds?.some(id => refused.has(id)) ||
            links?.some(e => e.direction === 'out' && e.relation === 'targets_concept' && refused.has(e.targetId)) ||
            eventAttributedKcIds({ criteria })?.some(id => refused.has(id))) excluded.add(key);
      }
    }
    return excluded;
  }

  function projectCorrections(pendingCorrections: readonly PlanCandidate[], gatheredRules: PlanRule[], refused: ReadonlySet<string>) {
    const pendingByAttempt = new Map<string, Set<string>>();
    for (const c of pendingCorrections) {
      const corr = c.pendingCorrection;
      if (!corr) continue;
      if (c.open?.kind !== 'activity') continue;
      for (const { attemptId, itemId } of corr.itemAttempts ?? []) {
        const set = pendingByAttempt.get(attemptId) ?? new Set<string>();
        set.add(itemId);
        pendingByAttempt.set(attemptId, set);
        const key = `${attemptId}:${itemId}`;
        const loss = examLosses.get(key);
        if (!loss) continue;
        const href = `/papers/${c.open.id}?${new URLSearchParams({ from: '/today', attempt: attemptId, item: itemId })}`;
        examLosses.set(key, { ...loss, correction: { title: c.title, href } });
      }
    }
    if (pendingByAttempt.size) {
      const stabilized = countStabilizedDripEncounters(microcards);
      faultMicrocardDrips = projectFaultMicrocardDrips(
        collectSingleConceptFaultWitnesses(flowSnap, pendingByAttempt)
          .filter(w => !held.has(w.attemptId) && !held.has(w.conceptId) && !refused.has(w.conceptId)).map(w => ({
            ...w, stabilizedCardCount: stabilized.get(`drip:${w.attemptId}:${w.conceptId}`) ?? 0,
          })),
        { maxDrips: 4, revokedIds: revokedDripIdsFromRules(gatheredRules) },
      );
    }
  }

  async function projectCandidates(
    read: GatherContext['read'], gatheredRules: PlanRule[], snapshotTick: Tick,
    graphSources: ReturnType<typeof collectGraphConceptSources>, hostView: TodayHostView, goal: TodayInput['goal'] | null,
    examSubjects: ReadonlyMap<string, string>, refused: ReadonlySet<string>,
  ) {
    if (paused) return [];
    const refusedItems = refusedWorkbookItems(refused);
    const storageRead = host.read(tx, storagePurpose);
    const appealRead = snapshotFactReaders(tx)(storagePurpose, maySend);
    const appealsByAttempt = new Map<FactSnapshot, WorkbookAppealGrades>();
    const teaching = host.read(tx, purpose);
    const { rows, permitted } = await vocabularyMaterials(tx, held, Date.parse(restSettings.now));
    const vocabulary = vocabularyReader(tx, teaching, permitted);
    const study = workbookStudyReaders(tx, storageRead, vocabulary);
    const [captures, vocab, words, assessments, visibleIntakePapers] = await Promise.all([
      capturedPaperPlanning(pendingFacts, read, held, flowSnap.neighborsById),
      nextVocabRehearsal(tx, vocabulary, day),
      readVocabSchedules(tx, restSettings.now).then(({ schedules }) =>
        readVocabPracticeWords(tx, study, storageRead, study.answer, day, schedules)),
      planningAssessments(tx, held),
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
      const returned = new Map(returnReceipts.filter(r => r.teachingAuthorized).map(r => [r.materialId, Date.parse(r.returnedAt)]));
      for (const fact of attemptsById.values()) {
        if (held.has(fact.ref.id) || !(await canTeachFact(fact))) continue;
        const submittedAt = factSubmittedAt(fact.value);
        const attempt = submittedAt === undefined ? undefined : tryOr(() => workbookAttempt(fact.value));
        if (!attempt || submittedAt === undefined) continue;
        const paper = paperById.get(attempt.paperId);
        if (!paper || held.has(attempt.paperId) || !(await canTeachFact(paper))) continue;
        const questions = attempt.paper.questions;
        const attemptAssessments = assessments.teaching.get(fact.ref.id) ?? [];
        const appeals = await readWorkbookAppealGrades(appealRead, attempt.paperId, fact.ref, questions).catch(() => undefined);
        if (appeals) appealsByAttempt.set(fact, appeals);
        const birth = await readActivitySubmissionBirth(tx, fact.ref, workbookAttemptType).catch(() => undefined);
        const cutoff = birth?.tick ?? snapshotTick;
        const formal = attempt.paperRev !== undefined && questions.some(q => q.kind === 'bank')
          ? await readSavedWorkbookAssessment(
            tx, { id: paper.ref.id, rev: attempt.paperRev }, fact, paper,
          ).catch(() => undefined)
          : undefined;
        const feedback = workbookAttemptView(fact.ref.id, attempt, attemptAssessments, formal?.result, appeals).feedback;
        const materialId = attempt.paper.materialId;
        const received = materialId ? returned.get(materialId) : undefined;
        const returnedPaper = examSubjects.size > 0 && received !== undefined
          && attemptedPapers.get(attempt.paperId)?.latest === fact.ref.id
          && received <= Date.parse(submittedAt) && Date.parse(submittedAt) <= Date.parse(restSettings.now)
          && workbookPaper(paper.value).materialId === materialId && appeals
          && await readable(() => readFrozenWorkbookRecord(teaching, fact).then(() => true)).catch(e =>
            e instanceof WorkbookSourceMismatch ? false : Promise.reject(e));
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
          const errorKey = `${fact.ref.id}:${question.id}`;
          if (refusedItems.has(errorKey)) continue;
          if (question.conceptIds?.some(id => held.has(id)) || flowSnap.suppressedErrorKeys?.has(errorKey) ||
              question.conceptIds?.some(id => flowSnap.suppressedErrorKeys?.has(`${id}:${errorKey}`))) continue;
          const fbResult = feedback.find(item => item.questionId === question.id)?.result;
          const rubricResult = fbResult === 'pending'
            ? attemptAssessments.find(item => item.questionId === question.id)?.verdict
            : undefined;
          const outcome = rubricResult ?? fbResult;
          if (outcome !== 'correct' && outcome !== 'partial' && outcome !== 'incorrect') continue;
          // A graded attachment can have a null text answer. Unanswered and ungraded items were excluded above.
          if (returnedPaper && materialId && outcome !== 'correct' && question.conceptIds?.length &&
              !(question.kind === 'exact' && question.selfCheck)) {
            const linked = new Set(question.conceptIds.map(id => examSubjects.get(id)));
            const [scopeId] = linked;
            const appeal = appeals.get(question.id);
            const verified = !appeal || await readWorkbookAppealGrade(teaching, attempt.paperId, fact.ref, question.id);
            if (linked.size === 1 && scopeId && verified) examLosses.set(errorKey, { materialId, scopeId });
          }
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
            source: { kind: 'workbook', paperId: attempt.paperId, attemptId: fact.ref.id, itemId: question.id },
            id: errorKey,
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
          source: { kind: 'material', materialId: source.id },
          id: `fresh:${source.id}`,
          at: source.savedAt,
          title: source.title,
          outcome: 'incorrect',
          purpose: material.purpose,
          href: `/materials/saved/${source.id}`,
        });
      }
    }
    const { titles, signals: cutSignals } = await vocabularyConcepts(
      flowSnap, graphSources, vocabulary, permitted, captures.freshSources.length > 0,
    );
    const freshSources = captures.freshSources.map(source => {
      const material = materials.get(source.id);
      if (!material || !permitted.has(source.id)) return source;
      const doc = firstIntake.get(source.id);
      if (doc === null) return source;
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
    const texts = vocabularyTexts(rows, permitted);
    let stems = '';
    if (words.length >= 3) for (const fact of paperById.values()) {
      if (stems.length >= 2000) break;
      if (isTeaching(fact)) stems += await vocabularyPaperStems(tx, fact.value, maySend, permitted);
    }
    const contextHits = [texts, stems, titles].map(text => text.slice(0, 2000));
    const vocabRehearsal = projectVocabDeckPractice({ words, contextHits, day }) ?? (vocab && projectVocabRehearsal(vocab));
    const formalResults = new Map<FactSnapshot, NonNullable<Parameters<typeof workbookAttemptView>[3]>>();
    for (const fact of pendingFacts) {
      if (fact.type !== workbookAttemptType || directHolds.has(fact.ref.id)) continue;
      const attempt = workbookAttempt(fact.value);
      const release = attempt.paper.assessmentRelease;
      if (!release || release.releaseRef.id !== attempt.paperId || directHolds.has(attempt.paperId)) continue;
      const view = await readWorkbookAssessment(tx, release, fact.ref, { purpose: storagePurpose, held: directHolds });
      if ('result' in view) formalResults.set(fact, view.result);
    }
    const corrections = await collectPendingCorrectionSources(
      tx, pendingFacts, assessments.personal, storageRead, directHolds, flowSnap.suppressedErrorKeys, flowSnap.suppressedConceptIds,
      appealsByAttempt, refused, formalResults,
    );
    if (offline) for (const row of corrections) {
      const ids = correctionSources.get(row.paperId) ?? new Set<string>();
      for (const id of row.sourceIds) ids.add(id);
      correctionSources.set(row.paperId, ids);
    }
    const pendingCorrections = [...projectPendingCorrectionCandidates(corrections, refusedItems), ...captures.pending];
    if (!offline) projectCorrections(pendingCorrections, gatheredRules, refused);
    const { lastOpenedAt, now } = restSettings;
    const selection = !offline && !paused && lastOpenedAt && hostView.inactiveDays >= compressionGapDays
      ? selectCompressionMotif({ ...collectCompressionInputs(flowSnap, now, graphSources), lastOpenedAt, now, requirePractice: true })
      : null;
    const papers = [...paperById.values()];
    const forDay = (done: ReadonlySet<string | null>, date: string, at: string) => {
      const graphAndBank = projectGraphAndBankCandidates(graphSources, gatheredRules, {
        day: date, ...(date === day && selection && { motifConceptId: selection.motifConceptId }),
      });
      if (offline && goal) for (const candidate of graphAndBank) candidate.goalId = goal.id;
      return projectOrganizerCandidatesForDay(
        papers, done, date, at, freshSources, pendingCorrections,
        date === day ? annotateCompressionMotif(graphAndBank, selection) : graphAndBank, visibleIntakePapers,
      );
    };
    const todayCandidates = forDay(completed, day, restSettings.now);
    if (vocabRehearsal) todayCandidates.push(vocabRehearsal);
    if (tomorrowTarget) tomorrowCandidates = forDay(tomorrowCompleted, tomorrowTarget.day, tomorrowTarget.startsAt);
    return todayCandidates;
  }

  function rollingLoadFor(gatheredRules: readonly PlanRule[], hostView: TodayHostView, params: URLSearchParams) {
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

  function firstWeekArc(graphSources: ReturnType<typeof collectGraphConceptSources>, candidates: readonly PlanCandidate[]) {
    const conceptTitles = new Map(graphSources.filter(s => teachingConcept(flowSnap, s.id)).map(s => [s.id, s.title]));
    // Facts carry logical ticks, not wall-clock creation, so the first real trace anchors Day 1.
    const firstTraceAt = weekTraces.map(trace => trace.at).filter(at => Number.isFinite(Date.parse(at))).sort()[0];
    const firstTraceDay = firstTraceAt ? dayOf(firstTraceAt) : day;
    const accountAgeDays = Math.max(0, Math.round(
      (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${firstTraceDay}T00:00:00Z`)) / 86_400_000,
    ));
    const enrichTrace = ({ conceptId, ...trace }: FirstWeekTrace): FirstWeekTrace => {
      const conceptTitle = conceptId && conceptTitles.get(conceptId);
      if (conceptTitle) return { ...trace, conceptId, conceptTitle };
      // Keep distinct concept identities for the day-seven comparison, even without a readable title.
      return accountAgeDays >= 6 && conceptId ? { ...trace, conceptId } : trace;
    };
    const enrichedTraces = weekTraces.map(enrichTrace);
    const enrichedPain = weekPainPoints.map(enrichTrace);
    const painIds = new Set(enrichedPain.map(trace => trace.id));
    if (offline || paused) return { active: false as const };
    const arc = projectFirstWeekArc({
      accountAgeDays, now: restSettings.now, timeZone: restSettings.timeZone, traces: enrichedTraces,
      ...(enrichedPain.length ? { painPoints: [...enrichedPain, ...enrichedTraces.filter(trace => !painIds.has(trace.id))] } : {}),
    });
    if (!arc.active || !arc.day2 || arc.day2.source?.kind !== 'workbook' || !arc.day2.conceptId) return arc;
    const { source, conceptId } = arc.day2;
    const original = attemptsById.get(source.attemptId);
    if (!original) return arc;
    const attempt = workbookAttempt(original.value);
    const priorPrompts = new Set(attempt.paper.questions.map(q => q.prompt.trim()));
    // A linked question count cannot establish what the quick-paper picker will serve.
    const alternatives = candidates.flatMap(({ id, open, state }) => {
      if (state || open?.kind !== 'activity' || id !== `${open.id}@${open.rev}` || attemptedPapers.has(open.id)) return [];
      const fact = paperById.get(open.id);
      if (!fact || held.has(open.id) || !isTeaching(fact) || fact.ref.rev !== open.rev) return [];
      const paper = workbookPaper(fact.value);
      const [item] = paper.questions;
      return paper.questions.length === 1 && item && !item.conceptIds?.some(id => held.has(id)) &&
        item.conceptIds?.some(id => id === conceptId) &&
        !priorPrompts.has(item.prompt.trim()) && Date.parse(paper.savedAt) > Date.parse(attempt.submittedAt) &&
        Date.parse(paper.savedAt) <= Date.parse(restSettings.now) ? [fact.ref] : [];
    });
    if (alternatives.length !== 1) return arc;
    const { id, rev } = alternatives[0]!;
    return { ...arc, day2: { ...arc.day2, nextPaper: { id, rev } } };
  }

  return {
    indexFacts, projectCandidates, correctionSources, rollingLoadFor, firstWeekArc, rules, completed, lastCompletedByTrack, returnReceipts,
    activityDays: () => [...rollingDays.values()].filter(row => row.active).map(row => row.day),
    results: () => ({ tomorrowCandidates, faultMicrocardDrips, previousCompletions, returnReceipts, examLosses: [...examLosses.values()] }),
  };
}
