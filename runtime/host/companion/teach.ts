import { TeachingError } from '@mangekyo/executor-llm-transport';
import { turnTask } from '@mangekyo/executor-llm-transport/routes';
import classroomDeclaration from '@mangekyo/module-activity/facts/classroom';
import type { StudyMethodPlanInstance } from '@mangekyo/module-content/views/study-method-template';
import { embedTextsLocal } from '../../../executors/memory-engine/embedding-client.ts';
import { recordMemoryUtilization, recordTeachingMemoryUse } from '../../../executors/memory-engine/utilization.ts';
import { executeCompanionTurn } from '../../../executors/teaching/skills/companion-skill.ts';
import { runIntroTeachingTurn } from '../../../executors/teaching/skills/intro-diagnostic-skill.ts';
import { shouldActivateConceptualSurgery, type ConceptualSurgeryInput } from '../../../executors/teaching/teaching-skills.ts';
import {
  companionForegroundSummary, createTurnProgressHandler, prepareTeachingTurn, type HistoryReply,
} from '../../../executors/teaching/turn-context.ts';
import { createTeachingModelEffect } from '../../../executors/teaching/turn-effect.ts';
import { ChangedEvidence, classifyTeachingFailure, terminalRecoveryFailure } from '../../../executors/teaching/turn-errors.ts';
import { createTurnWitnessLedger } from '../../../executors/teaching/turn-witness.ts';
import { canonicalJsonString } from '../../../kernel/src/commands/canonical.ts';
import { manifestFactInputs } from '../../../kernel/src/derivations/revalidate.ts';
import { storeSettledValue } from '../../../kernel/src/derivations/settled-value.ts';
import {
  derivationId, factId, isFactReadDenied, isFactUnavailable, learnerId, LifecycleError, listEffectLabels, listFactIds,
  parseManifest, readCurrentFactValues, readDerivationSlot, readEffectiveDerivation, readFactOrigin,
  recipientId as makeRecipientId, revalidateManifest, stableId, turnOnlyPurpose, type Db, type DbTransaction,
  type ExternalSourceCheck, type ExternalSourceRecipient, type FactId, type Json, type Manifest, type ReadTransaction,
  type StudyMethodTemplateWire, type Tick,
} from '../../../kernel/src/host-api.ts';
import { recordLocalRead } from '../../../kernel/src/work/effects.ts';
import { failWork, finishWork, readReadyWork, readWork, runEffect, type WorkRef } from '../../../kernel/src/work/index.ts';
import { bindSessionPayloadSources } from '../../../kernel/src/work/payload.ts';
import { classroomReply } from '../../../modules/activity/classroom.ts';
import { buildForegroundDigest } from '../../../modules/activity/foreground-digest.ts';
import { averageSpeed, ridingLesson } from '../../../modules/activity/starter.ts';
import { studyRecord, studyTurn, studyTurnForRouting } from '../../../modules/activity/values.ts';
import { readCarePause } from '../../../modules/companion/care-pause.ts';
import {
  companionPersonaType, effectiveCompanionPersona, isTemporaryFullSupportActive, normalizeCompanionPersona,
} from '../../../modules/companion/persona.ts';
import { turnClaimWitness } from '../../../modules/companion/claim.ts';
import { isModelCompetitionOutput, modelCompetitionType } from '../../../modules/learner/model-competition.ts';
import { isHypothesisBoundaryQuestion } from '../../../modules/learner/curiosity-isolation.ts';
import { executeEditHandoutBlocksTool } from '../classroom-workbook/classroom.ts';
import { readClassroomMountEvidence, type ReadArtifactAssessmentWitness } from '../classroom-workbook/presentation-store.ts';
import { sealedAssessment } from '../classroom-workbook/sealed-practice.ts';
import {
  confirmExternalSourceDispatch, confirmExternalSourceRead, externalSourceSendBasis, savedExternalSourceWitnesses,
  type ExternalSourceHost,
} from '../core/external-source-host.ts';
import { requiresAccountConfirmation, sameRoute, workspaceGrantChecker, workspaceRouteRevision } from '../core/harness.ts';
import {
  confirmedTeachingMethod, intakeIdFor, learningToolsMethod, methodName, modelRecipientId, purpose, slotType, sourceId,
  storageRead, studioHost, studioLearner, teachingRead,
} from '../core/identity.ts';
import { attachmentCurrent } from '../core/reading.ts';
import { failTeachingWorkHost, isTurnCancelled, registerActiveTurn, releaseActiveTurn } from '../core/session-effects.ts';
import { checkProviderAccount, loadSettings } from '../core/settings.ts';
import { readCurrentTeachingFeedback } from '../core/studio-reads.ts';
import { createLearnerContextAssembler } from '../knowledge/learner-context.ts';
import { resolvePacingDecision, type DialoguePacingInput } from '../../../modules/companion/learner-context-assembler.ts';
import {
  companionReplyStartedLabel, companionReplyTrackingLabel, questionReceiptsCurrent, teachingResultAuthority,
} from '../knowledge/source-read.ts';
import { isRadarRetentionSlot, readRetentionBasis, verifyRetentionBases, type RetentionBasis } from '../research/learner-radar.ts';
import {
  isWorkspaceAssessmentSlot, workspaceAssessmentBasis, type WorkspaceAssessmentBasis,
} from '../research/workspace-read.ts';
import { readCurrentLearningObject, type OpenedCurrentLearningObject } from './current-learning-object.ts';
import { jitWitnessesCurrent, prepareFirstTurnJit, studioJitCounter, type StudioJitCounter } from './first-turn-jit.ts';
import { openLearningTools } from './learning-tools.ts';
import { memoryScopeForObject, readMemoryGateway } from './memory-gateway.ts';
import { isMemoryConflict, openTurnMemory } from './memory-management.ts';
import { openClaimFact, teachingMemoryBasis } from './memory-overview.ts';
import { caseId, clearEphemeralScratchDraft, peekEphemeralScratchDraft, readOwnStudyTurn, readTeachingTurn, scheduleSessionTitle, type EphemeralScratchDraft } from './sessions.ts';
import { completeTurnStream, publishSessionActivity, publishSessionDelta, publishTurnProgress } from './stream.ts';
import { openWorkspaceTools, workspaceInput, workspaceProofKey, type WorkspaceWitness } from './workspace-agent.ts';

