import './register-services.ts';
import pg from 'pg';
import { pathToFileURL } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { runCodeSandbox } from '@mangekyo/executor-code-sandbox';
import { readMineru, submitMineru } from '@mangekyo/executor-document-extraction/mineru';
import { createEmbeddingSyncScheduler } from '../../executors/memory-engine/embedding-backfill.ts';
import { createPythonDeriverHost } from '../../executors/python-deriver/host.ts';
import { createSettingsUnderstandingTransport, isLocalZeroCostProvider } from '../../executors/teaching/authoring-shared.ts';
import { capabilityTaskQueue, createLanePreemptionController, laneTaskQueue, startOrWakeFacultyOrchestrator } from '../../executors/temporal/src/index.ts';
import { runManagedTemporalWorkerLoop, type ManagedWorkerLane } from '../../executors/temporal/src/worker-loop.ts';
import { workCancellationSignal, type WorkFailureCause } from '../../executors/temporal/src/worker.ts';
import { createPgDb } from '../../kernel/src/db/pg.ts';
import {
  attachPgNotificationListener,
  commandId,
  createAuthorizedFactReader,
  factId,
  getDbNotificationBus,
  openDurableJobs,
  readAvailable,
  stableId,
  type Json,
  WORK_OUTBOX_CHANNEL,
} from '../../kernel/src/host-api.ts';
import { deriveDeclarationSurface } from '../../kernel/src/index.ts';
import { applyKernelSchema, workerStorage } from '../../kernel/src/schema.ts';
import { acknowledgeStartedWork, ensureRoutedTodoTrigger, finishWork, readWork, relayPending, type WorkRef } from '../../kernel/src/work/index.ts';
import { enqueueWork } from '../../kernel/src/work/todos.ts';
import { newUlid } from '../../kernel/src/work/identity.ts';
import { ExternalSourceTemporaryError } from '../../kernel/src/host-api.ts';
import { externalBlockDeriver } from '../../modules/capture/external-block-work.ts';
import { captureSourceType, isExternalSourceData, sourceEnvelope } from '../../modules/capture/source.ts';
import { workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import { questionVerificationType } from '../../modules/content/question-verification.ts';
import { defaultRetentionMethod } from '../../modules/learner/retention.ts';
import {
  artifactAssessmentSlot, createAdversarialActivity, createDefaultWorkbookAssessmentHost,
  defaultReadArtifactAssessmentWitness, executeArtifactAssessment, openCapturePapers, openClassrooms,
  openLibrary, openMemorize, openPractice, openPracticeAdmission, openShadowAudio, openTakeaway,
  openWorkbook, openWorkbookAssessment, w3RoutePack, w5RoutePack, workbookAssessmentSlot,
  workbookBacktrace, type ReadArtifactAssessmentWitness, type WorkbookAssessmentHost,
} from '../classroom-workbook/index.ts';
import { sourceBuildId } from '../host-core/build.ts';
import { openCarePause } from '../host-core/care-pause.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { confirmedTeachingMethod, learningToolsMethod, studioHost, studioLearner, studioModule } from '../host-core/identity.ts';
import { cloudIntakeRoute, cloudIntakeSlot, mineruToken, openCloudIntakeWork } from '../host-core/intake-cloud.ts';
import { visionIntakeRoute, visionIntakeSlot } from '../host-core/intake-vision.ts';
import { bindTtsCarePause } from '../knowledge/tts-route.ts';
import { openVisionIntakeWork } from '../knowledge/intake-vision.ts';
import { openIntake } from '../host-core/intake.ts';
import { openOnboarding } from '../host-core/onboarding.ts';
import { loadSettings, syncEnvModelWorkspaceAuthorization } from '../host-core/settings.ts';
import { systemReleaseRoutePack } from '../host-core/system-release.ts';
import { executeExternalBlockWork, openStudioExternalSourceHost } from '../host-core/external-source-host.ts';
import {
  executeQuestionVerification, gardeningRoutePack,
  openIqdb, openLocalQuestionEffects, openOrganizer, openRelationReview, openSilentGardening,
  openTextbook, type TextbookPulseHost,
} from '../knowledge/index.ts';
import {
  backgroundExtractionRecipient, correctionRetestDeriver, createDefaultCorrectionAuthority, currentResearchSettings, initialResearchSettings,
  isRetentionSlot, openKnowledgeMaintenance, openResearch, openRetention, openRetentionComparison, runWeeklyLiftV2,
  bindLiftCommand, openPlaybookEffectiveness, openStandingMandates, openTransparency, retentionComparisonWork, type UnderstandingTransport,
} from '../research/index.ts';
import { FACULTY_CHILD_JOB_KIND, openFacultyOrchestrator, type FacultyFlywheelPort, type FacultyOrchestrator } from '../research/faculty-orchestrator.ts';
import type { LiftRecomputeResult } from '../research/playbook-lift-runner.ts';
import { openFacultyArtifacts } from '../research/faculty-artifacts.ts';
import { openPlaybookDistiller } from '../research/experience-compounding-playbooks.ts';
import type { StudioJitCounter } from './first-turn-jit.ts';
import { serve } from './http.ts';
import { openMemoryManagement } from './memory-management.ts';
import { openRecallHttp } from './recall.ts';
import { openStudio } from './sessions.ts';
import { listenForSessionEvents, prepareSessionEvents } from './stream.ts';
import { recordTerminalFailure, teach } from './teach.ts';
import { openWorkspaceAccess } from './workspace-access.ts';

const port = Number(process.env.MANGEKYO_PORT || 4317);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MANGEKYO_PORT 无效');
const connectionString = process.env.MANGEKYO_DATABASE_URL;
const pgEnv = ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE'].some(name => process.env[name] !== undefined);
const pgPort = pgEnv && process.env.PGPORT !== undefined ? Number(process.env.PGPORT) : 5432;
if (pgEnv && (!Number.isInteger(pgPort) || pgPort < 1 || pgPort > 65535)) throw new Error('PGPORT 无效');
const dbConfig: pg.ClientConfig | undefined = connectionString
  ? { connectionString }
  : pgEnv
    ? {
        ...(process.env.PGHOST !== undefined && { host: process.env.PGHOST }),
        port: pgPort,
        ...(process.env.PGUSER !== undefined && { user: process.env.PGUSER }),
        password: process.env.PGPASSWORD ?? '',
        ...(process.env.PGDATABASE !== undefined && { database: process.env.PGDATABASE }),
      }
    : undefined;
if (!dbConfig) {
  throw new Error('请通过 MANGEKYO_DATABASE_URL 或 PGHOST/PGUSER/PGDATABASE 指定 Mangekyō 的本地 PostgreSQL 数据库。');
}

const envOr = (name: string, fallback: string, valid: (v: string) => boolean, message: string) => {
  const value = process.env[name] || fallback;
  if (!valid(value)) throw new Error(message);
  return value;
};
const schema = envOr('MANGEKYO_DATABASE_SCHEMA', 'mangekyo_studio', v => /^[a-z][a-z0-9_]{0,62}$/.test(v), '数据库 schema 名称无效');
const mode = envOr('MANGEKYO_PROCESS', 'studio', v => ['studio', 'web', 'worker'].includes(v), 'MANGEKYO_PROCESS 必须是 studio、web 或 worker');

const pool = new pg.Pool({
  ...dbConfig,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 30_000,
  options: `-c search_path=${schema},public`,
});
pool.on('error', error => console.error('[studio-pg] pool error', error.name));
const db = createPgDb(pool, { schema });
if (mode !== 'worker') {
  await pool.query('CREATE SCHEMA IF NOT EXISTS ' + schema);
  await applyKernelSchema(db);
  await ensureRoutedTodoTrigger(db);
  await prepareSessionEvents(db);
  await syncEnvModelWorkspaceAuthorization().catch(() => {});
}
const storeId = await workerStorage(db);
const stopNotifications = await attachPgNotificationListener(db, () => new pg.Client(dbConfig), storeId);
const stopEvents = mode !== 'worker' ? await listenForSessionEvents(db) : undefined;

const loadHostModule = async <T>(
  envName: string,
  exportName: string,
  errorMessage?: string,
  check?: (loaded: T) => boolean,
): Promise<T | undefined> => {
  const mod = process.env[envName];
  if (!mod) return undefined;
  const loaded = (await import(pathToFileURL(mod).href))[exportName] as T | undefined;
  if (errorMessage && (loaded === undefined || (check && !check(loaded)))) throw new Error(errorMessage);
  return loaded;
};

const [activity, capture, content, companion, learner, plan] = await Promise.all([
  studioModule('activity'),
  studioModule('capture'),
  studioModule('content'),
  studioModule('companion'),
  studioModule('learner'),
  studioModule('plan'),
]);
const declarationSurface = deriveDeclarationSurface([activity, capture, content, companion, learner, plan]);
const understandingTransport = (await loadHostModule<UnderstandingTransport>(
  'MANGEKYO_UNDERSTANDING_MODULE',
  'understandingTransport',
  '宿主模块须导出 understandingTransport',
)) ?? createSettingsUnderstandingTransport(() => loadSettings('background'), { maySend: backgroundExtractionRecipient });

const carePause = openCarePause(db, companion);
bindTtsCarePause(async () => (await carePause.read()).active);
const silentGardening = openSilentGardening(db, {
  carePause,
  content,
  learner,
  companion,
  masterySnapshot: openTransparency(db).masterySnapshot,
});
const research = openResearch(db, activity, companion, understandingTransport, createDefaultCorrectionAuthority(), carePause);
const embeddingSync = createEmbeddingSyncScheduler(db, studioLearner, {
  onSynced: result =>
    console.log(`[embeddings] synced ${result.indexed} facts for ${result.model} (${result.dim}d, remaining=${result.remaining})`),
});
const pythonHost = createPythonDeriverHost();
const facultyWakeSlot = 'companion.facultyWake';
const facultyEvents = { connector: 'connector.delta', attempt: 'workbook.attempt' } as const;
const onStudioFactsChanged: typeof research.activityChanged = async (tx, tick, changes) => {
  await research.activityChanged(tx, tick, changes);
  if (changes.some(change => change.factType === captureSourceType || change.factType === workbookAttemptType) &&
      await facultyEnabled(tx)) {
    const read = createAuthorizedFactReader(tx, 'background-research', () => true);
    for (const change of changes) {
      if (change.kind !== 'create' && change.kind !== 'revise') continue;
      let event: (typeof facultyEvents)[keyof typeof facultyEvents];
      if (change.factType === captureSourceType) {
        const source = await readAvailable(() => read.fact(change.ref.id, { mode: 'following' }));
        if (!source || !isExternalSourceData(source.value)) continue;
        event = facultyEvents.connector;
      } else if (change.factType === workbookAttemptType) event = facultyEvents.attempt;
      else continue;
      await enqueueWork(tx, tick, { slotType: facultyWakeSlot, slotKey: `${event}:${change.ref.id}`, deriver: 'studio/faculty-wake-v1' });
    }
  }
  embeddingSync.trigger();
  maintenance.notifyFactsChanged(changes);
};
let scheduleMaintEvent: ((t: Parameters<typeof maintenance.triggerForEvent>[0]) => void) | undefined;
let runLiftBatch: (asOf: string, signal: AbortSignal) => Promise<readonly LiftRecomputeResult[]>;
const maintenance = openKnowledgeMaintenance(db, {
  content, activity, learner, runLift: (asOf, signal) => runLiftBatch(asOf, signal), carePause, afterFactsChanged: onStudioFactsChanged, silentGardening,
  scheduleTrigger: eventTrigger => scheduleMaintEvent?.(eventTrigger),
});
const captureHooks = createStudioCommandHooks({ afterFactsChanged: onStudioFactsChanged });
const intake = openIntake(db, capture, content, captureHooks);
const cloudIntake = openCloudIntakeWork(db, intake, { submit: submitMineru, read: readMineru });
const visionIntake = openVisionIntakeWork(db, intake);
const assessmentHost = await loadHostModule<WorkbookAssessmentHost>(
  'MANGEKYO_WORKBOOK_ASSESSMENT_MODULE',
  'workbookAssessmentHost',
  '自动评估宿主模块须导出 workbookAssessmentHost',
);
const sandboxImage = process.env.MANGEKYO_CODE_SANDBOX_IMAGE?.trim();
const codeSandbox: WorkbookAssessmentHost['runCodeSandbox'] = sandboxImage
  ? req => runCodeSandbox({ ...(req as Parameters<typeof runCodeSandbox>[0]), mode: 'container', containerImage: sandboxImage })
  : process.env.MANGEKYO_ALLOW_UNSAFE_PROCESS_SANDBOX === '1'
    ? (runCodeSandbox as NonNullable<WorkbookAssessmentHost['runCodeSandbox']>)
    : undefined;
const workbookAssessment = openWorkbookAssessment(db, {
  ...createDefaultWorkbookAssessmentHost(),
  ...(codeSandbox ? { runCodeSandbox: codeSandbox } : {}),
  ...(assessmentHost ?? {}),
});
const retentionComparison = openRetentionComparison(db, pythonHost);
const configuredRetentionMethod = process.env.MANGEKYO_RETENTION_METHOD || defaultRetentionMethod;
const shadowRetentionMethod = configuredRetentionMethod === 'cognition@6.1' ? 'cognition@6' : 'cognition@6.1';
const shadowPrefix = shadowRetentionMethod === 'cognition@6' ? 'auto-shadow-v6-' : 'auto-shadow-v61-';
const retention = openRetention(
  db,
  activity,
  configuredRetentionMethod,
  pythonHost,
  key => retentionComparison.start({ method: shadowRetentionMethod, keys: [key], requestId: shadowPrefix + key }).then(() => undefined),
);
const iqdbHost = await openLocalQuestionEffects(process.env.MANGEKYO_IQDB_LOCAL_WASM);
const artifactWitness = mode === 'web'
  ? undefined
  : ((await loadHostModule<ReadArtifactAssessmentWitness>(
      'MANGEKYO_ARTIFACT_ASSESSMENT_MODULE',
      'readArtifactAssessmentWitness',
      '作品评估宿主模块须导出 readArtifactAssessmentWitness',
      v => typeof v === 'function',
    )) ?? defaultReadArtifactAssessmentWitness);
const jitCounters: readonly StudioJitCounter[] = process.env.MANGEKYO_STUDIO_JIT_MODULE
  ? ((await loadHostModule<readonly StudioJitCounter[]>(
      'MANGEKYO_STUDIO_JIT_MODULE',
      'studioJitCounters',
      '首轮计数模块须导出 studioJitCounters',
      Array.isArray,
    )) as readonly StudioJitCounter[])
  : [];

const listenHost = process.env.MANGEKYO_HOST?.trim() || '127.0.0.1';
if (!['127.0.0.1', '::1', '0.0.0.0'].includes(listenHost)) {
  throw new Error('MANGEKYO_HOST 仅允许 127.0.0.1、::1 或 0.0.0.0。');
}
const nonLocalHost = (process.env.MANGEKYO_ALLOWED_HOSTS ?? '')
  .split(',')
  .map(h => h.trim().toLowerCase())
  .filter(Boolean)
  .some(h => !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(h));
if (((listenHost === '0.0.0.0' && process.env.MANGEKYO_LOOPBACK_ONLY_PROXY !== '1') || nonLocalHost)
  && !process.env.MANGEKYO_ACCESS_TOKEN?.trim()) {
  throw new Error('非本机监听或放行外部 Host 时必须设置 MANGEKYO_ACCESS_TOKEN。');
}

const activityHooks = createStudioCommandHooks({ afterFactsChanged: onStudioFactsChanged });
const workbook = openWorkbook(db, activity, {
  capture,
  assessment: workbookAssessment,
  context: { backtrace: workbookBacktrace, activePosttest: retention.activePosttest },
  onResearchFactsChanged: async (tx, tick, changes) => {
    await research.workbookChanged(tx, tick, changes);
    embeddingSync.trigger();
    maintenance.notifyFactsChanged(changes);
  },
  pythonHost,
});
const pulseHost: TextbookPulseHost = {
  python: pythonHost,
  backtrace: (tx, read, facts) =>
    workbookBacktrace(tx, read as unknown as Parameters<typeof workbookBacktrace>[1], facts) as unknown as ReturnType<TextbookPulseHost['backtrace']>,
};
const textbook = openTextbook(db, content, activityHooks, pulseHost, workbook.issueBank);
const iqdb = openIqdb(db, Boolean(iqdbHost), workbook.issueBank, content, activityHooks, activity, capture, {
  savePaper: workbook.save,
  pythonHost,
});
const onboarding = openOnboarding(db, { plan, content, companion, learner }, { hooks: activityHooks });
const durableJobs = openDurableJobs(db, {
  learner: studioLearner,
  handlers: {
    onboarding: { ...onboarding.durableHandler(), lane: 'user-async' },
    textbook_generate: { lane: 'user-async', run: ctx => textbook.generate({ ...ctx.input, requestId: ctx.requestId, learner: studioLearner }, ctx.signal) },
    iqdb_author: { lane: 'user-async', run: ctx => iqdb.author({ ...ctx.input, requestId: ctx.requestId }, ctx.signal) },
    adversarial_activity: { ...createAdversarialActivity(db).durableHandler(), lane: 'interactive-fast' },
    classroom_prep: { lane: 'user-async', run: ctx => openClassrooms(db, activity, activityHooks).prepInBackground({ ...ctx.input, requestId: ctx.requestId, jobId: `job-${ctx.requestId}` }) },
    research_maintenance: {
      lane: 'bg-staff-speculative',
      run: ctx => maintenance.run({ force: ctx.input.force !== false, signal: ctx.signal, ...(typeof ctx.input.eventTrigger === 'string' ? { eventTrigger: ctx.input.eventTrigger as Parameters<typeof maintenance.triggerForEvent>[0] } : {}) }),
    },
    [FACULTY_CHILD_JOB_KIND]: {
      lane: 'bg-staff-speculative',
      run: ctx => faculty.durableHandlers[FACULTY_CHILD_JOB_KIND]!.run(ctx),
    },
  },
});
const liftCommandHooks = createStudioCommandHooks({ afterFactsChanged: onStudioFactsChanged });
runLiftBatch = async (asOf, signal) => (await runWeeklyLiftV2({
  db,
  learner: studioLearner,
  python: pythonHost,
  hooks: liftCommandHooks,
  executeCommand: bindLiftCommand(db, studioLearner, learner, liftCommandHooks),
}, { asOf, signal })).results;

const facultyEnabled = async (tx: Parameters<typeof currentResearchSettings>[0]) =>
  (await currentResearchSettings(tx))?.enabled === true && !(await carePause.paused(tx));
const distillPlaybook = openPlaybookDistiller(db, learner, liftCommandHooks, facultyEnabled);
const facultyFlywheel: FacultyFlywheelPort = {
  schedule: async request => {
    if (request.entrypoint === 'intervention-lift-batch') return await maintenance.reviewLift(request.signal) !== null;
    if (request.entrypoint === 'playbook-distiller') return distillPlaybook(request);
    return false;
  },

};
const faculty: FacultyOrchestrator = openFacultyOrchestrator({
  db,
  modules: [companion, learner, content, activity],
  jobs: durableJobs,
  flywheel: facultyFlywheel,
  ...openFacultyArtifacts(db, content, companion, liftCommandHooks, facultyEnabled),
  cruiseBudgetUsd: 1,
  isResearchEnabled: facultyEnabled,
});
scheduleMaintEvent = eventTrigger =>
  void durableJobs.start('research_maintenance', { requestId: `event-maint-${eventTrigger}-${Math.floor(Date.now() / 5_000)}`, force: false, eventTrigger }).catch(() => undefined);

async function openWeb() {
  const recall = openRecallHttp(db, activity, createStudioCommandHooks());
  const studio = await openStudio(db, activity, {
    projectRecall: recall.project,
    jitCounters,
    enableJit: () => studioHost(db).snapshot(async tx =>
      !(await carePause.paused(tx)) && ((await currentResearchSettings(tx))?.jitPrep ?? initialResearchSettings().jitPrep)),
  });
  const shadowLoop = openShadowAudio(db, [activity], activityHooks);

  const student = {
    externalSources: openStudioExternalSourceHost(db, capture, { afterFactsChanged: onStudioFactsChanged }),
    textbook,
    relationReview: openRelationReview(db, content, onStudioFactsChanged),
    workbook,
    takeaways: openTakeaway(db, activity, activityHooks),
    practiceAdmission: openPracticeAdmission(db, content, activity, createStudioCommandHooks()),
    organizer: openOrganizer(db, activity, plan, activityHooks, carePause, async () => {
      const settings = await loadSettings().catch(() => null);
      if (!settings?.providers.length || (!settings.apiKey && !isLocalZeroCostProvider(settings))) return true;
      return settings.apiKey
        ? false
        : fetch(settings.baseUrl, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(300) })
            .then(() => false, () => true);
    }),
    memoryManagement: openMemoryManagement(db, activity, companion),
    intake,
    capturePapers: openCapturePapers(db, capture, activity, captureHooks),
    workspace: openWorkspaceAccess(db, activity, content, capture, plan, onStudioFactsChanged),
    research,
    recall,
    retention,
    retentionComparison,
    iqdb,
    transparency: openTransparency(db, pulseHost, undefined, { gardening: silentGardening.health }),
    carePause,
    declarationSurface,
    routePacks: [
      w3RoutePack(db, workbook.issueBank, { jobs: durableJobs }),
      gardeningRoutePack(db, { carePause, content, learner, companion }),
      w5RoutePack(db, { pythonHost, hooks: activityHooks, ...(codeSandbox ? { runCodeSandbox: codeSandbox } : {}) }),
      shadowLoop.routes,
      openMemorize(db, activityHooks).routes,
      systemReleaseRoutePack(db),
    ],
    onboarding,
    maintenance,
    playbooks: openPlaybookEffectiveness(db, learner),
    mandates: openStandingMandates(db, companion),
    pythonHost,
    jobs: durableJobs,
  };
  return serve(db, studio, openLibrary(db, capture, content, plan, learner), openPractice(db, activity), student, port)
    .listen(port, listenHost, () => console.log('Mangekyō http://' + listenHost + ':' + port));
}

