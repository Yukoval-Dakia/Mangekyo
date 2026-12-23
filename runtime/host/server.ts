import { hookSlot, onLearningChanges, onMasterySignals, relayHook } from './research/event-hooks.ts';
import {
  FACULTY_PREP_JOB_KIND, schedule_agent_job,
} from './research/schedule-agent-job.ts';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { Client, Connection } from '@temporalio/client';
import { resolveCodeSandboxRunner } from '@mangekyo/executor-code-sandbox';
import { readMineru, submitMineru } from '@mangekyo/executor-document-extraction/mineru';
import { createEmbeddingSyncScheduler } from '@mangekyo/executor-memory-engine/embedding-backfill';
import { createPythonDeriverHost } from '@mangekyo/python-deriver';
import { createSettingsUnderstandingTransport, isLocalZeroCostProvider } from '@mangekyo/teaching/authoring-shared';
import { createSessionCompactionPrewarmer } from '@mangekyo/teaching/session-compaction-cache';
import {
  capabilityTaskQueue, createLanePreemptionController, laneTaskQueue,
  startOrWakeFacultyOrchestrator, withActivityProgressPulse,
} from '@mangekyo/temporal';
import { runManagedTemporalWorkerLoop, type ManagedWorkerLane } from '@mangekyo/temporal/worker-loop';
import { currentWorkDelivery, workCancellationSignal, type WorkFailureCause } from '@mangekyo/temporal/worker';
import { createPgDb } from '@mangekyo/kernel/host-api';
import {
  attachPgNotificationListener, ensureDatabaseSchema, ExternalSourceTemporaryError,
  getDbNotificationBus, type DurableJobManager, WORK_OUTBOX_CHANNEL,
} from '@mangekyo/kernel/host-api';
import { deriveDeclarationSurface } from '@mangekyo/kernel';
import { startTeachingBackfill } from './knowledge/teaching-cascade.ts';
import { refreshCatalog } from './core/catalog-recovery.ts';
import { applyKernelSchema, ensureLearningRetrieval, workerStorage } from '@mangekyo/kernel/host-api';
import {
  acknowledgeStartedWork, authCleanupSlot, blockRoutedWork, ensureErasureFence, ensureRoutedTodoTrigger,
  executeAuthCleanup, finishWork, readWork, relayPending, type WorkRef,
} from '@mangekyo/kernel/host-api';
import { externalBlockDeriver } from '@mangekyo/module-capture/views/external-block-work';
import { questionVerificationType } from '@mangekyo/module-content/views/question-verification';
import { defaultRetentionMethod } from '@mangekyo/module-learner/views/retention';
import {
  artifactAssessmentSlot, createDefaultWorkbookAssessmentHost,
  defaultReadArtifactAssessmentWitness, executeArtifactAssessment, openCapturePapers, openClassrooms,
  openLibrary, openMemorize, openPracticeAdmission, openShadowAudio, openTakeaway,
  openWorkbook, openWorkbookAssessment, w3RoutePack, w5RoutePack, workbookAssessmentSlot, workbookBacktrace,
  workbookRubricAssessmentSlot,
  type ReadArtifactAssessmentWitness, type WorkbookAssessmentHost,
} from './classroom-workbook/index.ts';
import { sourceBuildId } from './core/build.ts';
import { openCarePause } from './core/care-pause.ts';
import { createStudioCommandHooks } from './core/command-hooks.ts';
import { executeExternalBlockWork, openStudioExternalSourceHost } from './core/external-source-host.ts';
import {
  confirmedTeachingMethod, learningToolsMethod, studioHost, studioLearner, studioModule,
} from './core/identity.ts';
import { openVisionIntakeWork, paperVisionDeriver, paperVisionSlot, visionIntakeRoute, visionIntakeSlot } from './core/intake-vision.ts';
import { cloudIntakeRoute, cloudIntakeSlot, openCloudIntakeWork, openIntake } from './core/intake.ts';
import { openOnboarding } from './core/onboarding.ts';
import { citationSigner, initCitationSigner, loadSettings, syncEnvModelWorkspaceAuthorization } from './core/settings.ts';
import { systemHealthRoutePack } from './core/system-health.ts';
import { systemReleaseRoutePack } from './core/system-release.ts';
import {
  executeQuestionVerification, gardeningRoutePack, openIqdb, openLocalQuestionEffects, openOrganizer,
  openRelationReview, openSilentGardening, openTextbook, parseAuthorRequest, textbookGenerateHandler, type TextbookPulseHost,
} from './knowledge/index.ts';
import { currentResearchSettings, initialResearchSettings } from './knowledge/research-settings.ts';
import { bindTtsCarePause } from './knowledge/tts-route.ts';
import { openFacultyBudget, resolveCruiseBudgetUsd } from './research/faculty-budget.ts';
import { createFacultyWakeHook, facultyWakeSlot } from './research/faculty-wake.ts';
import { openFacultyArtifacts } from './research/faculty-artifacts.ts';
import { FACULTY_CHILD_JOB_KIND, openFacultyOrchestrator, type FacultyOrchestrator } from './research/faculty-orchestrator.ts';
import {
  backgroundExtractionRecipient, bindLiftCommand, correctionRetestDeriver, createDefaultCorrectionAuthority,
  createModelCompetitionScheduler, createStudioPreSubmitAuthority,
  isRetentionSlot, openKnowledgeMaintenance, openPlaybookEffectiveness, openResearch, openRetention,
  openRetentionComparison, openStandingMandates, openTransparency, parseBootstrapRetry,
  reopenRetentionPairs, retentionComparisonWork, runWeeklyLiftV2, type UnderstandingTransport,
} from './research/index.ts';
import { openPlaybookDistiller, type LiftRecomputeResult } from './research/playbook-lift-runner.ts';
import type { StudioJitCounter } from './knowledge/learner-context.ts';
import { classroomJobHandlers, openStudioJobs } from './companion/classroom-jobs.ts';
import { serve } from './companion/http.ts';
import { openMemoryManagement } from './companion/memory-management.ts';
import { openStudio } from './companion/sessions.ts';
import { listenForSessionEvents, prepareSessionEvents } from './companion/stream.ts';
import { recordTerminalFailure, teach } from './companion/teach.ts';
import { openWorkspaceAccess } from './companion/workspace-access.ts';