type MemoryPacket = NonNullable<Awaited<ReturnType<typeof readMemoryGateway>>>;
type Submission = ReturnType<typeof studyTurn>;
type TeachFeedback = {
  readonly action?: string; readonly completion?: 'receipts_only'; readonly studyKit?: unknown;
  readonly writes?: readonly unknown[]; readonly workspaceBasis?: readonly { id: string }[];
  readonly carePause?: unknown; readonly [key: string]: unknown;
};
type CarePausePort = { readonly paused?: ((tx: ReadTransaction) => Promise<boolean>) | undefined };
export type TeachingCraftHostInput = {
  readonly slotKey: string; readonly sessionId: string; readonly classroom: boolean;
  readonly referenceIds: readonly string[]; readonly carePause?: CarePausePort | undefined;
  readonly carePauseId: string; readonly classroomId: string; readonly historyLength: number;
  readonly hasCurrentObject: boolean; readonly hasContextMaterial: boolean;
  readonly hasJitRefusal: boolean; readonly hasJitEvidence: boolean;
  readonly pacing?: DialoguePacingInput | undefined;
};
export type TeachingCraftHostSignals = {
  readonly carePaused?: boolean | undefined; readonly hasActiveRefusal?: boolean | undefined;
  readonly sealedAssessment?: boolean | undefined; readonly coldStartEmpty?: boolean | undefined;
  readonly reentryTriggered?: boolean | undefined; readonly hasCurrentObject?: boolean | undefined;
  readonly historyTurnCount?: number | undefined; readonly studyMethodTemplate?: StudyMethodTemplateWire | undefined;
  readonly hasCompetingModel?: boolean | undefined; readonly conceptualSurgery?: ConceptualSurgeryInput | undefined;
  readonly hasMisconception?: boolean | undefined; readonly hasOldMistake?: boolean | undefined;
  readonly hasBridgeEvidence?: boolean | undefined; readonly wantsExamSpecIntel?: boolean | undefined;
  readonly dialoguePacing?: 'leave_space' | 'stop_grilling_anchor' | 'gentle_probe' | 'free_coexplore' | undefined;
};

const unavailableNames = new Set(['FactNotFoundError', 'FactReadDeniedError', 'FactRevisionNotFoundError']);
const isUnavailable = (error: unknown) =>
  isFactUnavailable(error) ||
  (error instanceof Error && (unavailableNames.has(error.name) || unavailableNames.has(error.constructor?.name ?? '')));
const asObj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asStr = (v: unknown) => (typeof v === 'string' ? v : undefined);

async function activeRefusal(tx: ReadTransaction, jit: boolean, now: number): Promise<boolean> {
  if (jit) return true;
  const ids = await listFactIds(tx, { types: ['companion.claim'] });
  const claims = ids.length ? (await readCurrentFactValues(tx, ids)).map(r => ({ id: r.id, data: asObj(r.value) })) : [];
  return claims.some(({ id, data }) => {
    if (data.category !== 'refusal' || data.authority !== 'directive' || data.action === 'forget') return false;
    if (claims.some(sf => sf.id !== id && asStr(asObj(sf.data.supersedes).id) === id)) return false;
    const validUntil = asStr(data.valid_until);
    if (validUntil !== undefined && (!Number.isFinite(Date.parse(validUntil)) || Date.parse(validUntil) <= now)) return false;
    const reopen = asObj(asObj(data.refusal).reopen_condition);
    if (reopen.kind === 'at') {
      const parsed = asStr(reopen.at) === undefined ? NaN : Date.parse(asStr(reopen.at)!);
      return Number.isFinite(parsed) && parsed > now;
    }
    return true;
  });
}

async function reentry(tx: ReadTransaction, slotKey: string, historyLength: number, now: number): Promise<boolean> {
  if (historyLength > 0) return false;
  const ids = (
    await listFactIds(tx, {
      types: ['activity.workbookAttempt', 'activity.studyRecord', 'activity.retentionPosttestSubmission'],
      order: 'created_desc_id_desc',
    })
  ).filter(id => id !== slotKey);
  if (!ids.length) return false;
  const values = new Map((await readCurrentFactValues(tx, ids)).map(r => [r.id, asStr(asObj(r.value).submittedAt)]));
  const latest = ids
    .map(id => ({ id, at: values.get(id) }))
    .filter((e): e is { id: FactId; at: string } => e.at !== undefined)
    .slice(0, 8)
    .map(e => ({ id: e.id, ms: Date.parse(e.at) }))
    .filter(e => Number.isFinite(e.ms))
    .sort((a, b) => b.ms - a.ms)[0];
  if (!latest || now - latest.ms < 7 * 24 * 60 * 60 * 1000) return false;
  const latestOrigin = await readFactOrigin(tx, latest.id);
  if (!latestOrigin) return false;
  const latestTurns = (await listFactIds(tx, { types: ['activity.studyTurn'], order: 'created_desc_id_desc', limit: 2 })).filter(
    id => id !== slotKey,
  );
  const turnOrigin = latestTurns[0] ? await readFactOrigin(tx, latestTurns[0]) : undefined;
  return !turnOrigin || BigInt(turnOrigin.tick) <= BigInt(latestOrigin.tick);
}

const emptyHistory = async (tx: ReadTransaction, slotKey: string) =>
  !(
    await listFactIds(tx, { types: ['activity.studyTurn', 'activity.workbookAttempt', 'activity.retentionPosttestSubmission'], limit: 2 })
  ).some(id => id !== slotKey);

