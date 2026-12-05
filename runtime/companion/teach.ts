import { createLearnerContextAssembler } from '../knowledge/learner-context.ts';
import { readCurrentTeachingFeedback } from '../host-core/studio-reads.ts';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { turnTask } from '@mangekyo/executor-llm-transport/routes';
import classroomDeclaration from '@mangekyo/module-activity/facts/classroom';
import type { StudyMethodPlanInstance } from '@mangekyo/module-content/facts/study-method-template';
import { embedTextsLocal } from '../../executors/memory-engine/embedding-client.ts';
import { recordTeachingMemoryUse } from '../../executors/memory-engine/utilization.ts';
import { executeCompanionTurn } from '../../executors/teaching/skills/companion-skill.ts';
import { runIntroTeachingTurn } from '../../executors/teaching/skills/intro-diagnostic-skill.ts';
import {
  companionForegroundSummary, createTurnProgressHandler, prepareTeachingTurn, type HistoryReply,
} from '../../executors/teaching/turn-context.ts';
import { createTeachingModelEffect } from '../../executors/teaching/turn-effect.ts';
import { ChangedEvidence, classifyTeachingFailure, terminalRecoveryFailure } from '../../executors/teaching/turn-errors.ts';
import { createTurnWitnessLedger } from '../../executors/teaching/turn-witness.ts';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import { manifestFactInputs } from '../../kernel/src/derivations/revalidate.ts';
import { storeSettledValue } from '../../kernel/src/derivations/settled-value.ts';
import {
  createCommandReadContext, derivationId, factId, isFactReadDenied, isFactUnavailable, learnerId,
  LifecycleError, listEffectLabels, parseManifest, readDerivationSlot,
  stableId, turnOnlyPurpose,
  type Db, type DbTransaction, type FactSnapshot, type Json, type Manifest, type ReadTransaction,
  type StudyMethodTemplateWire, type Tick,
} from '../../kernel/src/host-api.ts';
import { recordLocalRead } from '../../kernel/src/work/effects.ts';
import { failWork, finishWork, readReadyWork, readWork, runEffect, type WorkRef } from '../../kernel/src/work/index.ts';
import { bindSessionPayloadSources } from '../../kernel/src/work/payload.ts';
import { classroomReply } from '../../modules/activity/classroom.ts';
import { buildForegroundDigest } from '../../modules/activity/foreground-digest.ts';
import { averageSpeed, ridingLesson } from '../../modules/activity/starter.ts';
import { studyRecord, studyTurn, studyTurnForRouting } from '../../modules/activity/values.ts';
import { readCarePause } from '../../modules/companion/care-pause.ts';
import { turnClaimWitness } from '../../modules/companion/claim.ts';
import type { ReadArtifactAssessmentWitness } from '../classroom-workbook/artifact-assessment.ts';
import { readClassroomMountEvidence } from '../classroom-workbook/presentation-store.ts';
import { requiresAccountConfirmation, sameRoute, workspaceGrantChecker, workspaceRouteRevision } from '../host-core/harness.ts';
import {
  confirmedTeachingMethod, learningToolsMethod, methodName, modelRecipientId,
  purpose, slotType, sourceId, studioHost, studioLearner,
} from '../host-core/identity.ts';
import { attachmentCurrent } from '../host-core/reading.ts';
import { failTeachingWorkHost } from '../host-core/session-effects.ts';
import { checkProviderAccount, loadSettings } from '../host-core/settings.ts';
import { isTurnCancelled, registerActiveTurn, releaseActiveTurn } from '../host-core/turn-cancel.ts';
import { recipientId as makeRecipientId, type ExternalSourceCheck, type ExternalSourceRecipient } from '../../kernel/src/host-api.ts';
import {
  confirmExternalSourceDispatch, confirmExternalSourceRead, externalSourceSendBasis, savedExternalSourceWitnesses,
  type ExternalSourceHost,
} from '../host-core/external-source-host.ts';
import { teachingResultAuthority } from '../knowledge/source-read.ts';
import {
  companionReplyStartedLabel, companionReplyTrackingLabel, questionReceiptsCurrent,
} from '../knowledge/question-exposure.ts';
import {
  isRadarRetentionSlot, readRetentionBasis, verifyRetentionBases, type RetentionBasis,
} from '../research/learner-radar.ts';
import {
  isWorkspaceAssessmentSlot, workspaceAssessmentBasis, type WorkspaceAssessmentBasis,
} from '../research/workspace-read.ts';
import { readCurrentLearningObject, type OpenedCurrentLearningObject } from './current-learning-object.ts';
import { jitWitnessesCurrent, prepareFirstTurnJit, studioJitCounter, type StudioJitCounter } from './first-turn-jit.ts';
import { openLearningTools } from './learning-tools.ts';
import { teachingMemoryBasis } from './memory-claims.ts';
import { memoryScopeForObject, readMemoryGateway } from './memory-gateway.ts';
import { currentMemory, memoryId } from './memory.ts';
import { caseId, readOwnStudyTurn, readTeachingTurn } from './sessions.ts';
import { completeTurnStream, publishSessionActivity, publishSessionDelta, publishTurnProgress } from './stream.ts';
import { isMemoryConflict, openTurnMemory } from './turn-memory.ts';
import { openWorkspaceTools, workspaceInput, workspaceProofKey, type WorkspaceWitness } from './workspace-agent.ts';

