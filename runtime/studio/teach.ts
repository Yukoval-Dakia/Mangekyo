import { storeSettledValue } from '../../kernel/src/derivations/settled-value.ts';
import { failTeachingWorkHost } from '../../kernel/src/studio-session-host.ts';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { turnTask } from '@mangekyo/executor-llm-transport/routes';
import { executeCompanionTurn } from '../../executors/teaching/skills/companion-skill.ts';
import { runIntroTeachingTurn } from '../../executors/teaching/skills/intro-diagnostic-skill.ts';
import { companionForegroundSummary, createTurnProgressHandler, prepareTeachingTurn } from '../../executors/teaching/turn-context.ts';
import { embedTextsLocal } from '../../executors/memory-engine/embedding-client.ts';
import { recordTeachingMemoryUse } from '../../executors/memory-engine/utilization.ts';
import { createTeachingModelEffect } from '../../executors/teaching/turn-effect.ts';
import { ChangedEvidence, classifyTeachingFailure, terminalRecoveryFailure } from '../../executors/teaching/turn-errors.ts';
import { createTurnWitnessLedger } from '../../executors/teaching/turn-witness.ts';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { manifestFactInputs } from '../../kernel/src/derivations/revalidate.ts';
import type { Db, DbTransaction, Json, Manifest, ReadTransaction, Tick } from '../../kernel/src/host-api.ts';
import { recordLocalRead } from '../../kernel/src/work/effects.ts';
import { failWork, finishWork, readReadyWork, readWork, runEffect, type WorkRef } from '../../kernel/src/work/index.ts';
import { bindSessionPayloadSources } from '../../kernel/src/work/payload.ts';
import { classroomReply } from '../../modules/activity/classroom.ts';
import { averageSpeed, ridingLesson } from '../../modules/activity/starter.ts';
import { studyRecord, studyTurn, studyTurnForRouting } from '../../modules/activity/values.ts';
import { turnClaimWitness } from '../../modules/companion/claim.ts';
import { loadTeachingCraft } from '../../modules/companion/teaching-craft-host.ts';
import { executeStudioTeachHost } from '../../modules/plan/teach-studio-host.ts';
import type { ReadArtifactAssessmentWitness } from './artifact-assessment.ts';
import { readCurrentLearningObject, type OpenedCurrentLearningObject } from './current-learning-object.ts';
import { jitWitnessesCurrent, prepareFirstTurnJit, studioJitCounter, type StudioJitCounter } from './first-turn-jit.ts';
import { buildForegroundDigest } from '../../modules/activity/foreground-digest.ts';
import { requiresAccountConfirmation, sameRoute, workspaceGrantChecker, workspaceRouteRevision } from './harness.ts';
import {
  confirmedTeachingMethod, learningToolsMethod, methodName, modelRecipientId,
  purpose, slotType, sourceId, studioHost, studioLearner,
} from './identity.ts';
import { isRadarRetentionSlot, readRetentionBasis, verifyRetentionBases, type RadarSlot, type RetentionBasis } from './learner-radar.ts';
import { openLearningTools } from './learning-tools.ts';
import { teachingMemoryBasis } from './memory-claims.ts';
import { memoryScopeForObject, readMemoryGateway } from './memory-gateway.ts';
import { currentMemory, memoryId } from './memory.ts';
import {
  confirmNotionDispatch, confirmNotionRead, notionSendBasis, savedNotionWitnesses,
  teachingResultAuthority, type openStudioNotion,
} from './notion.ts';
import { readClassroomMountEvidence } from './presentation-store.ts';
import { companionReplyStartedLabel, companionReplyTrackingLabel, questionReceiptsCurrent } from './question-exposure.ts';
import { attachmentCurrent } from './reading.ts';
import { caseId, readOwnStudyTurn, readTeachingTurn } from './sessions.ts';
import { checkProviderAccount, loadSettings } from './settings.ts';
import { completeTurnStream, publishSessionActivity, publishSessionDelta, publishTurnProgress } from './stream.ts';
import { isMemoryConflict, openTurnMemory } from './turn-memory.ts';
import { openWorkspaceTools, workspaceInput, workspaceProofKey, type WorkspaceWitness } from './workspace-agent.ts';
import { isWorkspaceAssessmentSlot, workspaceAssessmentBasis, type AssessmentSlot, type WorkspaceAssessmentBasis } from './workspace-read.ts';