const toTemplateWire = (plan: StudyMethodPlanInstance): StudyMethodTemplateWire => ({
  templateId: plan.templateId, version: plan.templateVersion, name: plan.templateName, goal: plan.goal, disciplineTags: [],
  steps: plan.steps.map(({ stepId, kind, title, promptHint, observationRequired, blocksSpoiler, maxMinutes }) => ({
    stepId, kind, title, promptHint, observationRequired, blocksSpoiler, ...(maxMinutes === undefined ? {} : { maxMinutes }),
  })),
  observationRequirements: plan.observationRequirements, author: 'co_created',
});

async function classroomTemplate(
  tx: ReadTransaction, classroomId: string, sessionId: string,
): Promise<StudyMethodTemplateWire | undefined> {
  try {
    const fact = await teachingRead(tx).fact(factId(classroomId), { mode: 'following' });
    if (fact.type !== classroomDeclaration.type) return undefined;
    const classroom = classroomDeclaration.schema.parse(fact.value);
    return classroom.sessionId === sessionId && classroom.status === 'active' && classroom.studyMethodPlan
      ? toTemplateWire(classroom.studyMethodPlan)
      : undefined;
  } catch (error) {
    if (isUnavailable(error)) return undefined;
    throw error;
  }
}

async function loadCraftEvidence(tx: ReadTransaction, referenceIds: readonly string[]): Promise<TeachingCraftHostSignals> {
  const ids = [...new Set(referenceIds)].slice(0, 16);
  if (!ids.length) return {};
  const read = teachingRead(tx);
  const open = (id: string) =>
    read.fact(factId(id), { mode: 'following' }).catch(error => (isUnavailable(error) ? undefined : Promise.reject(error)));
  const titleOf = (v: unknown) => asStr(asObj(v).title)?.trim() || asStr(asObj(v).canonicalName)?.trim();
  const facts = (await Promise.all(ids.map(open))).filter((f): f is NonNullable<typeof f> => Boolean(f));
  const conceptIds = new Set<string>(ids.slice(0, 8));
  const titles = new Map<string, string>();
  const out: {
    hasCompetingModel?: true; conceptualSurgery?: ConceptualSurgeryInput; hasMisconception?: true;
    hasOldMistake?: true; hasBridgeEvidence?: true; wantsExamSpecIntel?: true;
  } = {};
  for (const fact of facts) {
    const data = asObj(fact.value);
    if (fact.type === 'companion.mistakeCrystal' && !data.withdrawn) {
      out.hasMisconception = true;
      out.hasOldMistake = true;
      if (typeof data.conceptId === 'string') conceptIds.add(data.conceptId);
    } else if (fact.type === 'companion.memoryAssertion' && data.kind === 'misconception') {
      out.hasMisconception = true;
      const cid = asStr(asObj(data.scope).object);
      if (cid) conceptIds.add(cid);
    } else if (fact.type === 'activity.workbookCorrection') out.hasOldMistake = true;
    else if (fact.type === 'activity.organizerNote') out.hasBridgeEvidence = true;
    else if (fact.type === 'content.examSpec') out.wantsExamSpecIntel = true;
    else if (fact.type === 'content.asset') {
      const title = titleOf(data);
      if (title) titles.set(fact.ref.id, title);
      conceptIds.add(fact.ref.id);
    }
  }
  const ok = (v: Awaited<ReturnType<typeof revalidateManifest>>) => v.kind === 'valid' && v.freshness === 'current';
  let best: { conceptId: string; competition: ConceptualSurgeryInput['competition']; score: number } | undefined;
  for (const cid of [...conceptIds].slice(0, 8)) {
    const row = await readEffectiveDerivation(tx, { slotType: modelCompetitionType, slotKey: cid, requireCurrent: true });
    if (!row || !isModelCompetitionOutput(row.value) || !shouldActivateConceptualSurgery(row.value)) continue;
    const manifest = parseManifest(row.manifest);
    const verdict = await revalidateManifest(tx, manifest);
    if (!ok(verdict) || (manifest.purpose !== purpose && !ok(await revalidateManifest(tx, manifest, purpose)))) continue;
    const score = Math.max(...row.value.competing_models.map(m => m.log_likelihood_ratio), 0);
    if (!best || score > best.score) best = { conceptId: cid, competition: row.value, score };
  }
  if (best) {
    const conceptTitle = titles.get(best.conceptId) || titleOf((await open(best.conceptId))?.value) || '当前核心概念';
    out.hasCompetingModel = true;
    out.conceptualSurgery = { conceptTitle, competition: best.competition };
  }
  return out;
}

export async function loadTeachingCraft(tx: ReadTransaction, input: TeachingCraftHostInput): Promise<TeachingCraftHostSignals> {
  const now = Date.now();
  const carePaused = input.carePause?.paused
    ? await input.carePause.paused(tx)
    : (await readCarePause(storageRead(tx), factId(input.carePauseId))).active;
  const [sealed, refusal, returned, noHistory, studyMethodTemplate, evidence] = await Promise.all([
    sealedAssessment(tx, input.referenceIds, { includeClassroom: false, filterUlids: false }),
    activeRefusal(tx, input.hasJitRefusal, now),
    carePaused ? false : reentry(tx, input.slotKey, input.historyLength, now),
    emptyHistory(tx, input.slotKey),
    input.classroom ? classroomTemplate(tx, input.classroomId, input.sessionId) : undefined,
    loadCraftEvidence(tx, input.referenceIds),
  ]);
  const coldStart =
    input.historyLength === 0 && !input.hasCurrentObject && !input.hasContextMaterial && !input.hasJitEvidence && noHistory;
  const pacing = input.pacing && !input.classroom ? resolvePacingDecision(input.pacing) : undefined;
  return {
    ...(carePaused ? { carePaused: true } : {}),
    ...(sealed ? { sealedAssessment: true } : {}),
    ...(refusal ? { hasActiveRefusal: true } : {}),
    ...(returned ? { reentryTriggered: true } : {}),
    coldStartEmpty: coldStart, hasCurrentObject: input.hasCurrentObject, historyTurnCount: input.historyLength,
    ...(studyMethodTemplate ? { studyMethodTemplate } : {}),
    ...evidence,
    ...(pacing && pacing.mode !== 'gentle_probe' && pacing.mode !== 'leave_space' ? { dialoguePacing: pacing.mode } : {}),
  };
}