const server = mode === 'worker' ? undefined : await openWeb();
embeddingSync.trigger(true);
const signalStop = (fn: () => void) => {
  process.once('SIGTERM', fn);
  process.once('SIGINT', fn);
};

async function runWorkerLoop(signal: AbortSignal) {
  await research.reconcile();
  const preemption = createLanePreemptionController();
  const withInteractive = async <T>(fn: () => Promise<T>): Promise<T> => {
    const release = preemption.beginInteractive();
    try { return await fn(); } finally { release(); }
  };
  const withPreemptible = async <T>(fn: (sig: AbortSignal) => Promise<T>, parentSignal = workCancellationSignal()): Promise<T> => {
    const reg = preemption.registerPreemptible(parentSignal);
    try { return await fn(reg.signal); } finally { reg.dispose(); }
  };
  const advanceWithMaintenance: Parameters<typeof runManagedTemporalWorkerLoop>[0]['advanceCoordinator'] = async (request, sig) => {
    const decision = await research.advance(request, sig);
    if (decision.status === 'waiting' && !signal.aborted && !preemption.isInteractiveActive()) {
      const bucket = Math.floor(Date.now() / (15 * 60_000));
      void durableJobs.start('research_maintenance', { requestId: `auto-maint-${bucket}`, force: false }).catch(() => undefined);
    }
    return decision;
  };
  const queue = (process.env.MANGEKYO_TASK_QUEUE || 'mangekyo-studio') + '-' + storeId;
  const temporalAddress = process.env.TEMPORAL_ADDRESS || '127.0.0.1:7423';
  const temporalNamespace = process.env.TEMPORAL_NAMESPACE || 'default';
  const coordinator = Object.assign(advanceWithMaintenance, {
    faculty: {
      advance: (request: Parameters<FacultyOrchestrator['advance']>[0], sig: AbortSignal) =>
        withPreemptible(active => faculty.advance(request, active), sig),
      runChild: (ref: string, sig: AbortSignal) => withPreemptible(active => faculty.runChild(ref, active), sig),
    },
  });
  const facultyRef = faculty.requestOrchestratorRef();
  const withFacultyClient = async (run: (client: Client) => Promise<unknown>) => {
    const connection = await Connection.connect({ address: temporalAddress });
    try {
      await run(new Client({ connection, namespace: temporalNamespace }));
    } finally {
      await connection.close();
    }
  };
  const ensureFacultyStarted = async () => {
    const enabled = await studioHost(db).snapshot(async tx => (await currentResearchSettings(tx))?.enabled === true);
    if (enabled) await withFacultyClient(client => startOrWakeFacultyOrchestrator(client, facultyRef, newUlid(), { taskQueue: queue }));
  };
  let facultyStarted = false;
  const executeResearch = (ref: WorkRef, terminal: boolean) => withPreemptible(sig => research.execute(ref, terminal, sig));
  const externalSources = openStudioExternalSourceHost(db, capture, { afterFactsChanged: research.activityChanged });
  const teachWork = (ref: WorkRef) => withInteractive(() => teach(db, ref, artifactWitness, jitCounters, research.turnCompleted, carePause, externalSources));

  async function executeDefault(ref: WorkRef, terminal: boolean) {
    if (await executeResearch(ref, terminal)) return;
    const work = await readWork(db, ref);
    if (!work || [confirmedTeachingMethod, learningToolsMethod].includes(work.deriver)) return;
    const run = work.slotType === cloudIntakeSlot
      ? () => cloudIntake.execute(ref, terminal)
      : work.slotType === visionIntakeSlot
        ? () => visionIntake.execute(ref, terminal, workCancellationSignal())
        : work.slotType === workbookAssessmentSlot
          ? () => workbookAssessment.execute(ref, terminal)
          : work.slotType === questionVerificationType
            ? () => executeQuestionVerification(db, ref, iqdbHost, terminal)
            : work.slotType === artifactAssessmentSlot
              ? () => executeArtifactAssessment(db, ref, terminal)
              : work.slotType === retentionComparisonWork
                ? () => withPreemptible(() => retentionComparison.execute(ref, work.slotKey, terminal))
                : isRetentionSlot(work.slotType)
                  ? () => withPreemptible(() => retention.execute(ref, terminal))
                  : terminal
                    ? () => recordTerminalFailure(db, ref)
                    : () => teachWork(ref);
    await run();
  }

  const protectedLanes = [
    [confirmedTeachingMethod, 'teaching-confirmed-v1'],
    [learningToolsMethod, 'learning-tools-v1'],
  ] as const;
  const failDurableJob = (execRef: string, cause?: WorkFailureCause) =>
    durableJobs.failByExecutionRef(execRef, {
      code: cause === 'remote-unavailable' ? 'worker_unavailable' : 'job_retries_exhausted',
      message: '后台任务多次重试后仍未完成，请重试。',
      status: 503,
    }).then(() => undefined);
  const lanes: ManagedWorkerLane<WorkRef, { deriver: string }>[] = [
    { queue, route: undefined, run: executeDefault, failDurableJob },
    {
      queue: laneTaskQueue(queue, 'interactive-fast'),
      route: undefined,
      lane: 'interactive-fast',
      skipWorkRelay: true,
      run: async () => {},
      runDurableJob: (execRef, sig) => withInteractive(() => durableJobs.executeByExecutionRef(execRef, { signal: sig }).then(() => undefined)),
      failDurableJob,
    },
    {
      queue: laneTaskQueue(queue, 'user-async'),
      route: undefined,
      lane: 'user-async',
      skipWorkRelay: true,
      run: async () => {},
      runDurableJob: (execRef, sig) => durableJobs.executeByExecutionRef(execRef, { signal: sig }).then(() => undefined),
      failDurableJob,
    },
    {
      queue: laneTaskQueue(queue, 'bg-staff-speculative'),
      route: undefined,
      lane: 'bg-staff-speculative',
      skipWorkRelay: true,
      run: async () => {},
      runDurableJob: (execRef, sig) => {
        const reg = preemption.registerPreemptible(sig);
        return durableJobs.executeByExecutionRef(execRef, { signal: reg.signal }).then(() => undefined).finally(() => reg.dispose());
      },
      failDurableJob,
    },
    {
      queue: capabilityTaskQueue(queue, 'correction-retest-v1'),
      route: { deriver: correctionRetestDeriver },
      lane: 'bg-staff-speculative',
      async run(ref, terminal) {
        await executeResearch(ref, terminal);
      },
    },
    ...protectedLanes.map(([deriver, lane]) => ({
      queue: capabilityTaskQueue(queue, lane),
      route: { deriver },
      lane: 'interactive-fast' as const,
      async run(ref: WorkRef, terminal: boolean) {
        if ((await readWork(db, ref))?.deriver !== deriver) return;
        await (terminal ? recordTerminalFailure(db, ref) : teachWork(ref));
      },
    })),
    {
      queue: capabilityTaskQueue(queue, 'external-block-v1'),
      route: { deriver: externalBlockDeriver },
      lane: 'user-async',
      isRemoteUnavailable: e => e instanceof ExternalSourceTemporaryError,
      run: (ref: WorkRef, terminal: boolean, cause?: WorkFailureCause) => executeExternalBlockWork(db, ref, terminal, cause),
    },
    ...(mineruToken() ? [{ queue: capabilityTaskQueue(queue, 'ocr-v1'), route: cloudIntakeRoute, lane: 'user-async' as const, run: cloudIntake.execute }] : []),
    {
      queue: capabilityTaskQueue(queue, 'vision-ocr-v1'),
      route: visionIntakeRoute,
      lane: 'user-async',
      run: (ref: WorkRef, terminal: boolean) => visionIntake.execute(ref, terminal, workCancellationSignal()),
    },
  ];
  const bus = getDbNotificationBus(db);
  await runManagedTemporalWorkerLoop({
    workerConfig: {
      address: temporalAddress,
      namespace: temporalNamespace,
      buildId: process.env.MANGEKYO_BUILD_ID || (await sourceBuildId()),
    },
    activateLocalBuild: process.env.MANGEKYO_ACTIVATE_LOCAL_BUILD === '1',
    lanes,
    advanceCoordinator: coordinator,
    acknowledgeStartedWork: (id, route) => acknowledgeStartedWork(db, id, route),
    relayPending: async (dispatch, route) => {
      await relayPending(db, dispatch, route);
      if (!route && !facultyStarted) {
        await ensureFacultyStarted();
        facultyStarted = true;
      }
    },
    relayDurableJobs: async (dispatch, lane) => {
      await durableJobs.relayPendingJobs(job => dispatch(job.executionRef!, job.lane), lane);
    },
    subscribeWake: onWake => bus.subscribe(bus.channelName(WORK_OUTBOX_CHANNEL), () => onWake(), { onConnected: onWake }),
    relayWake: async (client, ref, id) => {
      const work = await readWork(db, ref);
      if (!work) return true;
      if (work.slotType !== facultyWakeSlot) return research.relayWake(client, queue, ref, id);
      const [kind, sourceId] = work.slotKey.split(':');
      if (sourceId && (kind === facultyEvents.connector || kind === facultyEvents.attempt)) {
        const event = await studioHost(db).snapshot(async tx => {
          const read = createAuthorizedFactReader(tx, 'background-research', () => true);
          const source = await readAvailable(() => read.fact(factId(sourceId), { mode: 'following' }));
          if (!source) return null;
          if (source.type === captureSourceType && isExternalSourceData(source.value)) {
            const envelope = sourceEnvelope(source.value);
            return { kind, summary: [envelope.connectorId, envelope.unit.title].filter(Boolean).join(' ') };
          }
          return { kind, summary: kind };
        });
        if (event) await faculty.wakeOnEvent(client, queue, id, event);
      }
      await acknowledgeStartedWork(db, id);
      await finishWork(db, ref);
      return true;
    },
    onStop: async () => {
      durableJobs.stop();
      embeddingSync.stop();
      stopEvents?.();
      stopNotifications();
      server?.close();
      await pythonHost.close();
      await db.close();
    },
    signal,
  });
}

if (mode === 'web') {
  signalStop(() => {
    durableJobs.stop();
    embeddingSync.stop();
    stopEvents?.();
    stopNotifications();
    server?.close(() => {
      void db.close();
    });
  });
} else {
  const controller = new AbortController();
  const worker = runWorkerLoop(controller.signal);
  signalStop(() => {
    controller.abort();
    void worker;
  });
  if (mode === 'worker') await worker;
  else void worker.catch(() => {});
}