type MemoryPacket = NonNullable<Awaited<ReturnType<typeof readMemoryGateway>>>;
type Submission = ReturnType<typeof studyTurn>;
type TeachFeedback = {
  readonly action?: string;
  readonly completion?: 'receipts_only';
  readonly studyKit?: unknown;
  readonly writes?: readonly unknown[];
  readonly workspaceBasis?: readonly { id: string }[];
  readonly carePause?: unknown;
  readonly [key: string]: unknown;
};

type CarePausePort = {
  readonly paused?: ((tx: ReadTransaction) => Promise<boolean>) | undefined;
};

export type TeachingCraftHostInput = {
  readonly slotKey: string;
  readonly sessionId: string;
  readonly classroom: boolean;
  readonly referenceIds: readonly string[];
  readonly carePause?: CarePausePort | undefined;
  readonly carePauseId: string;
  readonly classroomId: string;
  readonly historyLength: number;
  readonly hasCurrentObject: boolean;
  readonly hasContextMaterial: boolean;
  readonly hasJitRefusal: boolean;
  readonly hasJitEvidence: boolean;
};

export type TeachingCraftHostSignals = {
  readonly carePaused?: boolean | undefined;
  readonly hasActiveRefusal?: boolean | undefined;
  readonly sealedAssessment?: boolean | undefined;
  readonly coldStartEmpty?: boolean | undefined;
  readonly reentryTriggered?: boolean | undefined;
  readonly hasCurrentObject?: boolean | undefined;
  readonly historyTurnCount?: number | undefined;
  readonly studyMethodTemplate?: StudyMethodTemplateWire | undefined;
};

const activeFactSql = (fact = 'f', revision = 'r') =>
  `${fact}.retracted_rev IS NULL AND ${revision}.kind='value'
  AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=${fact}.learner_id
    AND t.kind='fact' AND t.id=${fact}.id)`;

const unavailableNames = new Set(['FactNotFoundError', 'FactReadDeniedError', 'FactRevisionNotFoundError']);
const isUnavailable = (error: unknown): boolean =>
  isFactUnavailable(error) || (error instanceof Error &&
    (unavailableNames.has(error.name) || unavailableNames.has(error.constructor?.name ?? '')));

async function sealedAssessment(tx: ReadTransaction, ids: readonly string[]): Promise<boolean> {
  if (!ids.length) return false;
  const { rows: facts } = await tx.query<{ id: string; type: string; data: unknown }>(
    `SELECT f.id,f.type,r.data FROM facts f
       JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.id=ANY($2::text[]) AND ${activeFactSql()}`,
    [tx.learner, ids],
  );
  const targets = new Set<string>(ids);
  for (const fact of facts) {
    const data = fact.data && typeof fact.data === 'object' && !Array.isArray(fact.data)
      ? (fact.data as Record<string, unknown>) : {};
    if (typeof data.paperId === 'string') targets.add(data.paperId);
    if (typeof data.questionId === 'string') targets.add(data.questionId);
    if (typeof data.materialId === 'string') targets.add(data.materialId);
    const paper = data.paper && typeof data.paper === 'object' ? (data.paper as Record<string, unknown>) : undefined;
    if (typeof paper?.id === 'string') targets.add(paper.id);
    const list = fact.type === 'activity.workbookPaper' || fact.type === 'activity.retentionPaper'
      ? data.questions
      : fact.type === 'activity.workbookAttempt' || fact.type === 'activity.retentionPosttestSubmission'
        ? paper?.questions : undefined;
    if (Array.isArray(list)) {
      for (const question of list) {
        const refId = (question as { sourceQuestionRef?: { id?: unknown } } | null)?.sourceQuestionRef?.id;
        if (typeof refId === 'string') targets.add(refId);
      }
    }
  }
  const refList = [...targets];
  const custody = await tx.query(
    `SELECT 1 FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type='activity.practiceCustody' AND r.data->>'kind'='sealed' AND ${activeFactSql()}
       AND (r.data#>>'{paper,id}'=ANY($2::text[]) OR r.data#>>'{question,id}'=ANY($2::text[])) LIMIT 1`,
    [tx.learner, refList],
  );
  if (custody.rows.length) return true;
  const openWorkbook = await tx.query(
    `SELECT 1 FROM facts p JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(p.learner_id,p.id,p.current_rev)
     WHERE p.learner_id=$1 AND p.type='activity.workbookPaper' AND ${activeFactSql('p')}
       AND (p.id=ANY($2::text[]) OR r.data->>'materialId'=ANY($2::text[]) OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(COALESCE(r.data->'questions','[]'::jsonb)) q
         WHERE q#>>'{sourceQuestionRef,id}'=ANY($2::text[])))
       AND NOT EXISTS (SELECT 1 FROM facts a JOIN fact_revs ar
           ON (ar.learner_id,ar.fact_id,ar.rev)=(a.learner_id,a.id,a.current_rev)
         WHERE a.learner_id=p.learner_id AND a.type='activity.workbookAttempt'
           AND ar.data->>'paperId'=p.id AND ${activeFactSql('a', 'ar')}) LIMIT 1`,
    [tx.learner, refList],
  );
  if (openWorkbook.rows.length) return true;
  const openPosttest = await tx.query(
    `SELECT 1 FROM facts pt JOIN fact_revs ptr ON (ptr.learner_id,ptr.fact_id,ptr.rev)=(pt.learner_id,pt.id,pt.current_rev)
       LEFT JOIN facts rp ON rp.learner_id=pt.learner_id AND rp.id=ptr.data#>>'{paper,id}'
         AND rp.type IN ('activity.retentionPaper','activity.workbookPaper') AND rp.retracted_rev IS NULL
         AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=rp.learner_id AND t.kind='fact' AND t.id=rp.id)
       LEFT JOIN fact_revs rpr ON (rpr.learner_id,rpr.fact_id,rpr.rev)=(rp.learner_id,rp.id,rp.current_rev)
         AND rpr.kind='value'
     WHERE pt.learner_id=$1 AND pt.type='activity.retentionPosttest' AND ${activeFactSql('pt', 'ptr')}
       AND (pt.id=ANY($2::text[]) OR ptr.data#>>'{paper,id}'=ANY($2::text[]) OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(COALESCE(rpr.data->'questions','[]'::jsonb)) q
         WHERE q#>>'{sourceQuestionRef,id}'=ANY($2::text[])))
       AND NOT EXISTS (SELECT 1 FROM facts s JOIN fact_revs sr
           ON (sr.learner_id,sr.fact_id,sr.rev)=(s.learner_id,s.id,s.current_rev)
         WHERE s.learner_id=pt.learner_id AND s.type='activity.retentionPosttestSubmission'
           AND sr.data->>'paperId' IN (pt.id, ptr.data#>>'{paper,id}') AND ${activeFactSql('s', 'sr')}) LIMIT 1`,
    [tx.learner, refList],
  );
  if (openPosttest.rows.length) return true;
  const openRetentionPaper = await tx.query(
    `SELECT 1 FROM facts rp JOIN fact_revs rpr ON (rpr.learner_id,rpr.fact_id,rpr.rev)=(rp.learner_id,rp.id,rp.current_rev)
     WHERE rp.learner_id=$1 AND rp.type='activity.retentionPaper' AND ${activeFactSql('rp', 'rpr')}
       AND (rp.id=ANY($2::text[]) OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(COALESCE(rpr.data->'questions','[]'::jsonb)) q
         WHERE q#>>'{sourceQuestionRef,id}'=ANY($2::text[])))
       AND NOT EXISTS (SELECT 1 FROM facts s JOIN fact_revs sr
           ON (sr.learner_id,sr.fact_id,sr.rev)=(s.learner_id,s.id,s.current_rev)
         WHERE s.learner_id=rp.learner_id AND s.type='activity.retentionPosttestSubmission'
           AND ${activeFactSql('s', 'sr')}
           AND (sr.data->>'paperId'=rp.id OR EXISTS (
             SELECT 1 FROM facts pt JOIN fact_revs ptr
               ON (ptr.learner_id,ptr.fact_id,ptr.rev)=(pt.learner_id,pt.id,pt.current_rev)
             WHERE pt.learner_id=rp.learner_id AND pt.type='activity.retentionPosttest'
               AND ptr.data#>>'{paper,id}'=rp.id AND pt.id=sr.data->>'paperId' AND ${activeFactSql('pt', 'ptr')}))) LIMIT 1`,
    [tx.learner, refList],
  );
  return openRetentionPaper.rows.length > 0;
}