export const hasTeachingModelEffectHost = async (tx: ReadTransaction, slotKey: string) =>
  (await listEffectLabels(tx, 'session', slotKey)).has('teaching-model');

const FRUSTRATION_CUES = ['算了', '好烦', '看不懂', '不想猜了', '脑子转不动了'] as const;
/** Resolves the scalar-only pacing inputs for this turn; never reads draft text, only counts, booleans and the matched cue. */
export function resolveTurnPacingInput(input: {
  readonly answer: string; readonly scratch: EphemeralScratchDraft | undefined; readonly carePaused: boolean; readonly temporaryFullSupport: boolean;
}): DialoguePacingInput {
  const short = input.answer.replace(/\p{Cf}/gu, '').trim();
  const scratch = input.scratch;
  const frustrationCue = short.length <= 40 ? FRUSTRATION_CUES.find(cue => short.includes(cue)) : undefined;
  return {
    autonomyDecision: { safetyFallbackReason: input.carePaused ? 'care_paused' : null, overriddenByLearner: input.temporaryFullSupport },
    microSignals: {
      ...(scratch?.isScratching ? { isScratching: true } : {}),
      ...(scratch?.draftRevisionCount ? { draftRevisionCount: scratch.draftRevisionCount } : {}),
      ...(scratch?.thinkingPauseMs ? { thinkingPauseMs: scratch.thinkingPauseMs } : {}),
      ...(frustrationCue ? { frustrationCue } : {}),
    },
    isCuriosityBoundary: isHypothesisBoundaryQuestion(short),
  };
}

/** Host-side pacing for one companion turn: care-pause guard + the learner's 「今天累了」 window + scalar micro signals. */
async function resolveCompanionPacing(tx: ReadTransaction, submission: Submission, slotKey: string, carePause?: CarePausePort): Promise<DialoguePacingInput> {
  const [carePaused, personaFact] = await Promise.all([
    carePause?.paused ? carePause.paused(tx) : readCarePause(storageRead(tx), factId(stableId('care-pause', studioLearner))).then(p => p.active),
    openClaimFact(tx, factId(stableId('companion-persona', studioLearner)), 'storage').catch(() => undefined),
  ]);
  const persona = effectiveCompanionPersona(
    normalizeCompanionPersona(personaFact?.type === companionPersonaType ? personaFact.value : undefined), new Date().toISOString(),
  );
  return resolveTurnPacingInput({
    answer: submission.answer ?? '', scratch: peekEphemeralScratchDraft(slotKey), carePaused,
    temporaryFullSupport: isTemporaryFullSupportActive(persona, new Date().toISOString()),
  });
}

const failTeaching = (
  db: Db,
  ref: WorkRef,
  job: NonNullable<Awaited<ReturnType<typeof readWork>>>,
  failure: Parameters<typeof failTeachingWorkHost>[4],
) => failTeachingWorkHost((r, fn) => failWork(db, r as WorkRef, fn), completeTurnStream, ref, job, failure);