type MemoryPacket = NonNullable<Awaited<ReturnType<typeof readMemoryGateway>>>;

export async function teach(
  db: Db, ref: WorkRef, readArtifactAssessmentWitness?: ReadArtifactAssessmentWitness,
  jitCounters: readonly StudioJitCounter[] = [], onTurnCompleted?: (tx: DbTransaction, tick: Tick, id: string) => Promise<void>,
  carePause?: { pause: (key: string) => Promise<unknown>; paused?: (tx: ReadTransaction) => Promise<boolean> },
  notion?: Pick<ReturnType<typeof openStudioNotion>, 'readTool'>,
) {
  const host = studioHost(db);
  return executeStudioTeachHost<
    ReturnType<typeof studyTurn>, Awaited<ReturnType<typeof loadSettings>>, WorkspaceWitness,
    WorkspaceAssessmentBasis, RetentionBasis, MemoryPacket, OpenedCurrentLearningObject,
    NonNullable<Awaited<ReturnType<typeof prepareFirstTurnJit>>>, Parameters<Parameters<typeof confirmNotionRead>[2]>[1],
    ReturnType<typeof createTurnWitnessLedger<WorkspaceWitness, WorkspaceAssessmentBasis, RetentionBasis, MemoryPacket>>
  >(ref, {
    studioLearner, purpose, slotType, methodName, confirmedTeachingMethod, learningToolsMethod, memoryId,
    companionReplyStartedLabel, companionReplyTrackingLabel, terminalRecoveryFailure,
    snapshot: run => host.snapshot(run), lockedTx: run => host.lockedTx(run), clock: tx => host.clock(tx),
    readForPurpose: (tx, use = purpose) => host.read(tx, use),
    readWork: r => readWork(db, r as WorkRef), readReadyWork: (tx, r) => readReadyWork(tx, r as WorkRef),
    finishWork: (r, fn) => finishWork(db, r as WorkRef, fn),
    failTeachingWork: (ref, job, error) => failTeachingWorkHost((r, fn) => failWork(db, r as WorkRef, fn), completeTurnStream, ref, job, error),
    publishFeedback: (tx, tick, selection) => storeSettledValue(tx, tick, selection, { async onSlotChanged() {} }),
    recordLocalRead: (slotKey, stepKey, label, input, read, authorize) =>
      recordLocalRead(db, { ...host.scope, ownerKind: 'session', ownerId: slotKey, stepKey, label, input }, read, authorize),
    runEffect: (learner, slotKey, request, execute, authorize) =>
      runEffect(db, { learner, ownerKind: 'session', ownerId: slotKey, ...(request as { stepKey: string; label: string; input: Json }) }, execute, authorize),
    async bindSources(tx, r, manifest, attachmentId) {
      const sources = (await manifestFactInputs(tx, manifest.inputs as Manifest['inputs'])).map(input => input.id);
      if (attachmentId) sources.push(attachmentId);
      await bindSessionPayloadSources(tx, r as WorkRef, sources);
    },
    createLedger: () => createTurnWitnessLedger({ slotType, toInput: workspaceInput, proofKey: workspaceProofKey, canonicalKey: canonicalJsonString }),
    staleError: () => new ChangedEvidence(),
    isChangedOrTeachingUnavailable: e => e instanceof ChangedEvidence || e instanceof TeachingError,
    classifyTeachingFailure, completeTurnStream,
    publishTurnProgress: (r, turnId, sessionId, progress, validate) => publishTurnProgress(db, r as WorkRef, turnId, sessionId, progress as never, validate),
    publishSessionDelta: (sessionId, turnId, seq, delta) => publishSessionDelta(db, sessionId, turnId, seq, delta),
    publishSessionActivity: (sessionId, turnId, activity) => publishSessionActivity(db, sessionId, turnId, activity as never),
    parseStudyTurn: studyTurn, privateTurnRoute: studyTurnForRouting, readOwnStudyTurn, readTeachingTurn,
    async teachingHistoryAuthorized(tx, id, submission, manifest, check) {
      const authority = await teachingResultAuthority(tx, id, submission, manifest, workspaceGrantChecker(tx), check, undefined, 'history');
      return { authorized: authority.state === 'authorized', memoryBasis: authority.memoryBasis };
    },
    attachmentCurrent, notionSendBasis: (tx, w, maySend, check) => notionSendBasis(tx, w, maySend, check),
    confirmNotionDispatch: pages => confirmNotionDispatch(db, pages as never),
    confirmNotionRead: (learner, run) => confirmNotionRead(db, learner, run),
    savedNotionWitnesses: (tx, inputs) => savedNotionWitnesses(tx, inputs as never),
    currentMemory, jitWitnessesCurrent,
    workspaceAssessmentBasis: (tx, slot, maySend) => workspaceAssessmentBasis(tx, slot as AssessmentSlot, maySend),
    readRetentionBasis: (tx, slot, maySend) => readRetentionBasis(tx, slot as RadarSlot, { callerPurpose: purpose, maySend }),
    verifyRetentionBases, teachingMemoryBasis, questionReceiptsCurrent,
    companionForegroundSummary: (feedback, count) => companionForegroundSummary(feedback as never, count),
    foregroundDigest: (slotKey, manifest, sourceIds, summary) => buildForegroundDigest(slotKey, manifest.inputs, sourceIds, summary as never),
    prepareTeachingTurn: (submission, deriver, loadPriorTurn) =>
      prepareTeachingTurn({ submission, deriver, methodName, learningToolsMethod }, {
        loadPriorTurn, requiresAccountConfirmation, resolveTask: turnTask,
        checkAttachmentCurrent: origin => host.snapshot(tx => attachmentCurrent(tx, origin)),
        loadSettings, workspaceRouteRevision,
      }),
    modelRecipientId, loadSettingsForTask: task => loadSettings(task as never), sameRoute,
    checkProviderAccount: (tx, expected, task) => checkProviderAccount(tx, expected, task as never),
    createProgressHandler: args => createTurnProgressHandler(args as never),
    createModelEffect: args => createTeachingModelEffect(args as never),
    studioJitCounter: settings => studioJitCounter(jitCounters, settings),
    prepareFirstTurnJit: (learner, slotKey, submission, settings, counter, access) =>
      prepareFirstTurnJit(db, learner, slotKey, submission, settings, counter as StudioJitCounter, access),
    readCurrentLearningObject,
    readMemoryGateway: args => readMemoryGateway({ db, ...(args as Omit<Parameters<typeof readMemoryGateway>[0], 'db'>) }),
    recordTeachingMemoryUse,
    memoryScopeForObject, loadTeachingCraft: (tx, ctx) => loadTeachingCraft(tx, ctx as never),
    readClassroomMountEvidence: (tx, s, t, r, check) => readClassroomMountEvidence(tx, s, t, r as never, check) as never,
    isWorkspaceAssessmentSlot, isRadarRetentionSlot, workspaceProofKey,
    openWorkspaceTools: args => openWorkspaceTools({ db, ...(args as Omit<Parameters<typeof openWorkspaceTools>[0], 'db'>) }),
    openTurnMemory: args => openTurnMemory({ db, ...(args as Omit<Parameters<typeof openTurnMemory>[0], 'db'>) }),
    turnClaimWitness,
    openLearningTools: args => openLearningTools({ db, ...(args as Omit<Parameters<typeof openLearningTools>[0], 'db'>) }),
    parseClassroomReply: classroomReply, isMemoryConflict,
    executeCompanionTurn: (turnArgs, driver) => executeCompanionTurn({
      ...(turnArgs as Record<string, unknown>),
      embedTexts: async (texts: readonly string[], inputType: 'query' | 'document') =>
        (await embedTextsLocal(texts, { inputType }))?.vectors ?? null,
    } as never, driver as never) as never,
    caseIdOf: caseId, sourceIdForCase: sourceId, parseStudyRecord: studyRecord,
    runIntroTeachingTurn: (args, driver) => runIntroTeachingTurn(args as never, driver as never) as never,
    ridingLesson, averageSpeed,
    ...(readArtifactAssessmentWitness ? { readArtifactAssessmentWitness } : {}),
    ...(onTurnCompleted ? { onTurnCompleted } : {}),
    ...(carePause ? { carePause } : {}),
    ...(notion ? { notion } : {}),
  });
}

export async function recordTerminalFailure(db: Db, ref: WorkRef) {
  const job = await readWork(db, ref);
  if (job) await failTeachingWorkHost((r, fn) => failWork(db, r as WorkRef, fn), completeTurnStream, ref, job, { status: 'failed', message: terminalRecoveryFailure });
}