async function activeRefusal(tx: ReadTransaction, jit: boolean, now: number): Promise<boolean> {
  if (jit) return true;
  const { rows } = await tx.query<{
    valid_until: string | null;
    reopen_kind: string | null;
    reopen_at: string | null;
  }>(
    `SELECT r.data->>'valid_until' AS valid_until,
            r.data#>>'{refusal,reopen_condition,kind}' AS reopen_kind,
            r.data#>>'{refusal,reopen_condition,at}' AS reopen_at
       FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type='companion.claim' AND ${activeFactSql()}
       AND r.data->>'category'='refusal' AND r.data->>'authority'='directive' AND r.data->>'action'<>'forget'
       AND NOT EXISTS (SELECT 1 FROM facts sf JOIN fact_revs sr
           ON (sr.learner_id,sr.fact_id,sr.rev)=(sf.learner_id,sf.id,sf.current_rev)
         WHERE sf.learner_id=f.learner_id AND sf.type='companion.claim' AND sf.id<>f.id
           AND ${activeFactSql('sf', 'sr')} AND sr.data#>>'{supersedes,id}'=f.id)`,
    [tx.learner],
  );
  return rows.some(row => {
    if (row.valid_until !== null) {
      const until = Date.parse(row.valid_until);
      if (!Number.isFinite(until) || until <= now) return false;
    }
    if (row.reopen_kind === 'at') {
      const reopen = row.reopen_at === null ? NaN : Date.parse(row.reopen_at);
      return Number.isFinite(reopen) && reopen > now;
    }
    return true;
  });
}

async function reentry(
  tx: ReadTransaction, slotKey: string, historyLength: number, now: number,
): Promise<boolean> {
  if (historyLength > 0) return false;
  const { rows } = await tx.query<{ submitted_at: string; created_tick: string }>(
    `SELECT r.data->>'submittedAt' AS submitted_at, f.created_tick::text AS created_tick FROM facts f
       JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.id<>$2
       AND f.type IN ('activity.workbookAttempt','activity.studyRecord','activity.retentionPosttestSubmission')
       AND ${activeFactSql()} AND r.data->>'submittedAt' IS NOT NULL
     ORDER BY f.created_tick DESC, f.id DESC LIMIT 8`,
    [tx.learner, slotKey],
  );
  let latest = -Infinity;
  let latestTick = 0n;
  for (const row of rows) {
    const parsed = Date.parse(row.submitted_at);
    if (Number.isFinite(parsed) && parsed > latest) {
      latest = parsed;
      latestTick = BigInt(row.created_tick);
    }
  }
  if (!Number.isFinite(latest) || now - latest < 7 * 24 * 60 * 60 * 1000) return false;
  const { rows: laterTurns } = await tx.query(
    `SELECT 1 FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.id<>$2 AND f.type='activity.studyTurn'
       AND f.created_tick>$3::bigint AND ${activeFactSql()} LIMIT 1`,
    [tx.learner, slotKey, latestTick.toString()],
  );
  return laterTurns.length === 0;
}