export async function teach(
  db: Db,
  ref: WorkRef,
  readArtifactAssessmentWitness?: ReadArtifactAssessmentWitness,
  jitCounters: readonly StudioJitCounter[] = [],
  onTurnCompleted?: (tx: DbTransaction, tick: Tick, id: string) => Promise<void>,
  carePause?: { pause: (key: string) => Promise<unknown>; paused?: (tx: ReadTransaction) => Promise<boolean> },
  externalSources?: Pick<ExternalSourceHost, 'readTool'>,
) {
  if (ref.learner !== studioLearner) throw new Error('Unknown teaching scope');
  const job = await readWork(db, ref);
  if (!job) return;
  if (job.slotType !== slotType || ![methodName, confirmedTeachingMethod, learningToolsMethod].includes(job.deriver))
    throw new Error('Unknown teaching method');

  const host = studioHost(db);
  const learner = learnerId(ref.learner);
  const { slotKey } = job;
  let currentObject: OpenedCurrentLearningObject | undefined;
  let jit: Awaited<ReturnType<typeof prepareFirstTurnJit>>;
  let learningMemory: MemoryPacket | undefined;
  let memoryScene: 'companion_turn' | 'classroom_prep' = 'companion_turn';
  let memoryTurn: string | undefined;
  let checkTurnAccount: (() => Promise<boolean>) | undefined;
  let attachmentOrigin: Submission | undefined;
  let turnPurpose = purpose;
  let authorizeWorkspaceRecipient: (() => Promise<void>) | undefined;

  const ledger = createTurnWitnessLedger<WorkspaceWitness, WorkspaceAssessmentBasis, RetentionBasis, MemoryPacket>({
    slotType, toInput: workspaceInput, proofKey: workspaceProofKey, canonicalKey: canonicalJsonString,
  });
  const maySend: ExternalSourceRecipient = () => true;
  const stale = (): never => {
    throw new ChangedEvidence();
  };
  const checkWorkspaceRecipient = async () => (authorizeWorkspaceRecipient ?? stale())();
  const localRead = (
    stepKey: string, label: string, input: Json,
    readFn: (tx: ReadTransaction) => Promise<string>, authorize: (tx: DbTransaction) => Promise<void>,
  ) => recordLocalRead(db, { ...host.scope, ownerKind: 'session', ownerId: slotKey, stepKey, label, input }, readFn, authorize);
  const read = (id: string) =>
    host.snapshot(async tx => {
      const fact = await host.read(tx, purpose).fact(factId(id), { mode: 'following' });
      ledger.trackFact(id, fact);
      return fact.value;
    });
  const priorTurn = (id: string) =>
    host.snapshot(async tx => {
      const fact = await readOwnStudyTurn(tx, id);
      const teaching = fact.purpose.includes(purpose) || fact.purpose.includes('all');
      if (teaching) ledger.trackFact(id, fact);
      return { data: studyTurnForRouting(studyTurn(fact.value)), teaching };
    });

  async function readFeedback(
    tx: ReadTransaction, id: string, check: ExternalSourceCheck, prior?: Submission,
  ): Promise<HistoryReply<WorkspaceWitness> | undefined> {
    const { rows: [row] } = await readCurrentTeachingFeedback<TeachFeedback>(tx, slotType, id);
    if (!row) return;
    const manifest = parseManifest(row.manifest);
    const submission = prior ?? studyTurn((await readTeachingTurn(tx, id)).value);
    const authority = await teachingResultAuthority(tx, id, submission, manifest, workspaceGrantChecker(tx), check, undefined, 'history');
    return authority.state === 'authorized' && authority.memoryBasis
      ? { id: row.id, value: row.value as HistoryReply<WorkspaceWitness>['value'], manifest, memoryBasis: authority.memoryBasis }
      : undefined;
  }

  async function revalidateInputs(tx: ReadTransaction, use: 'publish' | 'dispatch' = 'publish') {
    if ((checkTurnAccount && !(await checkTurnAccount())) || (attachmentOrigin && !(await attachmentCurrent(tx, attachmentOrigin))))
      stale();
    const resources = await externalSourceSendBasis(tx, ledger.externalWitnesses.values(), maySend).catch(stale);
    if (ledger.hasExpiredMemory(new Date().toISOString())) stale();
    if (jit) {
      await checkWorkspaceRecipient();
      if (!(await jitWitnessesCurrent(tx, jit.basis, maySend))) stale();
    }
    if (currentObject || ledger.assessments.size || ledger.retention.size) {
      await checkWorkspaceRecipient();
      for (const { slot } of ledger.assessments.values()) if (!(await workspaceAssessmentBasis(tx, slot, maySend))) stale();
      if (!(await verifyRetentionBases(tx, ledger.retention.values(), maySend))) stale();
    }
    const manifest = parseManifest({
      version: 1, learner, purpose: turnPurpose, gatherTick: await host.clock(tx), inputs: [...ledger.inputs.values()],
    });
    const evidence = await teachingMemoryBasis(tx, manifest, slotKey, maySend);
    if (!evidence || !(await questionReceiptsCurrent(tx, slotKey, use))) stale();
    return { manifest, resources, usesRadarTodo: evidence!.usesRadarTodo };
  }

  const validInputs = async (tx: ReadTransaction) => (await revalidateInputs(tx)).manifest;
  const validWorkInputs = async (tx: ReadTransaction, use?: 'publish' | 'dispatch') => {
    if (!(await readReadyWork(tx, ref))) stale();
    return revalidateInputs(tx, use);
  };

  const settle = (feedback: TeachFeedback, optedIn: boolean) =>
    finishWork(db, ref, async (tx, tick) => {
      const manifest = await validInputs(tx);
      const id = derivationId(stableId('feedback', ref.learner, ref.workId, ref.generation));
      const sourceIds = ledger.sourceIdsForDigest(feedback.workspaceBasis);
      const summary = turnPurpose === purpose
        ? companionForegroundSummary(feedback as Parameters<typeof companionForegroundSummary>[0], sourceIds.length)
        : undefined;
      const digest = summary ? buildForegroundDigest(slotKey, manifest.inputs, sourceIds, summary) : undefined;
      await storeSettledValue(
        tx, tick,
        {
          slotType, key: slotKey, id, deriver: job.deriver, scope: {},
          value: (digest ? { ...feedback, foregroundDigest: digest } : feedback) as Json, manifest, kind: 'carry',
        },
        { async onSlotChanged() {} },
      );
      await completeTurnStream(tx, slotKey);
      if (learningMemory) await recordTeachingMemoryUse(tx, memoryScene, slotKey, learningMemory, feedback);
      if (!feedback.carePause && typeof feedback.message === 'string') {
        const items = (jit?.exposedPlaybooks ?? []).map(p => ({ fact: { id: p.ref, rev: p.rev }, feedback: 'used' as const }));
        await recordMemoryUtilization(tx, memoryScene, slotKey, items);
      }
      if (optedIn) await onTurnCompleted?.(tx, tick, slotKey);
    });

  const turnAbort = registerActiveTurn(slotKey);
  const cancelled = () => turnAbort.signal.aborted || isTurnCancelled(slotKey);
  if (cancelled()) {
    releaseActiveTurn(slotKey, turnAbort);
    return;
  }
  try {
    const { turn, submission } = await host.snapshot(async tx => {
      const turn = await readOwnStudyTurn(tx, slotKey);
      const submission = studyTurn(turn.value);
      if (submission.turnOnly) {
        turnPurpose = turnOnlyPurpose(slotKey);
        if (submission.sessionId !== slotKey || submission.parentId || !submission.attachment || !turn.purpose.includes(turnPurpose))
          stale();
        const scoped = host.read(tx, turnPurpose);
        const material = submission.attachment!.id;
        for (const id of [material, intakeIdFor(material)]) ledger.trackFact(id, await scoped.fact(id, { mode: 'following' }));
      } else if (!turn.purpose.includes(purpose) && !turn.purpose.includes('all')) stale();
      return { turn, submission };
    });
    ledger.trackFact(turn.ref.id, turn);
    if (submission.memoryVersion === 1) memoryTurn = slotKey;

    const prepared = await prepareTeachingTurn(
      { submission, deriver: job.deriver, methodName, learningToolsMethod },
      {
        loadPriorTurn: priorTurn, requiresAccountConfirmation, resolveTask: turnTask,
        checkAttachmentCurrent: origin => host.snapshot(tx => attachmentCurrent(tx, origin)),
        loadSettings, workspaceRouteRevision,
      },
    );
    const { original, origin, learningV1, task, settings, checkWorkspaceRoute, authorizeWorkspace, grants, mcpServers } = prepared;
    attachmentOrigin = prepared.attachmentOrigin;
    checkTurnAccount = prepared.checkTurnAccount;
    authorizeWorkspaceRecipient = authorizeWorkspace;
    if (submission.workspaceRevision) maySend.recipientId = makeRecipientId(modelRecipientId(settings, submission.workspaceRevision));

    const onProgress = createTurnProgressHandler({
      learningV1,
      publishProgress: async progress => {
        if (!cancelled()) await publishTurnProgress(db, ref, slotKey, submission.sessionId, progress, validInputs);
      },
      recordReplyStarted: () =>
        localRead('replying', companionReplyStartedLabel, {}, async () => 'possible', async tx => {
          if (!(await readReadyWork(tx, ref))) stale();
        }).then(() => {}),
    });

    let deltaSeq = 0;
    const runModelEffect = createTeachingModelEffect<ReadTransaction, DbTransaction>({
      purpose: turnPurpose, learningV1, settings, submission, grants, ledger,
      recipientId: () => maySend.recipientId, getJit: () => jit, getLearningMemoryContext: () => learningMemory?.context,
      loadSelected: () => host.snapshot(tx => externalSourceSendBasis(tx, ledger.externalWitnesses.values(), maySend)),
      confirmResources: async resources => {
        await confirmExternalSourceDispatch(db, resources as Parameters<typeof confirmExternalSourceDispatch>[1]).catch(stale);
      },
      validWorkInputs, loadSettings: () => loadSettings(task), jitCounterFor: current => studioJitCounter(jitCounters, current),
      checkWorkspaceRoute,
      checkProviderAccount: tx =>
        checkProviderAccount(tx, { providerId: submission.providerId ?? 'default', accountRevision: submission.accountRevision! }, task),
      runEffect: (request, execute, authorize) =>
        runEffect(db, { learner, ownerKind: 'session', ownerId: slotKey, ...request }, execute, authorize),
      runDispatchTx: fn => host.lockedTx(fn),
      checkFreshEvidence: () => host.snapshot(validInputs).then(() => {}),
      isLifecycleError: error => error instanceof LifecycleError, signal: turnAbort.signal,
      bindSources: async (tx, manifest) => {
        const sources = (await manifestFactInputs(tx, manifest.inputs as Manifest['inputs'])).map(input => input.id);
        if (attachmentOrigin?.attachment?.id) sources.push(attachmentOrigin.attachment.id);
        await bindSessionPayloadSources(tx, ref, sources);
      },
    });

    let feedback: TeachFeedback;
    if (submission.caseId === 'companion' || submission.caseId === 'riding') {
      const authorizeMemory = async (tx: ReadTransaction) => {
        await validWorkInputs(tx);
        await authorizeWorkspace();
      };
      const authorizeLearning = async (tx: ReadTransaction) => {
        await validWorkInputs(tx);
        if (!sameRoute(submission, await loadSettings(task))) stale();
        if (submission.workspaceRevision) await checkWorkspaceRoute();
      };
      let expandedMemoryRegion = false;
      type MemoryGatewayCallArgs = Omit<
        Parameters<typeof readMemoryGateway>[0], 'db' | 'scope' | 'intent' | 'maySend' | 'ownTurn' | 'authorize'
      > & Partial<Pick<Parameters<typeof readMemoryGateway>[0], 'scope' | 'intent'>>;
      const memoryGateway = async (overrides: MemoryGatewayCallArgs, required = true) => {
        if (overrides.expand && expandedMemoryRegion) return undefined;
        if (overrides.expand) expandedMemoryRegion = true;
        const packet = await readMemoryGateway({
          db, scope: memoryScopeForObject(currentObject), intent: 'tutoring', maySend,
          ...(memoryTurn ? { ownTurn: memoryTurn } : {}), authorize: authorizeMemory, ...overrides,
        });
        if (!packet && required) stale();
        if (packet) ledger.trackMemory(packet);
        return packet;
      };

      feedback = await executeCompanionTurn(
        {
          slotKey, slotType, submission, learningV1, ...(memoryTurn ? { memoryTurn } : {}), ledger,
          ...(original.teaching && origin.attachment ? { attachment: origin.attachment } : {}),
          settings, grants, mcpServers, ridingLesson, averageSpeed, onProgress, signal: turnAbort.signal,
          runEffect: runModelEffect,
          embedTexts: async (texts: readonly string[], inputType: 'query' | 'document') =>
            (await embedTextsLocal(texts, { inputType }))?.vectors ?? null,
          onTextDelta: async (delta: string) => {
            if (delta && !cancelled())
              deltaSeq = await publishSessionDelta(db, submission.sessionId, slotKey, deltaSeq, delta).catch(() => deltaSeq + 1);
          },
          onActivity: activity =>
            cancelled() ? undefined : publishSessionActivity(db, submission.sessionId, slotKey, activity).catch(() => {}),
        },
        {
          loadClassroomAdjust: async () => {
            const classroom = submission.classroom!;
            const observed = await confirmExternalSourceRead(db, learner, (tx, check) =>
              Promise.all(
                classroom.evidence.map(async itemRef =>
                  (await readClassroomMountEvidence(tx, submission.sessionId, classroom.evidenceTurn!, itemRef, check)) ?? stale()),
              ),
            );
            return host.snapshot(tx =>
              Promise.all(
                observed.map(async item => {
                  const basis = parseManifest(item.manifest).inputs;
                  const externalWitnesses = await savedExternalSourceWitnesses(tx, basis);
                  const dId =
                    item.assessment && 'derivationId' in item.assessment && typeof item.assessment.derivationId === 'string'
                      ? item.assessment.derivationId
                      : undefined;
                  const slot = dId ? ((await readDerivationSlot(tx, dId)) ?? stale()) : undefined;
                  return {
                    ...item, basis, externalWitnesses,
                    ...(slot && dId ? { assessmentSlot: { slot_type: slot.slotType, slot_key: slot.slotKey, derivationId: dId } } : {}),
                  };
                }),
              ),
            );
          },
          getJitCounter: () => studioJitCounter(jitCounters, settings),
          prepareJit: async counter => {
            jit = await prepareFirstTurnJit(db, learner, slotKey, submission, settings, counter, { maySend, authorize: authorizeMemory });
            currentObject = jit?.current;
            return jit;
          },
          loadCurrentObject: async () => {
            await authorizeWorkspace();
            currentObject = await host.snapshot(tx => readCurrentLearningObject(tx, submission.currentObject!, maySend));
            currentObject?.basis.forEach(ledger.trackExternal);
            return currentObject;
          },
          loadPreference: async () => undefined,
          loadLearningMemory: async () => {
            const labels = await host.snapshot(tx => listEffectLabels(tx, 'session', slotKey));
            // Skip redundant full-graph + embedding + local-read when first-turn JIT suppresses learningMemory from prompt.
            if (((jit && learningV1) || labels.has('teaching-model')) && !labels.has('local:learning-memory')) return undefined;
            memoryScene = submission.classroom?.mode === 'start' ? 'classroom_prep' : 'companion_turn';
            learningMemory = await memoryGateway({
              maxBytes: 8192, scene: memoryScene, retrievalQuery: submission.answer ?? '',
              retrievalAnchors: currentObject?.basis.filter(r => r.type === 'content.asset').map(r => r.id) ?? [],
              owner: { kind: 'session', id: slotKey, step: 'memory' },
            });
            return learningMemory;
          },
          assembleContext: async () => {
            const assembled = await host.snapshot(async tx =>
              createLearnerContextAssembler(tx, await resolveCompanionPacing(tx, submission, slotKey, carePause)).assemble({
                surface: submission.classroom
                  ? submission.classroom.mode === 'start' ? 'classroom_start' : submission.classroom.mode === 'adjust' ? 'classroom_adjust' : 'classroom_advance'
                  : 'copilot',
                privacyProfile: submission.turnOnly ? 'turn_only' : 'standard', purposeMask: [purpose],
                ...(submission.answer ? { query: submission.answer } : {}),
                ...(submission.currentObject ? { currentObject: { id: submission.currentObject.id, rev: submission.currentObject.rev, kind: submission.currentObject.kind ?? 'object' } } : {}),
                recipientCheck: async fact => maySend(fact), now: new Date().toISOString(),
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
              }),
            );
            const scratch = peekEphemeralScratchDraft(slotKey);
            if (!scratch || scratch.strokeCount === 0 || submission.classroom) return assembled;
            const scope = [
              `位置=${scratch.title}`, `区域=${scratch.cropMode === 'lasso' ? '套索局部' : '有效墨迹'}`, `笔数=${scratch.strokeCount}`,
              ...(scratch.questionId ? [`questionId=${scratch.questionId}`] : []), ...(scratch.blockId ? [`blockId=${scratch.blockId}`] : []),
            ].join('；');
            const renderedText = `临时手写草稿当步答疑上下文（${scope}）：仅围绕当前卡步提供非剧透启发引导，绝不给出完整解答或最终答案，不判分、不阻塞继续做题；临时草稿未沉淀入原件库。`;
            return {
              ...assembled,
              blocks: [...assembled.blocks, {
                id: 'B4', cache: 'dynamic', provenance: 'turn_confirmed', renderedText, estimatedTokens: 80,
                items: [{ text: renderedText, sourceLabel: 'temporary-pen-scratch', surfacesVisible: ['copilot'] }],
              }],
            };
          },
          loadTeachingCraft: async context =>
            host.snapshot(async tx =>
              loadTeachingCraft(tx, {
                ...context, slotKey, sessionId: submission.sessionId, classroom: Boolean(submission.classroom), carePause,
                carePauseId: factId(stableId('care-pause', studioLearner)),
                classroomId: factId(stableId('classroom', submission.sessionId)),
                pacing: await resolveCompanionPacing(tx, submission, slotKey, carePause),
                referenceIds: [
                  ...new Set(
                    [
                      submission.currentObject?.id, origin.currentObject?.id, submission.attachment?.id, origin.attachment?.id,
                      ...context.priorReferenceIds, ...(currentObject?.basis.map(w => w.id) ?? []),
                      ...(jit?.basis.map(w => w.id) ?? []), ...(learningMemory?.receipt.basis.map(w => w.id) ?? []),
                    ].filter((id): id is string => Boolean(id)),
                  ),
                ],
              }),
            ),
          expandLearningMemory: (expand, step) =>
            memoryGateway({ maxBytes: 16_384, expand, owner: { kind: 'session', id: slotKey, step: `memory-region:${step}` } }, false),
          withHistoryRead: fn =>
            confirmExternalSourceRead(db, learner, (tx, check) =>
              fn({
                readPriorTurn: async id => {
                  const prior = await readTeachingTurn(tx, id).catch(e =>
                    isFactReadDenied(e) && e.reason === 'purpose' ? undefined : Promise.reject(e),
                  );
                  return prior && { ref: prior.ref, accessEpoch: prior.accessEpoch, data: studyTurn(prior.value) };
                },
                readReply: (id, previous) => readFeedback(tx, id, check, previous),
                savedExternalWitnesses: reply => savedExternalSourceWitnesses(tx, [...reply.manifest.inputs] as Manifest['inputs']),
                readAssessmentBasis: slot => workspaceAssessmentBasis(tx, slot, maySend),
                readRetentionBasis: slot => readRetentionBasis(tx, slot, { callerPurpose: purpose, maySend }),
                confirmExternalSend: async witnesses => {
                  await externalSourceSendBasis(tx, witnesses, maySend, check);
                },
              }),
            ),
          isAssessmentSlot: isWorkspaceAssessmentSlot, isRetentionSlot: isRadarRetentionSlot, proofKey: workspaceProofKey,
          readToolContract: (stepKey, tool, version) =>
            localRead(stepKey, 'local:tool-contract', { tool },
              async tx => ((await hasTeachingModelEffectHost(tx, slotKey)) ? 'legacy' : version), authorizeMemory),
          openWorkspace: ({ prior, beliefTools, jitBasis, learningMemoryBasis }) =>
            openWorkspaceTools({
              db, turn: slotKey, presentationManifest: validInputs, readArtifactAssessmentWitness, prior, currentObject,
              maySend, beliefTools, ...(submission.agentVersion === 2 ? { narrowSaves: true } : {}), draftBasis: ledger.draftBasis,
              ...(jitBasis ? { jitBasis } : {}),
              ...(learningV1 ? { learningBasis: () => [...ledger.learningReadBasis.values()] } : {}),
              pageBasis: ledger.pageBasis(slotKey, learningMemoryBasis, jitBasis),
              track: ledger.trackWorkspace, trackAssessment: ledger.trackAssessment,
              trackRetention: ledger.trackRetention, trackDiagnosis: ledger.markWorkspaceDispatch, authorize: authorizeLearning,
            }),
          openTurnMemory: ({ answer, beliefTools, workspace }) =>
            openTurnMemory({
              db, turn: memoryTurn!, answer, source: turnClaimWitness(turn), ...(currentObject ? { currentObject } : {}),
              authorize: authorizeMemory,
              ...(beliefTools ? { belief: { maySend, opened: citation => workspace?.openedBeliefEvidence(citation) ?? false } } : {}),
              retrieve: (query, step) =>
                memoryGateway({
                  intent: 'management', maxBytes: 8192, ...(beliefTools ? { beliefTools } : {}),
                  ...(query ? { query } : {}), owner: { kind: 'session', id: slotKey, step: `retrieve-memory:${step}` },
                }).then(packet => packet!),
            }),
          recordLearningTracking: async () => {
            await localRead('replying', companionReplyTrackingLabel, {},
              async tx => ((await hasTeachingModelEffectHost(tx, slotKey)) ? 'unknown' : 'tracked'), authorizeLearning);
          },
          openLearningTools: ({ workspace, turnMemory, manageBeliefs, methodTemplates }) =>
            openLearningTools({
              db, turn: slotKey, workspace, maySend, manageBeliefs, methodTemplates, authorize: authorizeLearning,
              trackRetention: ledger.trackRetention, ...(externalSources ? { externalSources } : {}),
              track: w => {
                ledger.keepLearningBasis(w);
                ledger.trackWorkspace(w, true);
              },
              authorizeRemote: () =>
                confirmExternalSourceRead(db, learner, async (tx, check) => {
                  await authorizeLearning(tx);
                  await externalSourceSendBasis(tx, ledger.externalWitnesses.values(), maySend, check);
                  return true;
                }).catch(e =>
                  e instanceof ChangedEvidence || e instanceof TeachingError || isFactUnavailable(e) || e instanceof LifecycleError
                    ? false : Promise.reject(e),
                ),
              onDelivered: turnMemory.onDelivered, saveBelief: (args, step) => turnMemory.execute('save_belief', args, step),
              async readContext(intent, step, expand, query) {
                const packet = await memoryGateway(
                  {
                    intent, maxBytes: expand ? 16_384 : 8192, beliefTools: true, ...(expand ? { expand } : {}),
                    ...(query ? { query } : {}), owner: { kind: 'session', id: slotKey, step: `context-v1:${step}` },
                  },
                  false,
                );
                if (!packet) return;
                if (intent === 'management') turnMemory.offerManagement(step, packet);
                packet.receipt.basis.forEach(ledger.keepLearningBasis);
                return packet.bundle;
              },
            }),
          ...(submission.classroom ? { editHandoutBlocks: args => executeEditHandoutBlocksTool(db, submission.sessionId, args) } : {}),
          parseClassroomReply: classroomReply, isMemoryConflict,
        },
      );
    } else {
      const selected = caseId(submission.caseId);
      if (selected !== 'independent' && selected !== 'workedExample') throw new Error('Unknown teaching case');
      feedback = await runIntroTeachingTurn(
        {
          selected, parentId: submission.parentId, answer: submission.answer, settings,
          signal: turnAbort.signal, onProgress, runEffect: runModelEffect,
        },
        {
          loadParentReply: async parent => {
            const prior =
              (await confirmExternalSourceRead(db, learner, async (tx, check) => {
                const reply = await readFeedback(tx, parent, check);
                return (
                  reply && { reply, witnesses: await savedExternalSourceWitnesses(tx, [...reply.manifest.inputs] as Manifest['inputs']) }
                );
              })) ?? stale();
            prior.witnesses.forEach(ledger.trackExternal);
            ledger.trackFeedback(parent, prior.reply);
            return prior.reply.value as unknown as Parameters<typeof runIntroTeachingTurn>[1] extends {
              loadParentReply: (p: string) => Promise<infer R>;
            } ? R : never;
          },
          readEvidenceRecord: async id => {
            const { title, text } = studyRecord(await read(sourceId(selected, id)));
            return { id, title, text };
          },
        },
      );
    }
    if (cancelled()) return;
    const isCrisis = Boolean(feedback.carePause);
    if (isCrisis) await carePause?.pause(slotKey);
    if (cancelled()) return;
    await settle(feedback, submission.allowBackgroundUnderstanding === true && !isCrisis);
    if (
      !submission.parentId && !submission.classroom && !submission.turnOnly && !isCrisis &&
      (submission.caseId === 'companion' || submission.caseId === 'riding') && submission.answer
    ) {
      const firstReply =
        typeof feedback.reply === 'string' ? feedback.reply : typeof feedback.guidance === 'string' ? feedback.guidance : undefined;
      scheduleSessionTitle(db, {
        sessionId: submission.sessionId, question: submission.answer, ...(firstReply ? { reply: firstReply } : {}),
      });
    }
  } catch (error) {
    if (cancelled()) return;
    const failure = classifyTeachingFailure(error);
    if (!failure) throw error;
    await failTeaching(db, ref, job, failure);
  } finally {
    clearEphemeralScratchDraft(slotKey);
    releaseActiveTurn(slotKey, turnAbort);
  }
}

export async function recordTerminalFailure(db: Db, ref: WorkRef) {
  const job = await readWork(db, ref);
  if (job) await failTeaching(db, ref, job, { status: 'failed', message: terminalRecoveryFailure });
}