const validPort = (raw: string | undefined, fallback: number, name: string) => {
  const n = raw !== undefined ? Number(raw) : fallback;
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} 无效`);
  return n;
};
const envOr = (name: string, fallback: string, valid: (v: string) => boolean, message: string) => {
  const value = process.env[name] || fallback;
  if (!valid(value)) throw new Error(message);
  return value;
};
const loadHostModule = async <T>(
  envName: string, exportName: string, errorMessage?: string, check?: (v: T) => boolean,
): Promise<T | undefined> => {
  const mod = process.env[envName];
  if (!mod) return undefined;
  const loaded = (await import(pathToFileURL(mod).href))[exportName] as T | undefined;
  if (errorMessage && (loaded === undefined || (check && !check(loaded)))) throw new Error(errorMessage);
  return loaded;
};

const port = validPort(process.env.MANGEKYO_PORT || undefined, 4317, 'MANGEKYO_PORT');
const pgEnv = ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE'].some(k => process.env[k] !== undefined);
const dbConfig: pg.ClientConfig | undefined = process.env.MANGEKYO_DATABASE_URL
  ? { connectionString: process.env.MANGEKYO_DATABASE_URL }
  : pgEnv
    ? {
        ...(process.env.PGHOST !== undefined && { host: process.env.PGHOST }),
        port: validPort(process.env.PGPORT, 5432, 'PGPORT'),
        ...(process.env.PGUSER !== undefined && { user: process.env.PGUSER }),
        password: process.env.PGPASSWORD ?? '',
        ...(process.env.PGDATABASE !== undefined && { database: process.env.PGDATABASE }),
      }
    : undefined;
if (!dbConfig) throw new Error('请通过 MANGEKYO_DATABASE_URL 或 PGHOST/PGUSER/PGDATABASE 指定 Mangekyō 的本地 PostgreSQL 数据库。');

const schema = envOr('MANGEKYO_DATABASE_SCHEMA', 'mangekyo_studio', v => /^[a-z][a-z0-9_]{0,62}$/.test(v), '数据库 schema 名称无效');
const mode = envOr('MANGEKYO_PROCESS', 'studio', v => ['studio', 'web', 'worker'].includes(v), 'MANGEKYO_PROCESS 必须是 studio、web 或 worker');

await initCitationSigner();
if (citationSigner.temporary)
  console.warn('本地凭据库不可写，引文签名已降级为进程临时密钥。重启或切换进程后请重新获取引文。');

const pool = new pg.Pool({
  ...dbConfig, connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000, options: `-c search_path=${schema},public`,
});
pool.on('error', error => console.error('[studio-pg] pool error', error.name));
const db = createPgDb(pool, { schema });
if (mode !== 'worker') {
  await ensureDatabaseSchema(pool, schema);
  await applyKernelSchema(db);
  await ensureLearningRetrieval(db);
  await ensureRoutedTodoTrigger(db);
  await prepareSessionEvents(db);
  await syncEnvModelWorkspaceAuthorization().catch(() => {});
}
const storeId = await workerStorage(db);
await ensureErasureFence(db);
const stopNotifications = await attachPgNotificationListener(db, () => new pg.Client(dbConfig), storeId);
const stopEvents = mode !== 'worker' ? await listenForSessionEvents(db) : undefined;

const [activity, capture, content, companion, learner, plan] = await Promise.all([
  studioModule('activity'), studioModule('capture'), studioModule('content'),
  studioModule('companion'), studioModule('learner'), studioModule('plan'),
]);
const declarationSurface = deriveDeclarationSurface([activity, capture, content, companion, learner, plan]);
const understandingTransport =
  (await loadHostModule<UnderstandingTransport>(
    'MANGEKYO_UNDERSTANDING_MODULE', 'understandingTransport', '宿主模块须导出 understandingTransport',
  )) ?? createSettingsUnderstandingTransport(() => loadSettings('background'), { maySend: backgroundExtractionRecipient });

const compactionPrewarmer = createSessionCompactionPrewarmer();
const rawCarePause = openCarePause(db, companion);
const carePause: typeof rawCarePause = {
  ...rawCarePause,
  async pause(requestKey, now) {
    compactionPrewarmer.invalidateAll();
    return rawCarePause.pause(requestKey, now);
  },
};
bindTtsCarePause(async () => (await carePause.read()).active);
const pythonHost = createPythonDeriverHost();
const silentGardening = openSilentGardening(db, {
  carePause, content, learner, companion, python: pythonHost, onMasterySignals,
});
const fallbackBudgetUsd = resolveCruiseBudgetUsd(process.env.MANGEKYO_CRUISE_BUDGET_USD);
const facultyBudget = openFacultyBudget(db, fallbackBudgetUsd);
const research = openResearch(
  db, activity, companion, understandingTransport,
  createDefaultCorrectionAuthority((tx, id, question) => workbook.issueCorrectionPractice(tx, id, question)),
  carePause, { fallbackBudgetUsd },
);
const embeddingSync = createEmbeddingSyncScheduler(db, studioLearner, {
  onSynced: r => console.log(`[embeddings] synced ${r.indexed} facts for ${r.model} (${r.dim}d, remaining=${r.remaining})`),
});
const facultyEnabled = async (tx: Parameters<typeof currentResearchSettings>[0]) =>
  (await currentResearchSettings(tx))?.enabled === true && !(await carePause.paused(tx));

const modelCompetitionSync = createModelCompetitionScheduler(db);
const afterFactUpdate: typeof research.activityChanged = async (tx, tick, changes) => {
  embeddingSync.trigger();
  await onLearningChanges(tx, tick, changes);
  modelCompetitionSync.notifyFactsChanged(changes);
};
const preemption = createLanePreemptionController();
const facultyFactWakes = createFacultyWakeHook({ preemption });
let runLiftBatch: (asOf: string, signal: AbortSignal) => Promise<readonly LiftRecomputeResult[]>;
const onStudioFactsChanged: typeof research.activityChanged = async (tx, tick, changes) => {
  if (
    changes.some(
      c =>
        c.kind === 'retract' ||
        c.kind === 'set_purpose' ||
        c.factType === 'companion.carePause' ||
        c.factType === 'companion.claim' ||
        c.factType === 'companion.memoryHold',
    )
  ) {
    compactionPrewarmer.invalidateAll();
  }
  await research.activityChanged(tx, tick, changes);
  await facultyFactWakes(tx, tick, changes);
  await afterFactUpdate(tx, tick, changes);
};

const iqdbHost = await openLocalQuestionEffects(process.env.MANGEKYO_IQDB_LOCAL_WASM);
const maintenance = openKnowledgeMaintenance(db, {
  verificationConfigured: Boolean(iqdbHost),
  content, activity, learner, carePause, silentGardening,
  runLift: (asOf, signal) => runLiftBatch(asOf, signal),
  afterFactsChanged: onStudioFactsChanged,
  reserveSpend: facultyBudget.reserve,
});
const studioHooks = createStudioCommandHooks({ afterFactsChanged: onStudioFactsChanged });
const rawIntake = openIntake(db, capture, content, studioHooks);
const intake: typeof rawIntake = {
  ...rawIntake,
  lifecycle: {
    ...rawIntake.lifecycle,
    async erase(...args) {
      compactionPrewarmer.invalidateAll();
      return rawIntake.lifecycle.erase(...args);
    },
  },
};
const cloudIntake = openCloudIntakeWork(db, intake, { submit: submitMineru, read: readMineru });
const visionIntake = openVisionIntakeWork(db, intake);
const capturePapers = openCapturePapers(db, capture, activity, studioHooks);
const assessmentHost = await loadHostModule<WorkbookAssessmentHost>(
  'MANGEKYO_WORKBOOK_ASSESSMENT_MODULE', 'workbookAssessmentHost', '自动评估宿主模块须导出 workbookAssessmentHost',
);
const codeSandbox = resolveCodeSandboxRunner()?.run;
const workbookAssessment = openWorkbookAssessment(db, {
  ...createDefaultWorkbookAssessmentHost(), ...(codeSandbox ? { runCodeSandbox: codeSandbox } : {}), ...(assessmentHost ?? {}),
  onCompleted: async (tx, tick, id) => {
    await research.assessmentCompleted(tx, tick, id);
    modelCompetitionSync.notifyFactsChanged([{ factType: workbookAssessmentSlot, kind: 'effective', ref: { id } }]);
  },
});
const retentionComparison = openRetentionComparison(db, pythonHost);
const configuredRetentionMethod = process.env.MANGEKYO_RETENTION_METHOD || defaultRetentionMethod;
const shadowRetentionMethod = configuredRetentionMethod === 'cognition@6.1' ? 'cognition@6' : 'cognition@6.1';
const shadowPrefix = shadowRetentionMethod === 'cognition@6' ? 'auto-shadow-v6-' : 'auto-shadow-v61-';
const retention = openRetention(db, activity, configuredRetentionMethod, pythonHost, key =>
  retentionComparison.start({ method: shadowRetentionMethod, keys: [key], requestId: shadowPrefix + key }).then(() => undefined),
);
const artifactWitness = mode === 'web'
  ? undefined
  : ((await loadHostModule<ReadArtifactAssessmentWitness>(
      'MANGEKYO_ARTIFACT_ASSESSMENT_MODULE', 'readArtifactAssessmentWitness',
      '作品评估宿主模块须导出 readArtifactAssessmentWitness', v => typeof v === 'function',
    )) ?? defaultReadArtifactAssessmentWitness);
const jitCounters: readonly StudioJitCounter[] = process.env.MANGEKYO_STUDIO_JIT_MODULE
  ? ((await loadHostModule<readonly StudioJitCounter[]>(
      'MANGEKYO_STUDIO_JIT_MODULE', 'studioJitCounters', '首轮计数模块须导出 studioJitCounters', Array.isArray,
    )) ?? [])
  : [];

const listenHost = process.env.MANGEKYO_HOST?.trim() || '127.0.0.1';
if (!['127.0.0.1', '::1', '0.0.0.0'].includes(listenHost)) throw new Error('MANGEKYO_HOST 仅允许 127.0.0.1、::1 或 0.0.0.0。');
const nonLocalHost = (process.env.MANGEKYO_ALLOWED_HOSTS ?? '')
  .split(',').map(h => h.trim().toLowerCase()).filter(Boolean)
  .some(h => !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(h));
if (
  ((listenHost === '0.0.0.0' && process.env.MANGEKYO_LOOPBACK_ONLY_PROXY !== '1') || nonLocalHost) &&
  !process.env.MANGEKYO_ACCESS_TOKEN?.trim()
) {
  throw new Error('非本机监听或放行外部 Host 时必须设置 MANGEKYO_ACCESS_TOKEN。');
}

const workbook = openWorkbook(db, activity, {
  onRubricGraded: id => modelCompetitionSync.notifyFactsChanged([
    { factType: workbookRubricAssessmentSlot, kind: 'effective', ref: { id } },
  ]),
  capture, assessment: workbookAssessment, pythonHost, verificationConfigured: Boolean(iqdbHost),
  context: { backtrace: workbookBacktrace, activePosttest: retention.activePosttest },
  preSubmit: createStudioPreSubmitAuthority(),
  onResearchFactsChanged: async (tx, tick, changes) => {
    await research.workbookChanged(tx, tick, changes);
    await afterFactUpdate(tx, tick, changes);
  },
});
const pulseHost: TextbookPulseHost = {
  python: pythonHost,
  backtrace: (tx, read, facts) =>
    workbookBacktrace(tx, read as unknown as Parameters<typeof workbookBacktrace>[1], facts) as unknown as ReturnType<
      TextbookPulseHost['backtrace']
    >,
};
const textbook = openTextbook(db, content, studioHooks, pulseHost, workbook.issueBank, { verificationConfigured: Boolean(iqdbHost) });
const iqdb = openIqdb(db, Boolean(iqdbHost), workbook.issueBank, content, studioHooks, activity, capture, {
  savePaper: workbook.save, pythonHost, mkxCanary: process.env.MANGEKYO_QUESTION_MKX === '1',
});
const onboarding = openOnboarding(db, { plan, content, companion, learner }, { hooks: studioHooks });
const classroom = openClassrooms(db, activity, studioHooks);
const durableJobs: DurableJobManager = openStudioJobs(db, {
  learner: studioLearner,
  handlers: {
    onboarding: { ...onboarding.durableHandler(), lane: 'user-async' },
    textbook_generate: textbookGenerateHandler(db, textbook),
    iqdb_author: {
      lane: 'user-async',
      prepare: async input => ({ requestId: parseAuthorRequest(input).requestId, input }),
      run: ctx => iqdb.author({ ...ctx.input, requestId: ctx.requestId }, ctx.signal),
    },
    ...classroomJobHandlers(db, classroom, () => durableJobs, preemption, facultyBudget.reserve),
    research_maintenance: {
      lane: 'bg-staff-speculative',
      prepare: async input => {
        parseBootstrapRetry(input.retryBootstrap, input.force === true || input.eventTrigger !== undefined);
        const requestId = typeof input.requestId === 'string' && input.requestId.trim() || crypto.randomUUID();
        return { requestId, input };
      },
      run: maintenance.runJob,
    },
    [FACULTY_CHILD_JOB_KIND]: { lane: 'bg-staff-speculative', run: ctx => faculty.durableHandlers[FACULTY_CHILD_JOB_KIND]!.run(ctx) },
  },
});

runLiftBatch = async (asOf, signal) =>
  (await runWeeklyLiftV2(
    {
      db, learner: studioLearner, python: pythonHost, hooks: studioHooks,
      reopenPairs: reopenRetentionPairs,
      executeCommand: bindLiftCommand(db, studioLearner, learner, studioHooks),
    },
    { asOf, signal },
  )).results;
const distillPlaybook = openPlaybookDistiller(db, learner, studioHooks, facultyEnabled, facultyBudget.reserve);
const facultyArtifacts = openFacultyArtifacts(
  db, content, companion, studioHooks, facultyEnabled, facultyBudget.reserve,
);
const faculty: FacultyOrchestrator = openFacultyOrchestrator({
  db, storeId, modules: [companion, learner, content, activity], jobs: durableJobs, preemption,
  flywheel: {
    schedule: async req =>
      req.entrypoint === 'intervention-lift-batch' ? (await maintenance.reviewLift(req.signal)) !== null
        : req.entrypoint === 'playbook-distiller' ? distillPlaybook(req) : false,
  },
  ...facultyArtifacts,
  cruiseBudgetUsd: fallbackBudgetUsd, reserveSpend: facultyBudget.reserve,
});
async function openWeb() {
  const rawStudio = await openStudio(db, activity, {
    jitCounters,
    enableJit: () =>
      studioHost(db).snapshot(
        async tx => !(await carePause.paused(tx)) && ((await currentResearchSettings(tx))?.jitPrep ?? initialResearchSettings().jitPrep),
      ),
  });
  const studio: typeof rawStudio = {
    ...rawStudio,
    async cancel(session) {
      compactionPrewarmer.invalidate(session, studioLearner);
      return rawStudio.cancel(session);
    },
  };
  const rawMemoryManagement = openMemoryManagement(db, activity, companion);
  const memoryManagement: typeof rawMemoryManagement = {
    ...rawMemoryManagement,
    async revokeSource(id, input) {
      compactionPrewarmer.invalidateAll();
      return rawMemoryManagement.revokeSource(id, input);
    },
    async manage(id, input) {
      compactionPrewarmer.invalidateAll();
      return rawMemoryManagement.manage(id, input);
    },
  };
  const rawWorkspace = openWorkspaceAccess(db, activity, content, capture, plan, onStudioFactsChanged);
  const workspace: typeof rawWorkspace = {
    ...rawWorkspace,
    async setProvider(id, input) {
      compactionPrewarmer.invalidateAll();
      return rawWorkspace.setProvider(id, input);
    },
    async setTeaching(id, input) {
      compactionPrewarmer.invalidateAll();
      return rawWorkspace.setTeaching(id, input);
    },
  };
  const student = {
    externalSources: openStudioExternalSourceHost(db, capture, { afterFactsChanged: onStudioFactsChanged }),
    textbook, workbook, intake, research, retention, retentionComparison, iqdb, carePause,
    declarationSurface, onboarding, maintenance, pythonHost, jobs: durableJobs,
    relationReview: openRelationReview(db, content, onStudioFactsChanged),
    takeaways: openTakeaway(db, activity, studioHooks),
    practiceAdmission: openPracticeAdmission(db, content, activity, createStudioCommandHooks()),
    organizer: openOrganizer(db, activity, plan, studioHooks, carePause, async () => {
      const settings = await loadSettings().catch(() => null);
      if (!settings?.providers.length || (!settings.apiKey && !isLocalZeroCostProvider(settings))) return true;
      return settings.apiKey
        ? false
        : fetch(settings.baseUrl, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(300) }).then(() => false, () => true);
    }, undefined, pythonHost),
    memoryManagement,
    capturePapers,
    workspace,
    transparency: openTransparency(db, pulseHost, undefined, { gardening: silentGardening.health, carePaused: carePause.paused }),
    routePacks: [
      w3RoutePack(db, workbook.issueBank),
      gardeningRoutePack(db, { carePause, content, learner, companion }),
      w5RoutePack(db, { pythonHost, hooks: studioHooks, ...(codeSandbox ? { runCodeSandbox: codeSandbox } : {}) }),
      openShadowAudio(db, [activity], studioHooks).routes,
      openMemorize(db, studioHooks).routes,
      systemReleaseRoutePack(db),
      systemHealthRoutePack(db, async () => { await workerStorage(db); }),
    ],
    playbooks: openPlaybookEffectiveness(db, learner),
    mandates: openStandingMandates(db, companion),
  };
  return serve(db, studio, openLibrary(db, capture, content, plan, learner), student, port).listen(
    port, listenHost, () => console.log('Mangekyō http://' + listenHost + ':' + port),
  );
}

const server = mode === 'worker' ? undefined : await openWeb();
if (server) {
  refreshCatalog(db, { learner: studioLearner });
  void startTeachingBackfill(db, studioHooks);
}
embeddingSync.trigger(true);
const signalStop = (fn: () => void) => {
  (['SIGTERM', 'SIGINT'] as const).forEach(sig => process.once(sig, fn));
};
const stopRuntime = async (closePython: boolean) => {
  compactionPrewarmer.invalidateAll();
  durableJobs.stop();
  embeddingSync.stop();
  modelCompetitionSync.stop();
  stopEvents?.();
  stopNotifications();
  if (!closePython) {
    server?.close(() => {
      void db.close();
    });
    return;
  }
  server?.close();
  await pythonHost.close();
  await db.close();
};

async function runWorkerLoop(signal: AbortSignal) {
  await research.reconcile();
  const withInteractive = async <T>(fn: () => Promise<T>): Promise<T> => {
    const release = preemption.beginInteractive();
    try {
      return await fn();
    } finally {
      release();
    }
  };
  const withPreemptible = async <T>(fn: (sig: AbortSignal) => Promise<T>, parentSignal = workCancellationSignal()): Promise<T> => {
    const reg = preemption.registerPreemptible(parentSignal);
    try {
      return await fn(reg.signal);
    } finally {
      reg.dispose();
    }
  };
  const queue = (process.env.MANGEKYO_TASK_QUEUE || 'mangekyo-studio') + '-' + storeId;
  const temporalAddress = process.env.TEMPORAL_ADDRESS || '127.0.0.1:7423';
  const temporalNamespace = process.env.TEMPORAL_NAMESPACE || 'default';
  const facultyRef = await faculty.requestOrchestratorRef();
  const coordinator = Object.assign(
    (async (request, sig) => {
      const decision = await research.advance(request, sig);
      if (decision.status === 'waiting' && !signal.aborted && !preemption.isInteractiveActive() &&
          (await maintenance.shouldAutoDispatch())) {
        await schedule_agent_job.enqueue(durableJobs, 'research_maintenance', {
          requestId: `auto-maint-${Math.floor(Date.now() / (30 * 60_000))}`, force: false,
        });
      }
      return decision;
    }) satisfies Parameters<typeof runManagedTemporalWorkerLoop>[0]['advanceCoordinator'],
    {
      faculty: {
        advance: (request: Parameters<FacultyOrchestrator['advance']>[0], sig: AbortSignal) =>
          request.orchestratorRef === facultyRef
            ? withPreemptible(active => faculty.advance(request, active), sig)
            : Promise.resolve({ status: 'disabled' as const }),
        runChild: (ref: string, sig: AbortSignal) => withPreemptible(active => faculty.runChild(ref, active), sig),
      },
    },
  );
  const pulse = <T>(fn: (sig: AbortSignal) => Promise<T>, sig = workCancellationSignal()) =>
    withActivityProgressPulse(() => fn(sig), { signal: sig });
  const executeResearch = (ref: WorkRef, terminal: boolean) => withPreemptible(sig => research.execute(ref, terminal, sig));
  const externalSources = openStudioExternalSourceHost(db, capture, { afterFactsChanged: onStudioFactsChanged });
  const teachWork = (ref: WorkRef) =>
    withInteractive(() =>
      pulse(() =>
        teach(
          db, ref, artifactWitness, jitCounters, research.turnCompleted,
          carePause, externalSources, compactionPrewarmer,
        ),
      ),
    );

  async function executeDefault(ref: WorkRef, terminal: boolean) {
    if (await executeResearch(ref, terminal)) return;
    const work = await readWork(db, ref);
    if (!work || [confirmedTeachingMethod, learningToolsMethod].includes(work.deriver)) return;
    const slotHandlers: Record<string, () => Promise<unknown>> = {
      [cloudIntakeSlot]: () => pulse(() => cloudIntake.execute(ref, terminal)),
      [paperVisionSlot]: () => pulse(sig => capturePapers.executePageVision(ref, terminal, sig, currentWorkDelivery())),
      [visionIntakeSlot]: () => pulse(sig => visionIntake.execute(ref, terminal, sig)),
      [workbookAssessmentSlot]: () => pulse(() => workbookAssessment.execute(ref, terminal)),
      [workbookRubricAssessmentSlot]: () => pulse(() => workbook.executeLegacyRubricWork(ref, terminal)),
      [questionVerificationType]: () => pulse(() => executeQuestionVerification(db, ref, iqdbHost, terminal)),
      [artifactAssessmentSlot]: () => pulse(() => executeArtifactAssessment(db, ref, terminal)),
      [retentionComparisonWork]: () => withPreemptible(() => retentionComparison.execute(ref, work.slotKey, terminal)),
    };
    await (
      slotHandlers[work.slotType] ??
      (isRetentionSlot(work.slotType) ? () => withPreemptible(() => retention.execute(ref, terminal))
        : terminal ? () => recordTerminalFailure(db, ref) : () => teachWork(ref))
    )();
  }

  const failDurableJob = (execRef: string, cause?: WorkFailureCause) =>
    durableJobs.failByExecutionRef(execRef, {
      code: cause === 'remote-unavailable' ? 'worker_unavailable' : 'job_retries_exhausted',
      message: '后台任务多次重试后仍未完成，请重试。', status: 503,
    }).then(() => undefined);
  const executeJob = (execRef: string, signal: AbortSignal) =>
    durableJobs.executeByExecutionRef(execRef, { signal }).then(() => undefined);
  const runDurable = (execRef: string, sig: AbortSignal) => pulse(() => executeJob(execRef, sig), sig);
  type Lane = ManagedWorkerLane<WorkRef, { deriver: string }>;
  type LaneKind = 'interactive-fast' | 'user-async' | 'bg-staff-speculative';
  const durableJobLane = (lane: LaneKind, runDurableJob: (execRef: string, sig: AbortSignal) => Promise<void>): Lane => ({
    queue: laneTaskQueue(queue, lane), route: undefined, lane, skipWorkRelay: true,
    run: async () => {}, runDurableJob, failDurableJob,
  });
  const capLane = (cap: string, deriver: string, lane: LaneKind, run: Lane['run'], extra?: Partial<Lane>): Lane => ({
    queue: capabilityTaskQueue(queue, cap), route: { deriver }, lane, run, ...extra,
  });

  const lanes: Lane[] = [
    { queue, route: undefined, run: executeDefault, failDurableJob },
    durableJobLane('interactive-fast', (execRef, sig) => withInteractive(() => runDurable(execRef, sig))),
    // Authoring reports real stream activity. An unconditional pulse here would mask a wedged generation.
    durableJobLane('user-async', executeJob),
    durableJobLane('bg-staff-speculative', (execRef, sig) => withPreemptible(active => runDurable(execRef, active), sig)),
    capLane('correction-retest-v1', correctionRetestDeriver, 'bg-staff-speculative', async (ref, terminal) => {
      await executeResearch(ref, terminal);
    }),
    ...([[confirmedTeachingMethod, 'teaching-confirmed-v1'], [learningToolsMethod, 'learning-tools-v1']] as const).map(([deriver, cap]) =>
      capLane(cap, deriver, 'interactive-fast', async (ref, terminal) => {
        if ((await readWork(db, ref))?.deriver !== deriver) return;
        await (terminal ? recordTerminalFailure(db, ref) : teachWork(ref));
      }),
    ),
    capLane('external-block-v1', externalBlockDeriver, 'user-async',
      (ref, terminal, cause) => pulse(() => executeExternalBlockWork(db, ref, terminal, cause)),
      { isRemoteUnavailable: e => e instanceof ExternalSourceTemporaryError },
    ),
    ...(await cloudIntake.prepareMineruLane()
      ? [capLane('ocr-v1', cloudIntakeRoute.deriver, 'user-async', (ref, terminal) => pulse(() => cloudIntake.execute(ref, terminal)))]
      : []),
    capLane('auth-cleanup-v1', authCleanupSlot, 'user-async',
      async (ref, terminal) => {
        if (terminal) {
          await blockRoutedWork(db, ref, 'auth_cleanup_failed', 'Auth cleanup retries were exhausted.');
          return;
        }
        const work = await readWork(db, ref);
        if (work?.slotType !== authCleanupSlot) return;
        await executeAuthCleanup(db, ref);
      }),
    capLane('paper-return-vision-v1', paperVisionDeriver, 'user-async',
      (ref, terminal) => pulse(sig => capturePapers.executePageVision(ref, terminal, sig, currentWorkDelivery()))),
    capLane('vision-ocr-v1', visionIntakeRoute.deriver, 'user-async',
      (ref, terminal) => pulse(sig => visionIntake.execute(ref, terminal, sig))),
  ];

  const bus = getDbNotificationBus(db);
  await runManagedTemporalWorkerLoop({
    workerConfig: {
      address: temporalAddress, namespace: temporalNamespace, buildId: process.env.MANGEKYO_BUILD_ID || (await sourceBuildId()),
    },
    activateLocalBuild: process.env.MANGEKYO_ACTIVATE_LOCAL_BUILD === '1',
    lanes, advanceCoordinator: coordinator,
    acknowledgeStartedWork: (id, route) => acknowledgeStartedWork(db, id, route),
    relayPending: async (dispatch, route) => {
      await relayPending(db, dispatch, route);
      if (!route) await faculty.ensureFacultyStarted(async (orchestratorRef, wakeRef) => {
        const connection = await Connection.connect({ address: temporalAddress });
        try {
          const client = new Client({ connection, namespace: temporalNamespace });
          await startOrWakeFacultyOrchestrator(client, orchestratorRef, wakeRef, { taskQueue: queue });
        } finally {
          await connection.close().catch(() => undefined);
        }
      });
    },
    relayDurableJobs: async (dispatch, lane) => {
      await durableJobs.relayPendingJobs(async job => {
        if (['research_maintenance', FACULTY_CHILD_JOB_KIND, FACULTY_PREP_JOB_KIND].includes(job.kind)) {
          if (!await schedule_agent_job.admit(db, durableJobs, { id: job.id, input: job.input ?? {} })) return;
        }
        await dispatch(job.executionRef!, job.lane);
      }, lane);
    },
    subscribeWake: onWake => bus.subscribe(bus.channelName(WORK_OUTBOX_CHANNEL), () => onWake(), { onConnected: onWake }),
    relayWake: async (client, ref, id) => {
      const work = await readWork(db, ref);
      if (!work) return true;
      if (work.slotType === hookSlot) return relayHook(db, durableJobs, work.slotKey, ref, id);
      if (work.slotType !== facultyWakeSlot) return research.relayWake(client, queue, ref, id);
      return faculty.relayWake(client, queue, work.slotKey, ref, id);
    },
    onStop: () => stopRuntime(true), signal,
  });
}

if (mode === 'web')
  signalStop(() => {
    void stopRuntime(false);
  });
else {
  const controller = new AbortController();
  const worker = runWorkerLoop(controller.signal);
  signalStop(() => controller.abort());
  if (mode === 'worker') await worker;
  else void worker.catch(() => {});
}