async function emptyHistory(tx: ReadTransaction, slotKey: string): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.id<>$2
       AND f.type IN ('activity.studyTurn','activity.workbookAttempt','activity.retentionPosttestSubmission')
       AND ${activeFactSql()} LIMIT 1`,
    [tx.learner, slotKey],
  );
  return rows.length === 0;
}

function toTemplateWire(plan: StudyMethodPlanInstance): StudyMethodTemplateWire {
  return {
    templateId: plan.templateId,
    version: plan.templateVersion,
    name: plan.templateName,
    goal: plan.goal,
    disciplineTags: [],
    steps: plan.steps.map(step => ({
      stepId: step.stepId,
      kind: step.kind,
      title: step.title,
      promptHint: step.promptHint,
      observationRequired: step.observationRequired,
      blocksSpoiler: step.blocksSpoiler,
      ...(step.maxMinutes === undefined ? {} : { maxMinutes: step.maxMinutes }),
    })),
    observationRequirements: plan.observationRequirements,
    author: 'co_created',
  };
}

async function classroomTemplate(
  tx: ReadTransaction, classroomId: string, sessionId: string,
): Promise<StudyMethodTemplateWire | undefined> {
  const read = createCommandReadContext(tx, 'teaching');
  try {
    const fact = await read.fact(factId(classroomId), { mode: 'following' });
    if (fact.type !== classroomDeclaration.type) return undefined;
    const classroom = classroomDeclaration.schema.parse(fact.value);
    if (classroom.sessionId !== sessionId || classroom.status !== 'active' || !classroom.studyMethodPlan) {
      return undefined;
    }
    return toTemplateWire(classroom.studyMethodPlan);
  } catch (error) {
    if (isUnavailable(error)) return undefined;
    throw error;
  }
}

export async function loadTeachingCraft(
  tx: ReadTransaction, input: TeachingCraftHostInput,
): Promise<TeachingCraftHostSignals> {
  const now = Date.now();
  const carePaused = input.carePause?.paused
    ? await input.carePause.paused(tx)
    : (await readCarePause(createCommandReadContext(tx, 'storage'), factId(input.carePauseId))).active;
  const sealed = await sealedAssessment(tx, input.referenceIds);
  const refusal = await activeRefusal(tx, input.hasJitRefusal, now);
  const returned = carePaused ? false : await reentry(tx, input.slotKey, input.historyLength, now);
  const noHistory = await emptyHistory(tx, input.slotKey);
  const studyMethodTemplate = input.classroom
    ? await classroomTemplate(tx, input.classroomId, input.sessionId)
    : undefined;
  const coldStart = input.historyLength === 0 && !input.hasCurrentObject && !input.hasContextMaterial &&
    !input.hasJitEvidence && noHistory;
  return {
    ...(carePaused ? { carePaused: true } : {}),
    ...(sealed ? { sealedAssessment: true } : {}),
    ...(refusal ? { hasActiveRefusal: true } : {}),
    ...(returned ? { reentryTriggered: true } : {}),
    coldStartEmpty: coldStart,
    hasCurrentObject: input.hasCurrentObject,
    historyTurnCount: input.historyLength,
    ...(studyMethodTemplate ? { studyMethodTemplate } : {}),
  };
}

export const hasTeachingModelEffectHost = async (tx: ReadTransaction, slotKey: string) =>
  (await listEffectLabels(tx, 'session', slotKey)).has('teaching-model');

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
  if (
    job.slotType !== slotType ||
    ![methodName, confirmedTeachingMethod, learningToolsMethod].includes(job.deriver)
  ) {
    throw new Error('Unknown teaching method');
  }

  const host = studioHost(db);
  const learner = learnerId(ref.learner);
  const { slotKey } = job;
  let currentObject: OpenedCurrentLearningObject | undefined;
  let jit: Awaited<ReturnType<typeof prepareFirstTurnJit>>;
  let liveMemoryRevision: number | undefined;
  let learningMemory: MemoryPacket | undefined;
  let memoryScene: 'companion_turn' | 'classroom_prep' = 'companion_turn';
  let memoryTurn: string | undefined;
  let checkTurnAccount: (() => Promise<boolean>) | undefined;
  let attachmentOrigin: Submission | undefined;
  let turnPurpose = purpose;
  let authorizeWorkspaceRecipient: (() => Promise<void>) | undefined;

  const ledger = createTurnWitnessLedger<WorkspaceWitness, WorkspaceAssessmentBasis, RetentionBasis, MemoryPacket>({
    slotType,
    toInput: workspaceInput,
    proofKey: workspaceProofKey,
    canonicalKey: canonicalJsonString,
  });
  const {
    inputs, assessments, retention, externalWitnesses, learningReadBasis,
    trackExternal, trackRetention, trackFact, trackFeedback, trackWorkspace, trackMemory, keepLearningBasis,
  } = ledger;

  const maySend: ExternalSourceRecipient = (fact: FactSnapshot) =>
    fact.type !== 'companion.memory' || fact.ref.rev === liveMemoryRevision;

  const localRead = (
    stepKey: string,
    label: string,
    input: Json,
    readFn: (tx: ReadTransaction) => Promise<string>,
    authorize: (tx: DbTransaction) => Promise<void>,
  ) => recordLocalRead(db, { ...host.scope, ownerKind: 'session', ownerId: slotKey, stepKey, label, input }, readFn, authorize);

  const read = (id: string) =>
    host.snapshot(async tx => {
      const fact = await host.read(tx, purpose).fact(factId(id), { mode: 'following' });
      trackFact(id, fact);
      return fact.value;
    });

  const priorTurn = (id: string) =>
    host.snapshot(async tx => {
      const fact = await readOwnStudyTurn(tx, id);
      const teaching = fact.purpose.includes(purpose) || fact.purpose.includes('all');
      if (teaching) trackFact(id, fact);
      return { data: studyTurnForRouting(studyTurn(fact.value)), teaching };
    });

  async function readFeedback(tx: ReadTransaction, id: string, check: ExternalSourceCheck, prior?: Submission): Promise<HistoryReply<WorkspaceWitness> | undefined> {
    const { rows: [row] } = await readCurrentTeachingFeedback<TeachFeedback>(tx, slotType, id);
    if (!row) return;
    const manifest = parseManifest(row.manifest);
    const submission = prior ?? studyTurn((await readTeachingTurn(tx, id)).value);
    const authority = await teachingResultAuthority(tx, id, submission, manifest, workspaceGrantChecker(tx), check, undefined, 'history');
    return authority.state === 'authorized' && authority.memoryBasis
      ? {
          id: row.id,
          value: row.value as HistoryReply<WorkspaceWitness>['value'],
          manifest,
          memoryBasis: authority.memoryBasis,
        }
      : undefined;
  }

  const stale = (): never => {
    throw new ChangedEvidence();
  };
  const checkWorkspaceRecipient = async () => (authorizeWorkspaceRecipient ?? stale())();

  async function revalidateInputs(tx: ReadTransaction, use: 'publish' | 'dispatch' = 'publish') {
    if ((checkTurnAccount && !(await checkTurnAccount())) || (attachmentOrigin && !(await attachmentCurrent(tx, attachmentOrigin)))) {
      stale();
    }
    const resources = await externalSourceSendBasis(tx, externalWitnesses.values(), maySend).catch(stale);
    if (liveMemoryRevision !== undefined && (await currentMemory(tx)).revision !== liveMemoryRevision) stale();
    if (ledger.hasExpiredMemory(new Date().toISOString())) stale();
    if (jit) {
      await checkWorkspaceRecipient();
      if (!(await jitWitnessesCurrent(tx, jit.basis, maySend))) stale();
    }
    if (currentObject || assessments.size || retention.size) {
      await checkWorkspaceRecipient();
      for (const { slot } of assessments.values()) {
        if (!(await workspaceAssessmentBasis(tx, slot, maySend))) stale();
      }
      if (!(await verifyRetentionBases(tx, retention.values(), maySend))) stale();
    }
    const manifest = parseManifest({
      version: 1,
      learner,
      purpose: turnPurpose,
      gatherTick: await host.clock(tx),
      inputs: [...inputs.values()],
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
      const sourceIds = ledger.sourceIdsForDigest(feedback.workspaceBasis, memoryId);
      const summary = turnPurpose === purpose
        ? companionForegroundSummary(
            feedback as Parameters<typeof companionForegroundSummary>[0],
            sourceIds.length,
          )
        : undefined;
      const digest = summary ? buildForegroundDigest(job.slotKey, manifest.inputs, sourceIds, summary) : undefined;
      await storeSettledValue(
        tx,
        tick,
        {
          slotType,
          key: job.slotKey,
          id,
          deriver: job.deriver,
          scope: {},
          value: (digest ? { ...feedback, foregroundDigest: digest } : feedback) as Json,
          manifest,
          kind: 'carry',
        },
        { async onSlotChanged() {} },
      );
      await completeTurnStream(tx, job.slotKey);
      if (learningMemory) await recordTeachingMemoryUse(tx, memoryScene, job.slotKey, learningMemory, feedback);
      if (optedIn) await onTurnCompleted?.(tx, tick, job.slotKey);
    });

  const turnAbort = registerActiveTurn(slotKey);
  const cancelled = () => turnAbort.signal.aborted || isTurnCancelled(slotKey);
  if (cancelled()) { releaseActiveTurn(slotKey, turnAbort); return; }
  try {
    const { turn, submission } = await host.snapshot(async tx => {
      const turn = await readOwnStudyTurn(tx, slotKey);
      const submission = studyTurn(turn.value);
      if (submission.turnOnly) {
        turnPurpose = turnOnlyPurpose(slotKey);
        if (submission.sessionId !== slotKey || submission.parentId || !submission.attachment || !turn.purpose.includes(turnPurpose)) {
          stale();
        }
        const scoped = host.read(tx, turnPurpose);
        const material = submission.attachment!.id;
        for (const id of [material, factId(stableId('intake-document', material))]) {
          trackFact(id, await scoped.fact(id, { mode: 'following' }));
        }
      } else if (!turn.purpose.includes(purpose) && !turn.purpose.includes('all')) {
        stale();
      }
      return { turn, submission };
    });
    trackFact(turn.ref.id, turn);
    if (submission.memoryVersion === 1) memoryTurn = job.slotKey;

    const prepared = await prepareTeachingTurn(
      { submission, deriver: job.deriver, methodName, learningToolsMethod },
      {
        loadPriorTurn: priorTurn,
        requiresAccountConfirmation,
        resolveTask: turnTask,
        checkAttachmentCurrent: origin => host.snapshot(tx => attachmentCurrent(tx, origin)),
        loadSettings,
        workspaceRouteRevision,
      },
    );
    const { original, origin, learningV1, task, settings, checkWorkspaceRoute, authorizeWorkspace, grants, mcpServers } = prepared;
    attachmentOrigin = prepared.attachmentOrigin;
    checkTurnAccount = prepared.checkTurnAccount;
    authorizeWorkspaceRecipient = authorizeWorkspace;
    if (submission.workspaceRevision) maySend.recipientId = makeRecipientId(modelRecipientId(settings, submission.workspaceRevision));

    const onProgress = createTurnProgressHandler({
      learningV1,
      publishProgress: async progress => { if (!cancelled()) await publishTurnProgress(db, ref, job.slotKey, submission.sessionId, progress, validInputs); },
      recordReplyStarted: () =>
        localRead(
          'replying',
          companionReplyStartedLabel,
          {},
          async () => 'possible',
          async tx => {
            if (!(await readReadyWork(tx, ref))) stale();
          },
        ).then(() => {}),
    });

    let deltaSeq = 0;
    const runModelEffect = createTeachingModelEffect<ReadTransaction, DbTransaction>({
      purpose: turnPurpose,
      learningV1,
      settings,
      submission,
      grants,
      ledger,
      recipientId: () => maySend.recipientId,
      getJit: () => jit,
      getLearningMemoryContext: () => learningMemory?.context,
      loadSelected: () => host.snapshot(tx => externalSourceSendBasis(tx, externalWitnesses.values(), maySend)),
      confirmResources: async resources => {
        await confirmExternalSourceDispatch(db, resources as Parameters<typeof confirmExternalSourceDispatch>[1]).catch(stale);
      },
      validWorkInputs,
      loadSettings: () => loadSettings(task),
      jitCounterFor: current => studioJitCounter(jitCounters, current),
      checkWorkspaceRoute,
      checkProviderAccount: tx =>
        checkProviderAccount(
          tx,
          { providerId: submission.providerId ?? 'default', accountRevision: submission.accountRevision! },
          task,
        ),
      runEffect: (request, execute, authorize) =>
        runEffect(db, { learner, ownerKind: 'session', ownerId: slotKey, ...request }, execute, authorize),
      runDispatchTx: fn => host.lockedTx(fn),
      checkFreshEvidence: () => host.snapshot(validInputs).then(() => {}),
      isLifecycleError: error => error instanceof LifecycleError,
      signal: turnAbort.signal,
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
      type MemoryGatewayCallArgs = Omit<Parameters<typeof readMemoryGateway>[0], 'db' | 'scope' | 'intent' | 'maySend' | 'ownTurn' | 'authorize'>
        & Partial<Pick<Parameters<typeof readMemoryGateway>[0], 'scope' | 'intent'>>;
      const memoryGateway = async (
        overrides: MemoryGatewayCallArgs,
        required = true,
      ) => {
        if (overrides.expand && expandedMemoryRegion) return undefined;
        if (overrides.expand) expandedMemoryRegion = true;
        const packet = await readMemoryGateway({
          db,
          scope: memoryScopeForObject(currentObject),
          intent: 'tutoring',
          maySend,
          ...(memoryTurn ? { ownTurn: memoryTurn } : {}),
          authorize: authorizeMemory,
          ...overrides,
        });
        if (!packet && required) stale();
        if (packet) trackMemory(packet);
        return packet;
      };

      feedback = await executeCompanionTurn(
        {
          slotKey: job.slotKey,
          slotType,
          submission,
          learningV1,
          ...(memoryTurn ? { memoryTurn } : {}),
          ledger,
          ...(original.teaching && origin.attachment ? { attachment: origin.attachment } : {}),
          settings,
          grants,
          mcpServers,
          memoryId,
          ridingLesson,
          averageSpeed,
          onProgress,
          signal: turnAbort.signal,
          runEffect: runModelEffect,
          embedTexts: async (texts: readonly string[], inputType: 'query' | 'document') =>
            (await embedTextsLocal(texts, { inputType }))?.vectors ?? null,
          onTextDelta: async (delta: string) => {
            if (delta && !cancelled()) deltaSeq = await publishSessionDelta(db, submission.sessionId, job.slotKey, deltaSeq, delta).catch(() => deltaSeq + 1);
          },
          onActivity: activity => (cancelled() ? undefined : publishSessionActivity(db, submission.sessionId, job.slotKey, activity).catch(() => {})),
        },
        {
          loadClassroomAdjust: async () => {
            const classroom = submission.classroom!;
            const observed = await confirmExternalSourceRead(db, learner, (tx, check) =>
              Promise.all(
                classroom.evidence.map(
                  async itemRef =>
                    (await readClassroomMountEvidence(tx, submission.sessionId, classroom.evidenceTurn!, itemRef, check)) ?? stale(),
                ),
              ),
            );
            return host.snapshot(tx =>
              Promise.all(
                observed.map(async item => {
                  const basis = parseManifest(item.manifest).inputs;
                  const witnesses = await savedExternalSourceWitnesses(tx, basis);
                  let assessmentSlot: { slot_type: string; slot_key: string; derivationId: string } | undefined;
                  if (item.assessment && 'derivationId' in item.assessment && typeof item.assessment.derivationId === 'string') {
                    const slot = (await readDerivationSlot(tx, item.assessment.derivationId)) ?? stale();
                    assessmentSlot = {
                      slot_type: slot.slotType,
                      slot_key: slot.slotKey,
                      derivationId: item.assessment.derivationId,
                    };
                  }
                  return { ...item, basis, externalWitnesses: witnesses, ...(assessmentSlot ? { assessmentSlot } : {}) };
                }),
              ),
            );
          },
          getJitCounter: () => studioJitCounter(jitCounters, settings),
          prepareJit: async counter => {
            jit = await prepareFirstTurnJit(db, learner, job.slotKey, submission, settings, counter, {
              maySend,
              authorize: authorizeMemory,
            });
            currentObject = jit?.current;
            return jit;
          },
          loadCurrentObject: async () => {
            await authorizeWorkspace();
            currentObject = await host.snapshot(tx => readCurrentLearningObject(tx, submission.currentObject!, maySend));
            currentObject?.basis.forEach(trackExternal);
            return currentObject;
          },
          loadPreference: () =>
            host.snapshot(async tx => {
              const value = await currentMemory(tx);
              const legacyOnboarding = value.providerId === 'onboarding';
              if (
                !value.text ||
                (!legacyOnboarding && (value.endpoint !== settings.baseUrl || value.providerId !== settings.activeProviderId || value.protocol !== settings.protocol))
              ) {
                return;
              }
              const fact = await host.read(tx, purpose).fact(memoryId, { mode: 'following' });
              trackFact(memoryId, fact, 'pinned');
              liveMemoryRevision = value.revision;
              const mem = inputs.get(memoryId);
              return {
                text: value.text,
                ...(mem?.kind === 'fact'
                  ? { witness: { id: memoryId, rev: mem.rev, epoch: mem.accessEpoch, type: 'companion.memory' } }
                  : {}),
              };
            }),
          loadLearningMemory: async () => {
            const labels = await host.snapshot(tx => listEffectLabels(tx, 'session', job.slotKey));
            if (labels.has('teaching-model') && !labels.has('local:learning-memory')) return undefined;
            memoryScene = submission.classroom?.mode === 'start' ? 'classroom_prep' : 'companion_turn';
            learningMemory = await memoryGateway({
              maxBytes: 8192,
              scene: memoryScene,
              retrievalQuery: submission.answer ?? '',
              retrievalAnchors: currentObject?.basis.filter(ref => ref.type === 'content.asset').map(ref => ref.id) ?? [],
              owner: { kind: 'session', id: job.slotKey, step: 'memory' },
            });
            return learningMemory;
          },
          assembleContext: () =>
            host.snapshot(tx =>
              createLearnerContextAssembler(tx).assemble({
                surface: submission.classroom
                  ? (submission.classroom.mode === 'start' ? 'classroom_start' : submission.classroom.mode === 'adjust' ? 'classroom_adjust' : 'classroom_advance')
                  : 'copilot',
                privacyProfile: submission.turnOnly ? 'turn_only' : 'standard',
                purposeMask: [purpose],
                ...(submission.answer ? { query: submission.answer } : {}),
                ...(submission.currentObject ? { currentObject: { id: submission.currentObject.id, rev: submission.currentObject.rev, kind: submission.currentObject.kind ?? 'object' } } : {}),
                recipientCheck: async fact => maySend(fact),
                now: new Date().toISOString(),
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
              }),
            ),
          loadTeachingCraft: context =>
            host.snapshot(tx =>
              loadTeachingCraft(tx, {
                ...context,
                slotKey,
                sessionId: submission.sessionId,
                classroom: Boolean(submission.classroom),
                carePause,
                carePauseId: factId(stableId('care-pause', studioLearner)),
                classroomId: factId(stableId('classroom', submission.sessionId)),
                referenceIds: [
                  ...new Set(
                    [
                      submission.currentObject?.id,
                      origin.currentObject?.id,
                      submission.attachment?.id,
                      origin.attachment?.id,
                      ...context.priorReferenceIds,
                      ...(currentObject?.basis.map(w => w.id) ?? []),
                      ...(jit?.basis.map(w => w.id) ?? []),
                    ].filter((id): id is string => Boolean(id)),
                  ),
                ],
              }),
            ),
          expandLearningMemory: (expand, step) =>
            memoryGateway(
              { maxBytes: 16_384, expand, owner: { kind: 'session', id: job.slotKey, step: `memory-region:${step}` } },
              false,
            ),
          withHistoryRead: fn =>
            confirmExternalSourceRead(db, learner, (tx, check) =>
              fn({
                readPriorTurn: async id => {
                  const prior = await readTeachingTurn(tx, id)
                    .catch(e => (isFactReadDenied(e) && e.reason === 'purpose' ? undefined : Promise.reject(e)));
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
          isAssessmentSlot: isWorkspaceAssessmentSlot,
          isRetentionSlot: isRadarRetentionSlot,
          proofKey: workspaceProofKey,
          readToolContract: (stepKey, tool, version) =>
            localRead(
              stepKey,
              'local:tool-contract',
              { tool },
              async tx => ((await hasTeachingModelEffectHost(tx, slotKey)) ? 'legacy' : version),
              authorizeMemory,
            ),
          openWorkspace: ({ prior, beliefTools, jitBasis, learningMemoryBasis }) =>
            openWorkspaceTools({
              db,
              turn: job.slotKey,
              presentationManifest: validInputs,
              readArtifactAssessmentWitness,
              prior,
              currentObject,
              maySend,
              beliefTools,
              ...(submission.agentVersion === 2 ? { narrowSaves: true } : {}),
              draftBasis: ledger.draftBasis,
              ...(jitBasis ? { jitBasis } : {}),
              ...(learningV1 ? { learningBasis: () => [...learningReadBasis.values()] } : {}),
              pageBasis: ledger.pageBasis(job.slotKey, learningMemoryBasis, jitBasis),
              track: trackWorkspace,
              trackAssessment: ledger.trackAssessment,
              trackRetention,
              trackDiagnosis: ledger.markWorkspaceDispatch,
              authorize: authorizeLearning,
            }),
          openTurnMemory: ({ answer, beliefTools, workspace }) =>
            openTurnMemory({
              db,
              turn: memoryTurn!,
              answer,
              source: turnClaimWitness(turn),
              ...(currentObject ? { currentObject } : {}),
              authorize: authorizeMemory,
              ...(beliefTools
                ? { belief: { maySend, opened: citation => workspace?.openedBeliefEvidence(citation) ?? false } }
                : {}),
              retrieve: (query, step) =>
                memoryGateway({
                  intent: 'management',
                  maxBytes: 8192,
                  ...(beliefTools ? { beliefTools } : {}),
                  ...(query ? { query } : {}),
                  owner: { kind: 'session', id: job.slotKey, step: `retrieve-memory:${step}` },
                }).then(packet => packet!),
            }),
          recordLearningTracking: async () => {
            await localRead(
              'replying',
              companionReplyTrackingLabel,
              {},
              async tx => ((await hasTeachingModelEffectHost(tx, slotKey)) ? 'unknown' : 'tracked'),
              authorizeLearning,
            );
          },
          openLearningTools: ({ workspace, turnMemory, manageBeliefs, methodTemplates }) =>
            openLearningTools({
              db,
              turn: slotKey,
              workspace,
              maySend,
              manageBeliefs,
              methodTemplates,
              authorize: authorizeLearning,
              trackRetention,
              ...(externalSources ? { externalSources } : {}),
              track: w => {
                keepLearningBasis(w);
                trackWorkspace(w, true);
              },
              authorizeRemote: () =>
                confirmExternalSourceRead(db, learner, async (tx, check) => {
                  await authorizeLearning(tx);
                  await externalSourceSendBasis(tx, externalWitnesses.values(), maySend, check);
                  return true;
                }).catch(e =>
                  e instanceof ChangedEvidence || e instanceof TeachingError || isFactUnavailable(e) || e instanceof LifecycleError
                    ? false
                    : Promise.reject(e),
                ),
              onDelivered: turnMemory.onDelivered,
              saveBelief: (args, step) => turnMemory.execute('save_belief', args, step),
              async readContext(intent, step, expand, query) {
                const packet = await memoryGateway(
                  {
                    intent,
                    maxBytes: expand ? 16_384 : 8192,
                    beliefTools: true,
                    ...(expand ? { expand } : {}),
                    ...(query ? { query } : {}),
                    owner: { kind: 'session', id: slotKey, step: `context-v1:${step}` },
                  },
                  false,
                );
                if (!packet) return;
                if (intent === 'management') turnMemory.offerManagement(step, packet);
                packet.receipt.basis.forEach(keepLearningBasis);
                return packet.bundle;
              },
            }),
          parseClassroomReply: classroomReply,
          isMemoryConflict,
        },
      );
    } else {
      const selected = caseId(submission.caseId);
      if (selected !== 'independent' && selected !== 'workedExample') throw new Error('Unknown teaching case');
      feedback = await runIntroTeachingTurn(
        { selected, parentId: submission.parentId, answer: submission.answer, settings, signal: turnAbort.signal, onProgress, runEffect: runModelEffect },
        {
          loadParentReply: async parent => {
            const prior =
              (await confirmExternalSourceRead(db, learner, async (tx, check) => {
                const reply = await readFeedback(tx, parent, check);
                return reply && { reply, witnesses: await savedExternalSourceWitnesses(tx, [...reply.manifest.inputs] as Manifest['inputs']) };
              })) ?? stale();
            prior.witnesses.forEach(trackExternal);
            trackFeedback(parent, prior.reply);
            return prior.reply.value as unknown as Parameters<typeof runIntroTeachingTurn>[1] extends { loadParentReply: (p: string) => Promise<infer R> } ? R : never;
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
    if (isCrisis) await carePause?.pause(job.slotKey);
    if (cancelled()) return;
    await settle(feedback, submission.allowBackgroundUnderstanding === true && !isCrisis);
  } catch (error) {
    if (cancelled()) return;
    const failure = classifyTeachingFailure(error);
    if (!failure) throw error;
    await failTeachingWorkHost((r, fn) => failWork(db, r as WorkRef, fn), completeTurnStream, ref, job, failure);
  } finally {
    releaseActiveTurn(slotKey, turnAbort);
  }
}

export async function recordTerminalFailure(db: Db, ref: WorkRef) {
  const job = await readWork(db, ref);
  if (job) {
    await failTeachingWorkHost(
      (r, fn) => failWork(db, r as WorkRef, fn),
      completeTurnStream,
      ref,
      job,
      { status: 'failed', message: terminalRecoveryFailure },
    );
  }
}
