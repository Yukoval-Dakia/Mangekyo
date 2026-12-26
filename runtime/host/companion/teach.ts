import { collectCalibration, type CalibrationBasis, type ClosureContext } from './metacognitive-evidence.ts';
import { readTurnHints, resolveTurnPacing, type EphemeralScratchDraft } from '../core/dialogue-pacing.ts';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { turnTask } from '@mangekyo/executor-llm-transport/routes';
import classroomDeclaration from '@mangekyo/module-activity/facts/classroom';
import type { StudyMethodPlanInstance } from '@mangekyo/module-content/views/study-method-template';
import { embedTextsLocal } from '@mangekyo/executor-memory-engine/embedding-client';
import { publishRecallUsage } from '../knowledge/memory-utilization.ts';
import { learnerInteraction } from './interactions.ts';
import { executeCompanionTurn, InteractionSuspended } from '@mangekyo/teaching/skills/companion-skill';
import { runIntroTeachingTurn } from '@mangekyo/teaching/intro-diagnostic';
import type { TeachingCraftSignals } from '@mangekyo/teaching/teaching-skills';
import type { SessionCompactionPrewarmer } from '@mangekyo/teaching/session-compaction-cache';
import {
  companionForegroundSummary, createTurnProgressHandler, prepareTeachingTurn, type HistoryReply,
} from '@mangekyo/teaching/turn-context';
import { createTeachingModelEffect } from '@mangekyo/teaching/turn-effect';
import { ChangedEvidence, classifyTeachingFailure, terminalRecoveryFailure } from '@mangekyo/teaching/turn-errors';
import { createTurnWitnessLedger, methodLocator, type TurnContextReceipt } from '@mangekyo/teaching/turn-witness';
import { canonicalJsonString, manifestFactInputs, storeSettledValue } from '@mangekyo/kernel';
import {
  bindSessionPayloadSources, derivationId, factId, failWork, finishWork, isFactReadDenied, isFactUnavailable, learnerId, LifecycleError,
  iterateObjectCatalog, listEffectLabels, listEffectRows, listFactIds, parseManifest, readDerivationSlot,
  readFactOrigin, readObjectCatalog,
  readReadyWork, readTurnStreamEvents, readWork, recordLocalRead, runEffect, type WorkRef,
  recipientId as makeRecipientId, stableId, turnOnlyPurpose, type Db, type DbTransaction,
  type ExternalSourceCheck, type ExternalSourceRecipient, type FactId, type Json, type Manifest, type ReadTransaction,
  type StudyMethodTemplateWire, type Tick,
} from '@mangekyo/kernel/host-api';
import { classroomReply } from '@mangekyo/module-activity/views/classroom-values';
import { memoryScopeForObject } from '@mangekyo/module-activity/views/current-object';
import { buildForegroundDigest } from '@mangekyo/module-activity/views/foreground-digest';
import { shadowObservationType } from '@mangekyo/module-activity/views/shadow-observation-values';
import { studyRecord, studyTurn, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { studyTurnForRouting } from '@mangekyo/module-activity/views/study-values';
import { catchUnavailable, optionalRecord, recordAt, tryOr } from '@mangekyo/module-activity/views/validation';
import { readCarePause } from '@mangekyo/module-companion/views/care-pause';
import { claimType, turnClaimWitness } from '@mangekyo/module-companion/views/claim';
import { executeEditHandoutBlocksTool, readEditableHandoutBaseline } from '../classroom-workbook/classroom.ts';
import { readClassroomFocus } from '../classroom-workbook/classroom-focus.ts';
import { readClassroomMountEvidence, type ReadArtifactAssessmentWitness } from '../classroom-workbook/presentation-store.ts';
import { sealedAssessment } from '../classroom-workbook/sealed-practice.ts';
import {
  confirmExternalSourceDispatch, confirmExternalSourceRead, externalSourceSendBasis, savedExternalSourceWitnesses,
  type ExternalSourceHost,
} from '../core/external-source-host.ts';
import {
  mcpRevision, requiresAccountConfirmation, resolveMcpGrants, sameRoute, workspaceGrantChecker,
  workspaceRouteRevision,
} from '../core/harness.ts';
import {
  confirmedTeachingMethod, intakeIdFor, learningToolsMethod, methodName, modelRecipientId, purpose, slotType, sourceId,
  storageRead, studioHost, studioLearner, teachingRead, toWitness,
} from '../core/identity.ts';
import { listMemoryHolds } from '../core/memory-holds.ts';
import { attachmentCurrent, readOwnStudyTurn, readTeachingTurn } from '../core/reading.ts';
import { grantsPurpose } from '../core/read-support.ts';
import { failTeachingWorkHost, isTurnCancelled, registerActiveTurn, releaseActiveTurn } from '../core/session-effects.ts';
import { checkProviderAccount, loadSettings } from '../core/settings.ts';
import { readCurrentTeachingFeedback } from '@mangekyo/module-companion/views/teaching-feedback';
import { readInterruptedReply } from '../knowledge/session-history.ts';
import {
  createLearnerContextAssembler, jitWitnessesCurrent, prepareFirstTurnJit, recallLearnerMemory, studioJitCounter,
  type MemoryPacket, type StudioJitCounter,
} from '../knowledge/learner-context.ts';
import {
  companionReplyStartedLabel, companionReplyTrackingLabel, questionReceiptsCurrent, teachingResultAuthority,
} from '../knowledge/source-read.ts';
import { isRadarRetentionSlot, readRetentionBasis, verifyRetentionBases, type RetentionBasis } from '../knowledge/learner-radar.ts';
import {
  isWorkspaceAssessmentSlot, workspaceAssessmentBasis, type WorkspaceAssessmentBasis,
} from '../knowledge/workspace-read.ts';
import { readCurrentLearningObject, type OpenedCurrentLearningObject } from '../knowledge/current-learning-object.ts';
import { reopenBlindStrategy } from '../knowledge/organizer.ts';
import { openGraphEvolutionTools } from './graph-evolution.ts';
import { openLearningTools } from './learning-tools.ts';
import { isMemoryConflict, openTurnMemory } from './memory-management.ts';
import { teachingMemoryBasis } from '../knowledge/teaching-memory-basis.ts';
import { caseId, isAgentCase, scheduleSessionTitle } from './sessions.ts';
import { completeTurnStream, publishSessionActivity, publishSessionDelta, publishTurnProgress } from './stream.ts';
import { openWorkspaceTools, workspaceInput, workspaceProofKey, type WorkspaceWitness } from './workspace-agent.ts';

type Submission = ReturnType<typeof studyTurn>;
type TeachFeedback = {
  readonly action?: string; readonly completion?: 'receipts_only';
  readonly writes?: readonly unknown[]; readonly workspaceBasis?: readonly { id: string }[];
  readonly carePause?: unknown; readonly [key: string]: unknown;
};
async function readPaused(tx: ReadTransaction, id: string, port?: { paused?: (tx: ReadTransaction) => Promise<boolean> }) {
  return port?.paused ? port.paused(tx) : (await readCarePause(storageRead(tx), factId(id))).active;
}
export type TeachingCraftHostInput = {
  readonly closure?: ClosureContext;
  readonly evidence?: TeachingCraftSignals;
  readonly slotKey: string; readonly sessionId: string; readonly classroom: boolean;
  readonly referenceIds: readonly string[]; readonly carePaused?: boolean | undefined;
  readonly carePauseId: string; readonly classroomId: string; readonly historyLength: number;
  readonly hasCurrentObject: boolean; readonly hasContextMaterial: boolean;
  readonly hasJitRefusal: boolean; readonly hasJitEvidence: boolean;
};

const unavailableNames = new Set(['FactNotFoundError', 'FactReadDeniedError', 'FactRevisionNotFoundError']);
const isUnavailable = (error: unknown) =>
  isFactUnavailable(error) ||
  (error instanceof Error && (unavailableNames.has(error.name) || unavailableNames.has(error.constructor?.name ?? '')));
const asStr = (v: unknown) => (typeof v === 'string' ? v : undefined);

async function activeRefusal(tx: ReadTransaction, jit: boolean, now: number): Promise<boolean> {
  if (jit) return true;
  const claims = await readObjectCatalog(tx, { types: [claimType] });
  // Legacy refusal records can lack a version. Only a different claim can supersede them.
  const replaced = new Set<string>();
  for (const { id, data } of claims) {
    const previous = asStr(recordAt(data, 'supersedes')?.id);
    if (previous && previous !== id) replaced.add(previous);
  }
  return claims.some(row => {
    const data = optionalRecord(row.data);
    if (data?.category !== 'refusal' || data.authority !== 'directive' || data.action === 'forget' || replaced.has(row.id)) return false;
    const validUntil = asStr(data.valid_until);
    if (validUntil !== undefined && !(Date.parse(validUntil) > now)) return false;
    const reopen = recordAt(data, 'refusal', 'reopen_condition');
    return reopen?.kind !== 'at' || (typeof reopen.at === 'string' && Date.parse(reopen.at) > now);
  });
}

async function reentry(tx: ReadTransaction, slotKey: string, historyLength: number, now: number): Promise<boolean> {
  if (historyLength > 0) return false;
  let latest: { id: FactId; ms: number } | undefined;
  let considered = 0;
  for await (const { id, data } of iterateObjectCatalog(tx, {
    types: ['activity.workbookAttempt', 'activity.studyRecord', 'activity.retentionPosttestSubmission'],
    order: 'created_desc_id_desc',
    pageSize: 16,
  })) {
    const at = asStr(optionalRecord(data)?.submittedAt);
    if (id === slotKey || at === undefined) continue;
    const ms = Date.parse(at);
    if (ms > (latest?.ms ?? -Infinity)) latest = { id, ms };
    if (++considered === 8) break;
  }
  if (!latest || now - latest.ms < 7 * 24 * 60 * 60 * 1000) return false;
  const latestOrigin = await readFactOrigin(tx, latest.id);
  if (!latestOrigin) return false;
  const turns = await listFactIds(tx, { types: [studyTurnType], order: 'created_desc_id_desc', limit: 2 });
  const prior = turns.find(id => id !== slotKey);
  const turnOrigin = prior ? await readFactOrigin(tx, prior) : undefined;
  return !turnOrigin || BigInt(turnOrigin.tick) <= BigInt(latestOrigin.tick);
}

const emptyHistory = async (tx: ReadTransaction, slotKey: string) =>
  !(
    await listFactIds(tx, { types: [studyTurnType, 'activity.workbookAttempt', 'activity.retentionPosttestSubmission'], limit: 2 })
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
  return catchUnavailable(async () => {
    const fact = await teachingRead(tx).fact(factId(classroomId), { mode: 'following' });
    if (fact.type !== classroomDeclaration.type) return undefined;
    const classroom = classroomDeclaration.schema.parse(fact.value);
    return classroom.sessionId === sessionId && classroom.status === 'active' && classroom.studyMethodPlan
      ? toTemplateWire(classroom.studyMethodPlan)
      : undefined;
  }, isUnavailable);
}

export async function loadTeachingCraft(
  tx: ReadTransaction, input: TeachingCraftHostInput, basis: CalibrationBasis[] = [],
): Promise<TeachingCraftSignals> {
  const now = Date.now();
  const carePaused = input.carePaused ?? await readPaused(tx, input.carePauseId);
  const mayStartCold = input.historyLength === 0 && !input.hasCurrentObject && !input.hasContextMaterial && !input.hasJitEvidence;
  const [sealed, refusal, returned, noHistory, studyMethodTemplate] = await Promise.all([
    sealedAssessment(tx, input.referenceIds, { includeClassroom: false, filterUlids: false }),
    activeRefusal(tx, input.hasJitRefusal, now),
    carePaused ? false : reentry(tx, input.slotKey, input.historyLength, now),
    mayStartCold && emptyHistory(tx, input.slotKey),
    input.classroom ? classroomTemplate(tx, input.classroomId, input.sessionId) : undefined,
  ]);
  const calibration = input.closure && !carePaused && !sealed && !refusal && !input.evidence?.independentTransferSolved
    ? await collectCalibration(tx, input.closure) : undefined;
  if (calibration) basis.push(...calibration.basis);
  return {
    ...(!carePaused && !sealed && !refusal && input.evidence),
    ...(calibration?.needed && { epistemicCheckNeeded: true }),
    ...(calibration?.targetConceptState && { targetConceptState: calibration.targetConceptState }),
    ...(calibration?.practice && { practice: calibration.practice }),
    ...(calibration?.recentOutcome && {
      beliefState: 'observed', recentOutcome: calibration.recentOutcome,
      recentIndependentSuccess: calibration.recentOutcome === 'correct',
    }),
    ...(calibration?.recentIndependentSuccess && { recentIndependentSuccess: true }),
    ...(calibration?.independentTransferSolved && { independentTransferSolved: true }),
    ...(carePaused ? { carePaused: true } : {}),
    ...(sealed ? { sealedAssessment: true } : {}),
    ...(refusal ? { hasActiveRefusal: true } : {}),
    ...(returned ? { reentryTriggered: true } : {}),
    coldStartEmpty: noHistory, hasCurrentObject: input.hasCurrentObject, historyTurnCount: input.historyLength,
    ...(studyMethodTemplate ? { studyMethodTemplate } : {}),
  };
}

export const hasTeachingModelEffectHost = async (tx: ReadTransaction, slotKey: string) =>
  (await listEffectLabels(tx, 'session', slotKey)).has('teaching-model');

const failTeaching = (
  db: Db,
  ref: WorkRef,
  job: NonNullable<Awaited<ReturnType<typeof readWork>>>,
  failure: Parameters<typeof failTeachingWorkHost>[4],
  draft?: Parameters<typeof failTeachingWorkHost>[5],
) => failTeachingWorkHost((r, fn) => failWork(db, r as WorkRef, fn), completeTurnStream, ref, job, failure, draft);

function scratchCandidates(scratch?: EphemeralScratchDraft) {
  if (!scratch) return [];
  const scope = [
    `位置=${scratch.title}`, `区域=${scratch.cropMode === 'lasso' ? '套索局部' : '有效墨迹'}`, `笔数=${scratch.strokeCount}`,
    ...(scratch.questionId ? [`questionId=${scratch.questionId}`] : []), ...(scratch.blockId ? [`blockId=${scratch.blockId}`] : []),
  ].join('；');
  return [{
    blockId: 'B4', provenance: 'turn_confirmed', priority: 4, regionMaxTokens: 160, basis: [],
    text: `临时手写草稿当步答疑上下文（${scope}）：仅围绕当前卡步提供非剧透启发引导，绝不给出完整解答或最终答案，不判分、不阻塞继续做题；临时草稿未沉淀入原件库。`,
    sourceLabel: 'temporary-pen-scratch', surfacesVisible: ['copilot'],
  }] as const;
}

function teachingSurface(classroom: Submission['classroom']) {
  if (!classroom) return 'copilot';
  if (classroom.mode === 'start') return 'classroom_start';
  return classroom.mode === 'adjust' ? 'classroom_adjust' : 'classroom_advance';
}

function scheduleFirstReplyTitle(db: Db, submission: Submission, feedback: TeachFeedback) {
  const { parentId, classroom, turnOnly, sessionId, answer } = submission;
  if (parentId || classroom || turnOnly || submission.attachment?.inquiry || !answer) return;
  const reply = asStr(feedback.reply) ?? asStr(feedback.guidance);
  scheduleSessionTitle(db, { sessionId, question: answer, ...(reply && { reply }) });
}

export function createBackgroundCompactionDispatch(params: {
  readonly sessionId: string;
  readonly learnerScope: string;
  readonly prewarmer: SessionCompactionPrewarmer;
  readonly isCancelled: () => boolean;
  readonly authorize: () => Promise<'ok' | 'paused' | 'denied'>;
}): <T>(send: () => Promise<T>) => Promise<T> {
  return async send => {
    if (params.isCancelled()) {
      params.prewarmer.invalidate(params.sessionId, params.learnerScope);
      throw new DOMException('已停止生成。', 'AbortError');
    }
    let verdict: 'ok' | 'paused' | 'denied';
    try {
      verdict = await params.authorize();
    } catch {
      verdict = 'denied';
    }
    if (verdict === 'paused') {
      params.prewarmer.invalidateAll();
      throw new ChangedEvidence();
    }
    if (verdict !== 'ok' || params.isCancelled()) {
      params.prewarmer.invalidate(params.sessionId, params.learnerScope);
      throw new ChangedEvidence();
    }
    return await send();
  };
}

export async function teach(
  db: Db,
  ref: WorkRef,
  readArtifactAssessmentWitness?: ReadArtifactAssessmentWitness,
  jitCounters: readonly StudioJitCounter[] = [],
  onTurnCompleted?: (tx: DbTransaction, tick: Tick, id: string) => Promise<void>,
  carePause?: { pause: (key: string) => Promise<unknown>; paused?: (tx: ReadTransaction) => Promise<boolean> },
  externalSources?: Pick<ExternalSourceHost, 'readTool'>,
  compactionPrewarmer?: SessionCompactionPrewarmer,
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
  let exposures: Parameters<typeof publishRecallUsage>[3] = [];
  // Rendered context is evidence for this reply, never an implicit source for a learner-requested write.
  let contextInputs: readonly ReturnType<typeof workspaceInput>[] = [];
  let checkpointInputs: Manifest['inputs'] = [];
  let answered = false;
  let checkCount = 0;
  let blindRef: string | undefined;
  let visibleDraft = '';
  let usesPersonalRecall = false;
  let memoryScene: 'companion_turn' | 'classroom_prep' = 'companion_turn';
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
  const sessionTurnIds = new Set<string>([slotKey]);
  const priorTurn = (id: string) =>
    host.snapshot(async tx => {
      const fact = await readOwnStudyTurn(tx, id);
      const stored = studyTurn(fact.value);
      const teaching = !stored.turnOnly && grantsPurpose(fact.purpose, purpose);
      if (teaching) {
        ledger.trackFact(id, fact);
        sessionTurnIds.add(id);
      }
      return { data: studyTurnForRouting(stored), teaching };
    });

  async function readFeedback(
    tx: ReadTransaction, id: string, check: ExternalSourceCheck, prior?: Submission,
  ): Promise<HistoryReply<WorkspaceWitness> | undefined> {
    const { rows: [row] } = await readCurrentTeachingFeedback<TeachFeedback>(tx, slotType, id);
    if (!row) return prior && (await readInterruptedReply(tx, id, check) ?? undefined);
    const manifest = parseManifest(row.manifest);
    const submission = prior ?? studyTurn((await readTeachingTurn(tx, id)).value);
    const authority = await teachingResultAuthority(tx, id, submission, manifest, workspaceGrantChecker(tx), check, undefined, 'history');
    return authority.state === 'authorized' && authority.memoryBasis
      ? { id: row.id, value: row.value as HistoryReply<WorkspaceWitness>['value'], manifest, memoryBasis: authority.memoryBasis }
      : undefined;
  }

  async function revalidateInputs(tx: ReadTransaction, use: 'publish' | 'dispatch' = 'publish') {
    if (blindRef && !await reopenBlindStrategy(tx, blindRef, maySend)) stale();
    if ((checkTurnAccount && !(await checkTurnAccount())) || (attachmentOrigin && !(await attachmentCurrent(tx, attachmentOrigin))))
      stale();
    if (usesPersonalRecall && await readPaused(tx, stableId('care-pause', learner), carePause)) stale();
    const resources = await externalSourceSendBasis(tx, ledger.externalWitnesses.values(), maySend).catch(stale);
    if (ledger.hasExpiredMemory(new Date().toISOString())) stale();
    if (authorizeWorkspaceRecipient || jit || currentObject || ledger.assessments.size || ledger.retention.size)
      await checkWorkspaceRecipient();
    if (jit && !(await jitWitnessesCurrent(tx, jit.basis, maySend))) stale();
    if (currentObject || ledger.assessments.size || ledger.retention.size) {
      for (const { slot } of ledger.assessments.values()) if (!(await workspaceAssessmentBasis(tx, slot, maySend))) stale();
      if (!(await verifyRetentionBases(tx, ledger.retention.values(), maySend))) stale();
    }
    const gatherTick = await host.clock(tx);
    const inputs = new Map([...checkpointInputs, ...ledger.inputs.values()].map(input => [canonicalJsonString(input), input]));
    // Citation pins the observed revision. Require it to remain current even when
    // the learner context budget drops the focus witness.
    if (currentObject?.root.type === 'activity.organizerNote') {
      const current = workspaceInput({ ...currentObject.root, mode: 'following' });
      inputs.set(canonicalJsonString(current), current);
    }
    const contextFactIds = new Set<string>(contextInputs.flatMap(input => (input.kind === 'fact' ? [input.id] : [])));
    if (turnPurpose === purpose) {
      for (const input of contextInputs) inputs.set(canonicalJsonString(input), input);
    } else if (contextInputs.length) {
      // The private turn has a distinct purpose. Recheck permitted style and safety context separately.
      const style = parseManifest({ version: 1, learner, purpose, gatherTick, inputs: contextInputs });
      if (!(await teachingMemoryBasis(tx, style, slotKey, maySend))) stale();
    }
    const manifest = parseManifest({ version: 1, learner, purpose: turnPurpose, gatherTick, inputs: [...inputs.values()] });
    const explicitIds = new Set<string>();
    if (currentObject?.root.type === 'activity.workbookAttempt' && !contextFactIds.has(currentObject.root.id)) {
      explicitIds.add(currentObject.root.id);
    }
    for (const id of sessionTurnIds) {
      if (!contextFactIds.has(id)) explicitIds.add(id);
    }
    const evidence = await teachingMemoryBasis(
      tx, manifest, slotKey, maySend, explicitIds.size ? { ids: explicitIds } : undefined,
    );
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
      const summary = turnPurpose === purpose &&
        companionForegroundSummary(feedback as Parameters<typeof companionForegroundSummary>[0], sourceIds.length);
      const digest = summary && buildForegroundDigest(slotKey, manifest.inputs, sourceIds, summary);
      await storeSettledValue(
        tx, tick,
        {
          slotType, key: slotKey, id, deriver: job.deriver, scope: {},
          value: (digest ? { ...feedback, foregroundDigest: digest } : feedback) as Json, manifest, kind: 'carry',
        },
        { async onSlotChanged() {} },
      );
      await completeTurnStream(tx, slotKey);
      if (turnPurpose === purpose && exposures.length && !feedback.carePause && !feedback.completion &&
          typeof feedback.message === 'string' && feedback.message.trim() &&
          !await readPaused(tx, stableId('care-pause', learner), carePause)) {
        await publishRecallUsage(tx, memoryScene, slotKey, exposures, feedback.message);
      }
      if (optedIn) await onTurnCompleted?.(tx, tick, slotKey);
    });

  const turnAbort = registerActiveTurn(slotKey);
  const cancelled = () => turnAbort.signal.aborted || isTurnCancelled(slotKey);
  let activeSessionId: string | undefined;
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
      } else if (!grantsPurpose(turn.purpose, purpose)) stale();
      else {
        // A resumed model sees earlier tool results too. Reauthorize their persisted inputs at dispatch and publish.
        const [stream] = await readTurnStreamEvents(tx, { turnId: slotKey, ifTableMissing: 'empty' });
        if (stream?.manifest) {
          checkpointInputs = parseManifest(stream.manifest).inputs;
          if (checkpointInputs.length) ledger.markWorkspaceDispatch();
          for (const witness of await savedExternalSourceWitnesses(tx, checkpointInputs)) ledger.trackExternal(witness);
          checkCount = (await listFactIds(tx, {
            types: ['activity.interactiveCheck'], purpose, jsonField: ['turnId', slotKey], limit: 2,
          })).length;
          answered = checkCount > 0;
        }
      }
      return { turn, submission };
    });
    activeSessionId = submission.sessionId;
    ledger.trackFact(turn.ref.id, turn);

    const prepared = await prepareTeachingTurn(
      {
        submission, deriver: job.deriver, methodName, learningToolsMethod,
        prewarmer: compactionPrewarmer, learnerScope: learner,
      },
      {
        loadPriorTurn: priorTurn, requiresAccountConfirmation, resolveTask: turnTask,
        checkAttachmentCurrent: origin => host.snapshot(tx => attachmentCurrent(tx, origin)),
        loadSettings, workspaceRouteRevision,
      },
    );
    const { original, origin, learningV1, task, settings, checkWorkspaceRoute, authorizeWorkspace, grants, mcpServers } = prepared;
    attachmentOrigin = prepared.attachmentOrigin;
    if (origin.attachment?.inquiry && !original.teaching) stale();
    checkTurnAccount = prepared.checkTurnAccount;
    if (submission.workspaceRevision) authorizeWorkspaceRecipient = authorizeWorkspace;
    if (submission.workspaceRevision) maySend.recipientId = makeRecipientId(modelRecipientId(settings, submission.workspaceRevision));
    const binding = /^> \[\[blind:([^\]\n]+)\]\]$/m.exec(submission.answer ?? '')?.[1];
    let blindItems;
    if (binding) {
      if (!submission.workspaceRevision || submission.turnOnly || submission.classroom || submission.attachment ||
          submission.currentObject || submission.caseId !== 'companion') stale();
      await authorizeWorkspace();
      const selected = await host.snapshot(tx => reopenBlindStrategy(tx, binding, maySend)) ?? stale();
      blindRef = binding;
      blindItems = selected.pack.items;
      ledger.markWorkspaceDispatch();
      for (const fact of selected.basis) {
        ledger.trackFact(fact.ref.id, fact);
        ledger.trackExternal(toWitness(fact, 'following'));
      }
    }

    const onProgress = createTurnProgressHandler({
      learningV1,
      publishProgress: async progress => {
        if (progress.phase !== 'replying') visibleDraft = '';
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
    const companion = isAgentCase(submission.caseId);
    if (companion) {
      memoryScene = submission.classroom?.mode === 'start' ? 'classroom_prep' : 'companion_turn';
      let craftEvidence: TeachingCraftSignals = {};
      // A retry of a turn started on the packet path must still replay its original input.
      const resuming = answered && checkpointInputs.length > 0;
      const priorContext = learningV1 ? await host.snapshot(tx => listEffectRows(tx, {
        ownerKind: 'session', ownerId: slotKey,
        ...resuming ? { labels: ['local:learning-memory', 'local:agent-context'] } : { stepKey: 'memory', label: 'local:learning-memory' },
      })) : [];
      // A checkpoint can contain a tutoring read even if no personal item made the initial budget.
      usesPersonalRecall ||= priorContext.some(row => row.state === 'done' && optionalRecord(row.input)?.toolRead === true);
      const assembled = learningV1 && !priorContext.some(row => row.stepKey === 'memory');
      const methodShelf = new Map<string, Pick<WorkspaceWitness, 'id' | 'rev' | 'epoch'>>();
      const previous = priorContext.find(row => row.label === 'local:agent-context' && row.state === 'done');
      const bindContext = (receipt: TurnContextReceipt) => {
        methodShelf.clear();
        for (const { id, rev, epoch, type } of receipt.fragments) {
          const locator = type === 'learner.playbook' && methodLocator(receipt.methodRefs, id);
          if (locator) methodShelf.set(locator, { id, rev, epoch });
        }
        contextInputs = receipt.refs.map(workspaceInput);
        usesPersonalRecall ||= receipt.recalledIds.length > 0;
        receipt.refs.forEach(ledger.trackExternal);
        ledger.trackContext(receipt);
      };
      const authorizeMemory = async (tx: ReadTransaction) => {
        await validWorkInputs(tx);
        await authorizeWorkspace();
      };
      const authorizeLearning = async (tx: ReadTransaction) => {
        await validWorkInputs(tx);
        if (!sameRoute(submission, await loadSettings(task))) stale();
        if (submission.workspaceRevision) await checkWorkspaceRoute();
      };
      const memoryTurn = submission.memoryVersion === 1 ? slotKey : undefined;
      let expandedMemoryRegion = false;
      type MemoryOptions = Partial<Pick<Parameters<typeof recallLearnerMemory>[0],
        'intent' | 'expand' | 'cursor' | 'query' | 'beliefTools' | 'scene' | 'retrievalQuery' | 'retrievalAnchors' |
        'toolRead' | 'method' | 'methodCatalog' | 'section'>>;
      const memoryGateway = async (step: string, overrides: MemoryOptions, required = true) => {
        if (!overrides.toolRead && overrides.expand && expandedMemoryRegion) return undefined;
        if (!overrides.toolRead) expandedMemoryRegion ||= Boolean(overrides.expand);
        const packet = await recallLearnerMemory({
          db, scope: memoryScopeForObject(currentObject), intent: 'tutoring', maySend, sessionId: submission.sessionId,
          owner: { kind: 'session', id: slotKey, step }, maxBytes: overrides.expand ? 16_384 : 8192,
          trackGrade: ledger.trackAssessment, ...(memoryTurn && { ownTurn: memoryTurn }), authorize: authorizeMemory, ...overrides,
        });
        if (!packet && required) stale();
        if (packet && !('cursorError' in packet && packet.cursorError)) ledger.trackMemory(packet);
        return packet;
      };

      const carePauseId = factId(stableId('care-pause', studioLearner));
      let guard: ClosureContext['guard'] | undefined;
      let carePaused: boolean | undefined;
      const pausedForTurn = async (tx: ReadTransaction) => carePaused ??= await readPaused(tx, carePauseId, carePause);
      let handoutBaseline = submission.classroom?.mode === 'chat'
        ? await readEditableHandoutBaseline(db, submission.sessionId)
        : undefined;
      const canPrewarm = Boolean(
        compactionPrewarmer &&
        !submission.turnOnly &&
        !submission.classroom &&
        submission.caseId === 'companion' &&
        origin.attachment?.mode !== 'prepare',
      );
      const backgroundDispatch = canPrewarm && compactionPrewarmer
        ? createBackgroundCompactionDispatch({
            sessionId: submission.sessionId,
            learnerScope: learner,
            prewarmer: compactionPrewarmer,
            isCancelled: cancelled,
            authorize: async () =>
              host.lockedTx(async tx => {
                if (await readPaused(tx, carePauseId, carePause)) return 'paused';
                const latest = await readOwnStudyTurn(tx, slotKey).catch(() => undefined);
                if (!latest || !grantsPurpose(latest.purpose, purpose)) return 'denied';
                if ((await listMemoryHolds(tx)).has(submission.sessionId)) return 'denied';
                if (attachmentOrigin && !(await attachmentCurrent(tx, attachmentOrigin))) return 'denied';
                if (ledger.externalWitnesses.size) {
                  const ok = await externalSourceSendBasis(tx, ledger.externalWitnesses.values(), maySend)
                    .then(() => true, () => false);
                  if (!ok) return 'denied';
                }
                const current = submission.accountRevision
                  ? await checkProviderAccount(
                      tx,
                      {
                        providerId: submission.providerId ?? 'default',
                        accountRevision: submission.accountRevision,
                      },
                      task,
                    )
                  : await loadSettings(task);
                if (!current || !sameRoute(submission, current) || current.apiKey !== settings.apiKey) {
                  return 'denied';
                }
                if (
                  submission.workspaceRevision &&
                  (await workspaceRouteRevision(current)) !== submission.workspaceRevision
                ) {
                  return 'denied';
                }
                if (grants.length) {
                  try {
                    resolveMcpGrants(grants, current);
                    if (submission.mcpRevision !== mcpRevision(grants, current)) return 'denied';
                  } catch {
                    return 'denied';
                  }
                }
                return 'ok';
              }),
          })
        : undefined;
      feedback = await executeCompanionTurn(
        {
          onRecallExposure: items => { exposures = items; },
          slotKey, slotType, submission, learningV1, ...(memoryTurn && { memoryTurn }), ledger,
          ...(blindItems && { blindEvidence: JSON.stringify({
            discrimination: blindItems.map(({ questionId, questionRev, conceptId, prompt }) =>
              ({ questionId, questionRev, conceptId, prompt })),
          }) }),
          ...(!submission.turnOnly && submission.caseId === 'companion' &&
            (!submission.classroom || submission.classroom.mode === 'chat') && {
              interaction: learnerInteraction(
                db, submission.sessionId, slotKey, settings.visualMode === 'simple', answered, Boolean(submission.classroom),
                blindItems, checkCount,
              ),
            }),
          allowDirectiveDraft: !origin.turnOnly && origin.attachment?.mode !== 'prepare',
          ...(original.teaching && origin.attachment ? { attachment: origin.attachment } : {}),
          settings, grants, mcpServers, onProgress, signal: turnAbort.signal,
          runEffect: runModelEffect,
          requireDispatch: true,
          learnerScope: learner,
          ...(canPrewarm && compactionPrewarmer && backgroundDispatch
            ? { prewarmCoordinator: compactionPrewarmer, backgroundDispatch }
            : {}),
          embedTexts: async (texts: readonly string[], inputType: 'query' | 'document') =>
            (await embedTextsLocal(texts, { inputType }))?.vectors ?? null,
          onTextDelta: async (delta: string) => {
            if (!delta || cancelled()) return;
            if (original.teaching && !submission.turnOnly && submission.caseId === 'companion' && !submission.classroom)
              visibleDraft = (visibleDraft + delta).slice(0, 12_000);
            deltaSeq = await publishSessionDelta(db, submission.sessionId, slotKey, deltaSeq, delta).catch(() => deltaSeq + 1);
          },
          onActivity: activity =>
            cancelled() ? undefined : publishSessionActivity(db, submission.sessionId, slotKey, activity).catch(() => {}),
        },
        {
          loadClassroomFocus: async trial => {
            const focus = submission.classroom;
            if (!focus?.blockId || !focus.handoutRev) return;
            const observed = await host.snapshot(tx =>
              readClassroomFocus(tx, submission.sessionId, focus.blockId!, focus.handoutRev!, trial));
            if (!observed) return;
            ledger.markWorkspaceDispatch();
            for (const fact of observed.pinned) ledger.trackFact(fact.ref.id, fact, 'pinned');
            if (observed.receipt) ledger.trackFact(observed.receipt.ref.id, observed.receipt);
            return observed.data;
          },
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
                    ...(slot && dId && { assessmentSlot: { slot_type: slot.slotType, slot_key: slot.slotKey, derivationId: dId } }),
                  };
                }),
              ),
            );
          },
          getJitCounter: () => studioJitCounter(jitCounters, settings),
          prepareJit: async counter => {
            jit = await prepareFirstTurnJit(db, learner, slotKey, submission, settings, counter, {
              maySend, authorize: authorizeMemory, assembled, carePaused: await host.snapshot(pausedForTurn),
            });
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
            if (assembled) return;
            const labels = await host.snapshot(tx => listEffectLabels(tx, 'session', slotKey));
            if (((jit && learningV1) || labels.has('teaching-model')) && !labels.has('local:learning-memory')) return undefined;
            learningMemory = await memoryGateway('memory', {
              scene: memoryScene, retrievalQuery: submission.answer ?? '',
              retrievalAnchors: currentObject?.basis.filter(r => r.type === 'content.asset').map(r => r.id) ?? [],
            });
            return learningMemory;
          },
          assembleContext: async () => {
            // The checkpoint already contains the original messages. Reopen their dependencies,
            // without adding new memories or crediting a second selection for the same turn.
            if (resuming && previous) {
              if (typeof previous.result !== 'string') return stale();
              const receipt = JSON.parse(previous.result) as TurnContextReceipt;
              bindContext(receipt);
              const pacing = await host.snapshot(async tx => {
                const hints = await readTurnHints(tx, slotKey, submission.parentId);
                return resolveTurnPacing({
                  nowMs: Date.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
                  sameProblemStuckRounds: hints.rounds,
                  ...(submission.turnOnly && submission.attachment?.exploration && {
                    explorationEntry: 'curiosity_drawer' as const,
                  }),
                  ...(hints.questionType && { questionType: hints.questionType }),
                  ...(hints.frustrationSignal && { frustrationSignal: hints.frustrationSignal }),
                  carePaused: await pausedForTurn(tx),
                  consecutiveFailures: 0, hoursToExam: null, overriddenByLearner: false,
                });
              });
              if (receipt.stopQuestions) return { restored: true as const, dialoguePacing: 'stop_grilling_anchor' as const };
              return { restored: true as const, ...(pacing.mode !== 'leave_space' && { dialoguePacing: pacing.mode }) };
            }
            const { classroom, answer, currentObject: focus } = submission;
            const preferences = jit?.sentPreferences ?? learningMemory?.sentPreferences ?? [];
            const context = await host.snapshot(async tx => {
              const carePaused = await pausedForTurn(tx);
              const hints = await readTurnHints(tx, slotKey, submission.parentId);
              const candidates = scratchCandidates(classroom ? undefined : hints.scratch);
              const pacing = !classroom || classroom.mode === 'chat' ? {
                sameProblemStuckRounds: hints.rounds,
                ...(submission.turnOnly && submission.attachment?.exploration && {
                  explorationEntry: 'curiosity_drawer' as const,
                }),
                ...(hints.questionType && { questionType: hints.questionType }),
                ...(hints.frustrationSignal && { frustrationSignal: hints.frustrationSignal }),
                carePaused,
              } : undefined;
              return createLearnerContextAssembler(tx, {
                ...(pacing && { pacing }),
                companionRecall: {
                  methodCatalog: assembled && !!submission.workspaceRevision,
                  carePaused, maySend, sessionId: submission.sessionId, turnId: slotKey,
                  workspace: Boolean(submission.workspaceRevision), trackGrade: ledger.trackAssessment,
                  ...(assembled && { scene: memoryScene }),
                  concepts: jit?.concepts ?? currentObject?.basis.map(w => w.id) ?? [],
                },
                alreadyInPrompt: [...preferences, ...(!classroom && answer ? [{ ...toWitness(turn, 'following'), text: answer }] : [])],
                candidates,
              }).assemble({
                surface: teachingSurface(classroom), privacyProfile: submission.turnOnly ? 'turn_only' : 'standard',
                purposeMask: [purpose], ...(answer && { query: answer }),
                ...(focus && { currentObject: { id: focus.id, rev: focus.rev, kind: focus.kind ?? 'object' } }),
                recipientCheck: async fact => maySend(fact), now: new Date().toISOString(),
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
              });
            });
            if (context.dialoguePacing === 'gentle_probe') guard = context.guard;
            craftEvidence = {
              ...context.craft,
              // A concept estimate cannot attest to the whole submission selected for this turn.
              ...(currentObject?.root.type === 'activity.workbookAttempt' && {
                independentTransferSolved: false, recentIndependentSuccess: false,
              }),
              ...(currentObject?.root.type === 'activity.organizerNote' && { hasBridgeEvidence: true }),
              ...(jit?.context.slots.bridge?.oldMistake && { hasOldMistake: true }),
            };
            if (context.recall) {
              const keys = new Set(context.blocks.filter(b => b.renderedText && b.id !== 'B9')
                .flatMap(b => b.items.map(item => `${item.factId}:${item.rev}`)));
              const receipt = {
                ...(context.methodRefs && { methodRefs: context.methodRefs }),
                digest: context.digest, refs: context.witnesses, recalledIds: context.recalledIds ?? [],
                fragments: context.witnesses.filter(w => keys.has(`${w.id}:${w.rev}`)), recall: context.recall,
                ...(context.dialoguePacing === 'stop_grilling_anchor' && { stopQuestions: true as const }),
              };
              const summary = JSON.stringify(receipt);
              const saved = await localRead('agent-context', 'local:agent-context', { scene: memoryScene },
                async () => summary, authorizeMemory);
              if (saved !== summary) stale();
              bindContext(receipt);
              return context;
            }
            contextInputs = context.witnesses.map(workspaceInput);
            usesPersonalRecall ||= context.witnesses.some(witness => witness.type === shadowObservationType);
            if (contextInputs.length) ledger.markWorkspaceDispatch();
            context.witnesses.forEach(ledger.trackExternal);
            return context;
          },
          loadTeachingCraft: context =>
            host.snapshot(async tx => {
              const basis: CalibrationBasis[] = [];
              const craft = await loadTeachingCraft(tx, {
                ...(guard && submission.workspaceRevision && submission.caseId === 'companion' && !submission.turnOnly &&
                  (!submission.classroom || submission.classroom.mode === 'chat') && submission.attachment?.mode !== 'prepare' && {
                    closure: {
                      guard, maySend, focusId: submission.currentObject?.id ?? context.focusId,
                      submittedAtMs: submission.submittedAtMs, trackAssessment: ledger.trackAssessment,
                    },
                  }),
                ...context, evidence: craftEvidence, slotKey, sessionId: submission.sessionId, classroom: Boolean(submission.classroom),
                carePauseId, carePaused: await pausedForTurn(tx),
                classroomId: factId(stableId('classroom', submission.sessionId)),
                referenceIds: [
                  ...new Set(
                    [
                      submission.currentObject?.id, origin.currentObject?.id, submission.attachment?.id, origin.attachment?.id,
                      ...context.priorReferenceIds, ...(currentObject?.basis.map(w => w.id) ?? []),
                      ...(jit?.basis.map(w => w.id) ?? []), ...(learningMemory?.receipt.basis.map(w => w.id) ?? []),
                    ].filter((id): id is string => Boolean(id)),
                  ),
                ],
              }, basis);
              if (basis.length) ledger.markWorkspaceDispatch();
              for (const { fact, mode } of basis) {
                ledger.trackFact(`calibration:${fact.ref.id}:${fact.ref.rev}:${mode}`, fact, mode);
                ledger.trackExternal(toWitness(fact, mode));
              }
              return craft;
            }),
          expandLearningMemory: (expand, step) =>
            memoryGateway(`memory-region:${step}`, { expand }, false),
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
          openWorkspace: ({ prior, beliefTools, jitBasis, learningMemoryBasis, displayOnly }) =>
            openWorkspaceTools({
              db, turn: slotKey, presentationManifest: validInputs, readArtifactAssessmentWitness, prior, currentObject, displayOnly,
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
                memoryGateway(`retrieve-memory:${step}`, {
                  intent: 'management', ...(beliefTools ? { beliefTools } : {}), ...(query ? { query } : {}),
                }).then(packet => packet!),
            }),
          recordLearningTracking: async () => {
            await localRead('replying', companionReplyTrackingLabel, {},
              async tx => ((await hasTeachingModelEffectHost(tx, slotKey)) ? 'unknown' : 'tracked'), authorizeLearning);
          },
          openLearningTools: ({ workspace, turnMemory, manageBeliefs, methodTemplates, classroom, allowMount }) => {
            const trackLearning = (w: WorkspaceWitness) => {
              ledger.keepLearningBasis(w);
              ledger.trackWorkspace(w, true);
            };
            const base = openLearningTools({
              db, turn: slotKey, workspace, maySend,
              manageBeliefs: !classroom && manageBeliefs,
              methodTemplates: !classroom && methodTemplates,
              ...(classroom ? { classroom: true, allowMount: allowMount !== false } : {}),
              authorize: authorizeLearning,
              admitPersonalRecall() {
                if (carePaused) return false;
                usesPersonalRecall = true;
                return true;
              },
              trackRetention: ledger.trackRetention,
              ...(!classroom && externalSources ? { externalSources } : {}),
              track: trackLearning,
              authorizeRemote: () =>
                confirmExternalSourceRead(db, learner, async (tx, check) => {
                  await authorizeLearning(tx);
                  await externalSourceSendBasis(tx, ledger.externalWitnesses.values(), maySend, check);
                  return true;
                }).catch(e =>
                  e instanceof ChangedEvidence || e instanceof TeachingError || isFactUnavailable(e) ||
                    e instanceof LifecycleError
                    ? false : Promise.reject(e),
                ),
              ...(turnMemory
                ? {
                    onDelivered: turnMemory.onDelivered,
                    saveBelief: (args, step) => turnMemory.execute('save_belief', args, step),
                  }
                : {}),
              async readContext(intent, step, expand, query, methodRef, section, cursor) {
                const method = methodRef && methodShelf.get(methodRef);
                if (methodRef && !method) return;
                const packet = await memoryGateway(`context-v1:${step}`, {
                  intent, beliefTools: true, ...(expand && { expand }), ...(query && { query }),
                  ...(section && { section }), ...(cursor && { cursor }),
                  ...(['history', 'execution', 'reflection', 'planning'].includes(intent) && { toolRead: true }),
                  ...(intent === 'tutoring' && {
                    ...(assembled && { methodCatalog: true }), ...(method && { method }),
                    toolRead: true, scene: memoryScene, retrievalQuery: query ?? submission.answer ?? '',
                    retrievalAnchors: jit?.concepts ?? currentObject?.basis.filter(w => w.type === 'content.asset')
                      .map(w => w.id) ?? [],
                  }),
                }, false);
                if (!packet) return;
                if ('cursorError' in packet && packet.cursorError) return { cursorError: packet.cursorError };
                if (intent === 'management') turnMemory?.offerManagement(step, packet);
                packet.receipt.basis.forEach(ledger.keepLearningBasis);
                return packet.bundle;
              },
            });
            if (classroom) return base;
            return {
              ...base,
              discoverable: [
                ...(base.discoverable ?? []),
                ...openGraphEvolutionTools(db, {
                  turn: slotKey,
                  maySend,
                  authorize: authorizeLearning,
                  track: trackLearning,
                  saved: workspace.recordWrite,
                  carePause: { paused: pausedForTurn },
                }),
              ],
            };
          },
          ...(handoutBaseline
            ? {
                editHandoutBlocks: async (args, step) => {
                  const base = handoutBaseline;
                  const result = await executeEditHandoutBlocksTool(db, submission.sessionId, args, {
                    requestId: stableId('ai-handout-patch', slotKey, String(step ?? 0)),
                    allowBankQuestions: Boolean(submission.workspaceRevision),
                    ...(base && {
                      expectedHandoutRev: base.handoutRev,
                      expectedPresentedIds: base.presentedIds,
                      expectedAnsweredIds: base.answeredIds,
                    }),
                    authorize: authorizeLearning,
                    maySend,
                    track: w => {
                      ledger.keepLearningBasis(w);
                      ledger.trackWorkspace(w, true);
                    },
                  });
                  const parsed = optionalRecord(tryOr(() => JSON.parse(result)));
                  if (parsed?.ok === true && typeof parsed.handoutRev === 'number' && base) {
                    handoutBaseline = {
                      ...base,
                      rev: (typeof parsed.rev === 'number' ? parsed.rev : base.rev) as typeof base.rev,
                      handoutRev: parsed.handoutRev,
                    };
                  }
                  return result;
                },
              }
            : {}),
          parseClassroomReply: classroomReply, isMemoryConflict,
        },
      );
    } else {
      const selected = caseId(submission.caseId);
      if (selected !== 'independent' && selected !== 'workedExample') throw new Error('Unknown teaching case');
      feedback = await runIntroTeachingTurn(
        {
          turnId: slotKey, interaction: learnerInteraction(db, submission.sessionId, slotKey, settings.visualMode === 'simple', answered),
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
          readEvidenceRecord: id => host.snapshot(async tx => {
            const source = sourceId(selected, id);
            const fact = await host.read(tx, purpose).fact(source, { mode: 'following' });
            ledger.trackFact(source, fact);
            const { title, text } = studyRecord(fact.value);
            return { id, title, text };
          }),
        },
      );
    }
    if (cancelled()) {
      compactionPrewarmer?.invalidate(submission.sessionId, learner);
      return;
    }
    const isCrisis = Boolean(feedback.carePause);
    if (isCrisis) {
      compactionPrewarmer?.invalidateAll();
      await carePause?.pause(slotKey);
    }
    if (cancelled()) {
      compactionPrewarmer?.invalidate(submission.sessionId, learner);
      return;
    }
    if (companion && !isCrisis && !submission.turnOnly) feedback = { ...feedback, repliedAtMs: Date.now() };
    await settle(feedback, submission.allowBackgroundUnderstanding === true && !isCrisis);
    if (companion && !isCrisis) scheduleFirstReplyTitle(db, submission, feedback);
  } catch (error) {
    if (cancelled()) {
      if (activeSessionId) compactionPrewarmer?.invalidate(activeSessionId, learner);
      return;
    }
    if (error instanceof InteractionSuspended) {
      const session = await host.snapshot(async tx => studyTurn((await readOwnStudyTurn(tx, slotKey)).value).sessionId);
      await publishTurnProgress(db, ref, slotKey, session, { phase: 'checking' }, validInputs, { force: true });
      return;
    }
    if (activeSessionId) compactionPrewarmer?.invalidate(activeSessionId, learner);
    const failure = classifyTeachingFailure(error);
    if (!failure) throw error;
    const text = visibleDraft.trim().toWellFormed();
    const draft = text && (failure.code === 'length' || failure.code === 'transport') ? { text, validate: validInputs } : undefined;
    try { await failTeaching(db, ref, job, failure, draft); }
    catch (reason) {
      if (!draft || !(reason instanceof ChangedEvidence)) throw reason;
      await failTeaching(db, ref, job, classifyTeachingFailure(reason)!);
    }
  } finally {
    releaseActiveTurn(slotKey, turnAbort);
  }
}

export async function recordTerminalFailure(db: Db, ref: WorkRef) {
  const job = await readWork(db, ref);
  if (job) await failTeaching(db, ref, job, { status: 'failed', message: terminalRecoveryFailure });
}
