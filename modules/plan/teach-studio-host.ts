import {
  readCurrentTeachingFeedback,
  derivationId,
  factId,
  isFactReadDenied,
  isFactUnavailable,
  learnerId,
  LifecycleError,
  listEffectLabels,
  parseManifest,
  readDerivationSlot,
  stableId,
  turnOnlyPurpose,
  type storeSettledValue,
  type DbTransaction,
  type FactId,
  type FactSnapshot,
  type Json,
  type LearnerId,
  type Manifest,
  type ReadContext,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel';


export const hasTeachingModelEffectHost = async (tx: ReadTransaction, slotKey: string) =>
  (await listEffectLabels(tx, 'session', slotKey)).has('teaching-model');

export type TeachStudioWorkRef = {
  readonly learner: string;
  readonly workId: string;
  readonly generation: string;
};

export type TeachStudioFeedback = {
  readonly workspaceBasis?: readonly { id: string }[];
  readonly carePause?: unknown;
  readonly [key: string]: unknown;
};

export type TeachStudioPorts<
  SubmissionT extends {
    caseId: string;
    sessionId: FactId;
    parentId: FactId | null;
    answer: string | null;
    turnOnly?: true;
    memoryVersion?: number;
    agentVersion?: number;
    workspaceRevision?: string;
    providerId?: string;
    accountRevision?: string;
    allowBackgroundUnderstanding?: boolean;
    currentObject?: { id: string; rev: number; kind: string; basisDigest?: string };
    attachment?: { id: FactId };
    classroom?: { mode?: string; evidence: readonly unknown[]; evidenceTurn?: FactId };
  },
  SettingsT extends { baseUrl: string; activeProviderId: string; protocol: string },
  WitnessT extends { id: string; rev: number; type: string; epoch: string },
  AssessmentBasisT extends { slot: unknown },
  RetentionBasisT,
  MemoryPacketT extends {
    context: string;
    bundle: unknown;
    receipt: { basis: readonly WitnessT[]; sent?: unknown };
  },
  CurrentObjT extends { root: { id: string; rev: number }; basis: readonly WitnessT[] },
  JitT extends { basis: readonly WitnessT[]; current?: CurrentObjT | undefined },
  CheckT,
  LedgerT extends {
    inputs: Map<string, Manifest['inputs'][number]>;
    assessments: Map<string, AssessmentBasisT>;
    retention: Map<string, RetentionBasisT>;
    notionWitnesses: Map<string, WitnessT>;
    learningReadBasis: Map<string, WitnessT>;
    draftBasis: () => readonly { id: FactId; rev: number; epoch: Tick }[];
    pageBasis: (turn: string, memBasis?: readonly WitnessT[], jitBasis?: readonly WitnessT[]) => readonly WitnessT[];
    sourceIdsForDigest: (basis: TeachStudioFeedback['workspaceBasis'], memoryId: FactId) => string[];
    hasExpiredMemory: (nowIso: string) => boolean;
    markWorkspaceDispatch: () => void;
    trackNotion: (w: WitnessT) => void;
    trackRetention: (b: RetentionBasisT) => void;
    trackFact: (id: string, fact: FactSnapshot, mode?: 'pinned' | 'following') => void;
    trackFeedback: (id: string, reply: { id: string; manifest: Manifest; memoryBasis: { ids: ReadonlySet<string>; objects: readonly WitnessT[] } }) => void;
    trackWorkspace: (w: WitnessT, keep?: true) => void;
    trackAssessment: (b: AssessmentBasisT) => void;
    trackMemory: (p: MemoryPacketT) => void;
    keepLearningBasis: (w: WitnessT) => void;
  },
> = {
  readonly studioLearner: LearnerId;
  readonly purpose: string;
  readonly slotType: string;
  readonly methodName: string;
  readonly confirmedTeachingMethod: string;
  readonly learningToolsMethod: string;
  readonly memoryId: FactId;
  readonly companionReplyStartedLabel: string;
  readonly companionReplyTrackingLabel: string;
  readonly terminalRecoveryFailure: string;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly lockedTx: <T>(run: (tx: DbTransaction) => Promise<T>) => Promise<T>;
  readonly clock: (tx: ReadTransaction) => Promise<Tick>;
  readonly readForPurpose: (tx: ReadTransaction, use?: string) => ReadContext;
  readonly readWork: (ref: TeachStudioWorkRef) => Promise<{ slotType: string; slotKey: string; deriver: string } | null | undefined>;
  readonly readReadyWork: (tx: ReadTransaction, ref: TeachStudioWorkRef) => Promise<unknown>;
  readonly finishWork: (ref: TeachStudioWorkRef, onFinish: (tx: DbTransaction, tick: Tick) => Promise<void>) => Promise<boolean>;
  readonly failTeachingWork: (
    ref: TeachStudioWorkRef, job: { slotType: string; slotKey: string },
    error: { status: 'failed' | 'unknown'; message: string },
  ) => Promise<void>;
  readonly publishFeedback: (tx: DbTransaction, tick: Tick, selection: Parameters<typeof storeSettledValue>[2]) => Promise<void>;
  readonly recordLocalRead: (
    slotKey: string,
    stepKey: string,
    label: string,
    input: Json,
    read: (tx: ReadTransaction) => Promise<string>,
    authorize: (tx: DbTransaction) => Promise<void>,
  ) => Promise<string>;
  readonly runEffect: (
    learner: LearnerId,
    slotKey: string,
    request: Record<string, unknown>,
    execute: (id: string, check: (tx: DbTransaction) => Promise<void>) => Promise<Json>,
    authorize?: (tx: ReadTransaction) => Promise<void>,
  ) => Promise<unknown>;
  readonly bindSources: (tx: DbTransaction, ref: TeachStudioWorkRef, manifest: Manifest, attachmentId?: FactId) => Promise<void>;
  readonly createLedger: () => LedgerT;
  readonly staleError: () => Error;
  readonly isChangedOrTeachingUnavailable: (error: unknown) => boolean;
  readonly classifyTeachingFailure: (error: unknown) => { status: 'failed' | 'unknown'; message: string } | null;
  readonly completeTurnStream: (tx: ReadTransaction, turnId: string) => Promise<void>;
  readonly publishTurnProgress: (
    ref: TeachStudioWorkRef,
    turnId: string,
    sessionId: FactId,
    progress: unknown,
    validate: (tx: ReadTransaction) => Promise<Manifest>,
  ) => Promise<void>;
  readonly publishSessionDelta: (sessionId: FactId, turnId: string, seq: number, delta: string) => Promise<number>;
  readonly publishSessionActivity: (sessionId: FactId, turnId: string, activity: unknown) => Promise<void>;
  readonly privateTurnRoute: (turn: SubmissionT) => SubmissionT;
  readonly parseStudyTurn: (value: unknown) => SubmissionT;
  readonly readOwnStudyTurn: (tx: ReadTransaction, id: string) => Promise<FactSnapshot>;
  readonly readTeachingTurn: (tx: ReadTransaction, id: string) => Promise<FactSnapshot>;
  readonly teachingHistoryAuthorized: (
    tx: ReadTransaction,
    id: string,
    submission: SubmissionT,
    manifest: Manifest,
    check: CheckT,
  ) => Promise<{ authorized: boolean; memoryBasis: { ids: ReadonlySet<string>; objects: readonly WitnessT[] } | undefined }>;
  readonly attachmentCurrent: (tx: ReadTransaction, origin: SubmissionT) => Promise<boolean>;
  readonly notionSendBasis: (
    tx: ReadTransaction,
    witnesses: Iterable<WitnessT>,
    maySend: ((fact: FactSnapshot) => boolean) & { notionRecipientId?: string },
    check?: CheckT,
  ) => Promise<unknown>;
  readonly confirmNotionDispatch: (pages: unknown) => Promise<void>;
  readonly confirmNotionRead: <R>(
    learner: LearnerId,
    run: (tx: ReadTransaction, check: CheckT) => Promise<R>,
  ) => Promise<R>;
  readonly savedNotionWitnesses: (tx: ReadTransaction, inputs: Manifest['inputs']) => Promise<WitnessT[]>;
  readonly currentMemory: (tx: ReadTransaction) => Promise<{
    text: string;
    revision: number;
    endpoint?: string;
    providerId?: string;
    protocol?: string;
  }>;
  readonly jitWitnessesCurrent: (
    tx: ReadTransaction,
    basis: readonly WitnessT[],
    maySend: ((fact: FactSnapshot) => boolean) & { notionRecipientId?: string },
  ) => Promise<boolean>;
  readonly workspaceAssessmentBasis: (
    tx: ReadTransaction,
    slot: unknown,
    maySend: ((fact: FactSnapshot) => boolean) & { notionRecipientId?: string },
  ) => Promise<unknown>;
  readonly readRetentionBasis: (
    tx: ReadTransaction,
    slot: unknown,
    maySend: ((fact: FactSnapshot) => boolean) & { notionRecipientId?: string },
  ) => Promise<unknown>;
  readonly verifyRetentionBases: (
    tx: ReadTransaction,
    bases: Iterable<RetentionBasisT>,
    maySend: ((fact: FactSnapshot) => boolean) & { notionRecipientId?: string },
  ) => Promise<boolean>;
  readonly teachingMemoryBasis: (
    tx: ReadTransaction,
    manifest: Manifest,
    slotKey: string,
    maySend: ((fact: FactSnapshot) => boolean) & { notionRecipientId?: string },
  ) => Promise<{ usesRadarTodo: boolean } | undefined>;
  readonly questionReceiptsCurrent: (tx: ReadTransaction, slotKey: string, use: 'publish' | 'dispatch') => Promise<boolean>;
  readonly companionForegroundSummary: (feedback: TeachStudioFeedback, sourceCount: number) => unknown;
  readonly foregroundDigest: (slotKey: string, manifest: Manifest, sourceIds: string[], summary: unknown) => unknown;
  readonly prepareTeachingTurn: (
    submission: SubmissionT,
    deriver: string,
    loadPriorTurn: (id: string) => Promise<{ data: SubmissionT; teaching: boolean }>,
  ) => Promise<{
    original: { teaching: boolean };
    origin: SubmissionT;
    learningV1: boolean;
    task: unknown;
    settings: SettingsT;
    checkWorkspaceRoute: () => Promise<void>;
    authorizeWorkspace: () => Promise<void>;
    grants: unknown;
    mcpServers: unknown;
    attachmentOrigin?: SubmissionT | undefined;
    checkTurnAccount?: (() => Promise<boolean>) | undefined;
  }>;
  readonly modelRecipientId: (settings: SettingsT, workspaceRevision: string) => string;
  readonly loadSettingsForTask: (task: unknown) => Promise<SettingsT>;
  readonly sameRoute: (submission: SubmissionT, settings: SettingsT) => boolean;
  readonly checkProviderAccount: (
    tx: DbTransaction,
    expected: { providerId: string; accountRevision: string },
    task: unknown,
  ) => Promise<SettingsT | undefined>;
  readonly createProgressHandler: (args: {
    learningV1: boolean;
    publishProgress: (progress: unknown) => Promise<void>;
    recordReplyStarted: () => Promise<void>;
  }) => unknown;
  readonly createModelEffect: (args: Record<string, unknown>) => unknown;
  readonly studioJitCounter: (settings: SettingsT) => unknown;
  readonly prepareFirstTurnJit: (
    learner: LearnerId,
    slotKey: string,
    submission: SubmissionT,
    settings: SettingsT,
    counter: unknown,
    access: {
      maySend: ((fact: FactSnapshot) => boolean) & { notionRecipientId?: string };
      authorize: (tx: ReadTransaction) => Promise<void>;
    },
  ) => Promise<JitT | undefined>;
  readonly readCurrentLearningObject: (
    tx: ReadTransaction,
    selection: NonNullable<SubmissionT['currentObject']>,
    maySend: ((fact: FactSnapshot) => boolean) & { notionRecipientId?: string },
  ) => Promise<CurrentObjT | undefined>;
  readonly readMemoryGateway: (args: Record<string, unknown>) => Promise<MemoryPacketT | undefined>;
  readonly recordTeachingMemoryUse?: (tx: DbTransaction, scene: 'companion_turn' | 'classroom_prep', turn: string, packet: MemoryPacketT, feedback: TeachStudioFeedback) => Promise<void>;
  readonly memoryScopeForObject: (current: CurrentObjT | undefined) => unknown;
  readonly loadTeachingCraft: (tx: ReadTransaction, context: Record<string, unknown>) => Promise<unknown>;
  readonly readClassroomMountEvidence: (
    tx: ReadTransaction,
    sessionId: FactId,
    evidenceTurn: FactId,
    itemRef: unknown,
    check: CheckT,
  ) => Promise<{ manifest: unknown; assessment?: { derivationId?: string } } | undefined>;
  readonly isWorkspaceAssessmentSlot: (type: string) => boolean;
  readonly isRadarRetentionSlot: (type: string) => boolean;
  readonly workspaceProofKey: (w: WitnessT) => string;
  readonly openWorkspaceTools: (args: Record<string, unknown>) => unknown;
  readonly openTurnMemory: (args: Record<string, unknown>) => {
    onDelivered: unknown;
    execute: (name: string, args: Record<string, unknown>, step: number) => Promise<string>;
    offerManagement: (step: number, packet: MemoryPacketT) => void;
  };
  readonly turnClaimWitness: (turn: FactSnapshot) => unknown;
  readonly openLearningTools: (args: Record<string, unknown>) => unknown;
  readonly parseClassroomReply: unknown;
  readonly isMemoryConflict: (error: unknown) => boolean;
  readonly executeCompanionTurn: (turnArgs: Record<string, unknown>, driver: Record<string, unknown>) => Promise<TeachStudioFeedback>;
  readonly caseIdOf: (raw: unknown) => string;
  readonly sourceIdForCase: (selected: 'independent' | 'workedExample', id: string) => string;
  readonly parseStudyRecord: (value: unknown) => { title: string; text: string };
  readonly runIntroTeachingTurn: (
    args: Record<string, unknown>,
    driver: {
      loadParentReply: (parent: string) => Promise<TeachStudioFeedback>;
      readEvidenceRecord: (id: string) => Promise<{ id: string; title: string; text: string }>;
    },
  ) => Promise<TeachStudioFeedback>;
  readonly ridingLesson: unknown;
  readonly averageSpeed: unknown;
  readonly readArtifactAssessmentWitness?: unknown;
  readonly onTurnCompleted?: (tx: DbTransaction, tick: Tick, id: string) => Promise<void>;
  readonly carePause?: { pause: (key: string) => Promise<unknown>; paused?: (tx: ReadTransaction) => Promise<boolean> };
  readonly notion?: unknown;
};

export async function executeStudioTeachHost<
  SubmissionT extends {
    caseId: string;
    sessionId: FactId;
    parentId: FactId | null;
    answer: string | null;
    turnOnly?: true;
    memoryVersion?: number;
    agentVersion?: number;
    workspaceRevision?: string;
    providerId?: string;
    accountRevision?: string;
    allowBackgroundUnderstanding?: boolean;
    currentObject?: { id: string; rev: number; kind: string; basisDigest?: string };
    attachment?: { id: FactId };
    classroom?: { mode?: string; evidence: readonly unknown[]; evidenceTurn?: FactId };
  },
  SettingsT extends { baseUrl: string; activeProviderId: string; protocol: string },
  WitnessT extends { id: string; rev: number; type: string; epoch: string },
  AssessmentBasisT extends { slot: unknown },
  RetentionBasisT,
  MemoryPacketT extends {
    context: string;
    bundle: unknown;
    receipt: { basis: readonly WitnessT[]; sent?: unknown };
  },
  CurrentObjT extends { root: { id: string; rev: number }; basis: readonly WitnessT[] },
  JitT extends { basis: readonly WitnessT[]; current?: CurrentObjT | undefined },
  CheckT,
  LedgerT extends {
    inputs: Map<string, Manifest['inputs'][number]>;
    assessments: Map<string, AssessmentBasisT>;
    retention: Map<string, RetentionBasisT>;
    notionWitnesses: Map<string, WitnessT>;
    learningReadBasis: Map<string, WitnessT>;
    draftBasis: () => readonly { id: FactId; rev: number; epoch: Tick }[];
    pageBasis: (turn: string, memBasis?: readonly WitnessT[], jitBasis?: readonly WitnessT[]) => readonly WitnessT[];
    sourceIdsForDigest: (basis: TeachStudioFeedback['workspaceBasis'], memoryId: FactId) => string[];
    hasExpiredMemory: (nowIso: string) => boolean;
    markWorkspaceDispatch: () => void;
    trackNotion: (w: WitnessT) => void;
    trackRetention: (b: RetentionBasisT) => void;
    trackFact: (id: string, fact: FactSnapshot, mode?: 'pinned' | 'following') => void;
    trackFeedback: (id: string, reply: { id: string; manifest: Manifest; memoryBasis: { ids: ReadonlySet<string>; objects: readonly WitnessT[] } }) => void;
    trackWorkspace: (w: WitnessT, keep?: true) => void;
    trackAssessment: (b: AssessmentBasisT) => void;
    trackMemory: (p: MemoryPacketT) => void;
    keepLearningBasis: (w: WitnessT) => void;
  },
>(
  ref: TeachStudioWorkRef,
  ports: TeachStudioPorts<SubmissionT, SettingsT, WitnessT, AssessmentBasisT, RetentionBasisT, MemoryPacketT, CurrentObjT, JitT, CheckT, LedgerT>,
) {
  if (ref.learner !== ports.studioLearner) throw new Error('Unknown teaching scope');
  const job = await ports.readWork(ref);
  if (!job) return;
  if (
    job.slotType !== ports.slotType ||
    ![ports.methodName, ports.confirmedTeachingMethod, ports.learningToolsMethod].includes(job.deriver)
  ) {
    throw new Error('Unknown teaching method');
  }
  const learner = learnerId(ref.learner);
  const { slotKey } = job;
  let currentObject: CurrentObjT | undefined;
  let jit: JitT | undefined;
  let liveMemoryRevision: number | undefined;
  let learningMemory: MemoryPacketT | undefined;
  let memoryScene: 'companion_turn' | 'classroom_prep' = 'companion_turn';
  let memoryTurn: string | undefined;
  let checkTurnAccount: (() => Promise<boolean>) | undefined;
  let attachmentOrigin: SubmissionT | undefined;
  let turnPurpose = ports.purpose;
  let authorizeWorkspaceRecipient: (() => Promise<void>) | undefined;

  const ledger = ports.createLedger();
  const {
    inputs,
    assessments,
    retention,
    notionWitnesses,
    learningReadBasis,
    trackNotion,
    trackRetention,
    trackFact,
    trackFeedback,
    trackWorkspace,
    trackMemory,
    keepLearningBasis,
  } = ledger;

  const maySend: ((fact: FactSnapshot) => boolean) & { notionRecipientId?: string } = (fact: FactSnapshot) =>
    fact.type !== 'companion.memory' || fact.ref.rev === liveMemoryRevision;

  const localRead = (
    stepKey: string,
    label: string,
    input: unknown,
    read: (tx: ReadTransaction) => Promise<string>,
    authorize: (tx: DbTransaction) => Promise<void>,
  ) => ports.recordLocalRead(slotKey, stepKey, label, input as Json, read, authorize);

  const read = (id: string) =>
    ports.snapshot(async tx => {
      const fact = await ports.readForPurpose(tx).fact(factId(id), { mode: 'following' });
      trackFact(id, fact);
      return fact.value;
    });

  const priorTurn = (id: string) =>
    ports.snapshot(async tx => {
      const fact = await ports.readOwnStudyTurn(tx, id);
      const teaching = fact.purpose.includes(ports.purpose) || fact.purpose.includes('all');
      if (teaching) trackFact(id, fact);
      return { data: ports.privateTurnRoute(ports.parseStudyTurn(fact.value)), teaching };
    });

  async function readFeedback(tx: ReadTransaction, id: string, check: CheckT, prior?: SubmissionT) {
    const { rows: [row] } = await readCurrentTeachingFeedback<TeachStudioFeedback>(tx, ports.slotType, id);
    if (!row) return;
    const manifest = parseManifest(row.manifest);
    const submission = prior ?? ports.parseStudyTurn((await ports.readTeachingTurn(tx, id)).value);
    const authority = await ports.teachingHistoryAuthorized(tx, id, submission, manifest, check);
    return authority.authorized && authority.memoryBasis ? { ...row, manifest, memoryBasis: authority.memoryBasis } : undefined;
  }

  const stale = (): never => {
    throw ports.staleError();
  };
  const checkWorkspaceRecipient = async () => (authorizeWorkspaceRecipient ?? stale())();

  async function revalidateInputs(tx: ReadTransaction, use: 'publish' | 'dispatch' = 'publish') {
    if ((checkTurnAccount && !(await checkTurnAccount())) || (attachmentOrigin && !(await ports.attachmentCurrent(tx, attachmentOrigin)))) {
      stale();
    }
    const pages = await ports.notionSendBasis(tx, notionWitnesses.values(), maySend).catch(stale);
    if (liveMemoryRevision !== undefined && (await ports.currentMemory(tx)).revision !== liveMemoryRevision) stale();
    if (ledger.hasExpiredMemory(new Date().toISOString())) stale();
    if (jit) {
      await checkWorkspaceRecipient();
      if (!(await ports.jitWitnessesCurrent(tx, jit.basis, maySend))) stale();
    }
    if (currentObject || assessments.size || retention.size) {
      await checkWorkspaceRecipient();
      for (const { slot } of assessments.values()) {
        if (!(await ports.workspaceAssessmentBasis(tx, slot, maySend))) stale();
      }
      if (!(await ports.verifyRetentionBases(tx, retention.values(), maySend))) stale();
    }
    const manifest = parseManifest({
      version: 1,
      learner,
      purpose: turnPurpose,
      gatherTick: await ports.clock(tx),
      inputs: [...inputs.values()],
    });
    const evidence = await ports.teachingMemoryBasis(tx, manifest, slotKey, maySend);
    if (!evidence || !(await ports.questionReceiptsCurrent(tx, slotKey, use))) stale();
    return { manifest, pages, usesRadarTodo: evidence!.usesRadarTodo };
  }

  const validInputs = async (tx: ReadTransaction) => (await revalidateInputs(tx)).manifest;
  const validWorkInputs = async (tx: ReadTransaction, use?: 'publish' | 'dispatch') => {
    if (!(await ports.readReadyWork(tx, ref))) stale();
    return revalidateInputs(tx, use);
  };

  const settle = (feedback: TeachStudioFeedback, optedIn: boolean) =>
    ports.finishWork(ref, async (tx, tick) => {
      const manifest = await validInputs(tx);
      const id = derivationId(stableId('feedback', ref.learner, ref.workId, ref.generation));
      const sourceIds = ledger.sourceIdsForDigest(feedback.workspaceBasis, ports.memoryId);
      const summary = turnPurpose === ports.purpose ? ports.companionForegroundSummary(feedback, sourceIds.length) : undefined;
      const digest = summary ? ports.foregroundDigest(job.slotKey, manifest, sourceIds, summary) : undefined;
      await ports.publishFeedback(
        tx,
        tick,
        {
          slotType: ports.slotType,
          key: job.slotKey,
          id,
          deriver: job.deriver,
          scope: {},
          value: (digest ? { ...feedback, foregroundDigest: digest } : feedback) as Json,
          manifest,
          kind: 'carry',
        },
      );
      await ports.completeTurnStream(tx, job.slotKey);
      if (learningMemory) await ports.recordTeachingMemoryUse?.(tx, memoryScene, job.slotKey, learningMemory, feedback);
      if (optedIn) await ports.onTurnCompleted?.(tx, tick, job.slotKey);
    });

  try {
    const { turn, submission } = await ports.snapshot(async tx => {
      const turn = await ports.readOwnStudyTurn(tx, slotKey);
      const submission = ports.parseStudyTurn(turn.value);
      if (submission.turnOnly) {
        turnPurpose = turnOnlyPurpose(slotKey);
        if (submission.sessionId !== slotKey || submission.parentId || !submission.attachment ||
            !turn.purpose.includes(turnPurpose)) stale();
        const scoped = ports.readForPurpose(tx, turnPurpose);
        const material = submission.attachment!.id;
        for (const id of [material, factId(stableId('intake-document', material))]) {
          trackFact(id, await scoped.fact(id, { mode: 'following' }));
        }
      } else if (!turn.purpose.includes(ports.purpose) && !turn.purpose.includes('all')) stale();
      return { turn, submission };
    });
    trackFact(turn.ref.id, turn);
    if (submission.memoryVersion === 1) memoryTurn = job.slotKey;
    const prepared = await ports.prepareTeachingTurn(submission, job.deriver, priorTurn);
    const { original, origin, learningV1, task, settings, checkWorkspaceRoute, authorizeWorkspace, grants, mcpServers } = prepared;
    attachmentOrigin = prepared.attachmentOrigin;
    checkTurnAccount = prepared.checkTurnAccount;
    authorizeWorkspaceRecipient = authorizeWorkspace;
    if (submission.workspaceRevision) maySend.notionRecipientId = ports.modelRecipientId(settings, submission.workspaceRevision);

    const onProgress = ports.createProgressHandler({
      learningV1,
      publishProgress: progress => ports.publishTurnProgress(ref, job.slotKey, submission.sessionId, progress, validInputs),
      recordReplyStarted: () =>
        localRead(
          'replying',
          ports.companionReplyStartedLabel,
          {},
          async () => 'possible',
          async tx => {
            if (!(await ports.readReadyWork(tx, ref))) stale();
          },
        ).then(() => {}),
    });

    let deltaSeq = 0;
    const runModelEffect = ports.createModelEffect({
      purpose: turnPurpose,
      learningV1,
      settings,
      submission,
      grants,
      ledger,
      notionRecipientId: () => maySend.notionRecipientId,
      getJit: () => jit,
      getLearningMemoryContext: () => learningMemory?.context,
      loadSelected: () => ports.snapshot(tx => ports.notionSendBasis(tx, notionWitnesses.values(), maySend)),
      confirmPages: async (pages: unknown) => {
        await ports.confirmNotionDispatch(pages).catch(stale);
      },
      validWorkInputs,
      loadSettings: () => ports.loadSettingsForTask(task),
      jitCounterFor: (current: SettingsT) => ports.studioJitCounter(current),
      checkWorkspaceRoute,
      checkProviderAccount: (tx: DbTransaction) =>
        ports.checkProviderAccount(
          tx,
          { providerId: submission.providerId ?? 'default', accountRevision: submission.accountRevision! },
          task,
        ),
      runEffect: (
        request: Record<string, unknown>,
        execute: (id: string, check: (tx: DbTransaction) => Promise<void>) => Promise<Json>,
        authorize?: (tx: ReadTransaction) => Promise<void>,
      ) => ports.runEffect(learner, slotKey, request, execute, authorize),
      runDispatchTx: <T>(fn: (tx: DbTransaction) => Promise<T>) => ports.lockedTx(fn),
      checkFreshEvidence: () => ports.snapshot(validInputs).then(() => {}),
      isLifecycleError: (error: unknown) => error instanceof LifecycleError,
      bindSources: (tx: DbTransaction, manifest: Manifest) =>
        ports.bindSources(tx, ref, manifest, attachmentOrigin?.attachment?.id),
    });

    let feedback: TeachStudioFeedback;
    if (submission.caseId === 'companion' || submission.caseId === 'riding') {
      const authorizeMemory = async (tx: ReadTransaction) => {
        await validWorkInputs(tx);
        await authorizeWorkspace();
      };
      const authorizeLearning = async (tx: ReadTransaction) => {
        await validWorkInputs(tx);
        if (!ports.sameRoute(submission, await ports.loadSettingsForTask(task))) stale();
        if (submission.workspaceRevision) await checkWorkspaceRoute();
      };
      let expandedMemoryRegion = false;
      const memoryGateway = async (overrides: Record<string, unknown>, required = true) => {
        if (overrides.expand && expandedMemoryRegion) return undefined;
        if (overrides.expand) expandedMemoryRegion = true;
        const packet = await ports.readMemoryGateway({
          scope: ports.memoryScopeForObject(currentObject),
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
      feedback = await ports.executeCompanionTurn(
        {
          slotKey: job.slotKey,
          slotType: ports.slotType,
          submission,
          learningV1,
          memoryTurn,
          ledger,
          attachment: original.teaching ? origin.attachment : undefined,
          settings,
          grants,
          mcpServers,
          memoryId: ports.memoryId,
          ridingLesson: ports.ridingLesson,
          averageSpeed: ports.averageSpeed,
          onProgress,
          runEffect: runModelEffect,
          onTextDelta: async (delta: string) => {
            if (delta) {
              deltaSeq = await ports.publishSessionDelta(submission.sessionId, job.slotKey, deltaSeq, delta).catch(() => deltaSeq + 1);
            }
          },
          onActivity: (activity: unknown) => ports.publishSessionActivity(submission.sessionId, job.slotKey, activity).catch(() => {}),
        },
        {
          loadClassroomAdjust: async () => {
            const classroom = submission.classroom!;
            const observed = await ports.confirmNotionRead(learner, (tx, check) =>
              Promise.all(
                classroom.evidence.map(
                  async itemRef =>
                    (await ports.readClassroomMountEvidence(tx, submission.sessionId, classroom.evidenceTurn!, itemRef, check)) ?? stale(),
                ),
              ),
            );
            return ports.snapshot(tx =>
              Promise.all(
                observed.map(async item => {
                  const basis = parseManifest(item.manifest).inputs;
                  const witnesses = await ports.savedNotionWitnesses(tx, basis);
                  let assessmentSlot: { slot_type: string; slot_key: string; derivationId: string } | undefined;
                  if (item.assessment && typeof item.assessment.derivationId === 'string') {
                    const slot = (await readDerivationSlot(tx, item.assessment.derivationId)) ?? stale();
                    assessmentSlot = {
                      slot_type: slot.slotType,
                      slot_key: slot.slotKey,
                      derivationId: item.assessment.derivationId,
                    };
                  }
                  return { ...item, basis, notionWitnesses: witnesses, ...(assessmentSlot ? { assessmentSlot } : {}) };
                }),
              ),
            );
          },
          getJitCounter: () => ports.studioJitCounter(settings),
          prepareJit: async (counter: unknown) => {
            jit = await ports.prepareFirstTurnJit(learner, job.slotKey, submission, settings, counter, {
              maySend,
              authorize: authorizeMemory,
            });
            currentObject = jit?.current;
            return jit;
          },
          loadCurrentObject: async () => {
            await authorizeWorkspace();
            currentObject = await ports.snapshot(tx => ports.readCurrentLearningObject(tx, submission.currentObject!, maySend));
            currentObject?.basis.forEach(trackNotion);
            return currentObject;
          },
          loadPreference: () =>
            ports.snapshot(async tx => {
              const value = await ports.currentMemory(tx);
              if (
                !value.text ||
                value.endpoint !== settings.baseUrl ||
                value.providerId !== settings.activeProviderId ||
                value.protocol !== settings.protocol
              ) {
                return;
              }
              const fact = await ports.readForPurpose(tx).fact(ports.memoryId, { mode: 'following' });
              trackFact(ports.memoryId, fact, 'pinned');
              liveMemoryRevision = value.revision;
              const mem = inputs.get(ports.memoryId);
              return {
                text: value.text,
                witness:
                  mem?.kind === 'fact'
                    ? { id: ports.memoryId, rev: mem.rev, epoch: mem.accessEpoch, type: 'companion.memory' }
                    : undefined,
              };
            }),
          loadLearningMemory: async () => {
            const labels = await ports.snapshot(tx => listEffectLabels(tx, 'session', job.slotKey));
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
          loadTeachingCraft: (context: { priorReferenceIds: readonly string[] } & Record<string, unknown>) =>
            ports.snapshot(tx =>
              ports.loadTeachingCraft(tx, {
                ...context,
                slotKey,
                sessionId: submission.sessionId,
                classroom: Boolean(submission.classroom),
                carePause: ports.carePause,
                carePauseId: factId(stableId('care-pause', ports.studioLearner)),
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
          expandLearningMemory: (expand: unknown, step: number) =>
            memoryGateway(
              { maxBytes: 16_384, expand, owner: { kind: 'session', id: job.slotKey, step: `memory-region:${step}` } },
              false,
            ),
          withHistoryRead: (fn: (ctx: Record<string, unknown>) => Promise<unknown>) =>
            ports.confirmNotionRead(learner, (tx, check) =>
              fn({
                readPriorTurn: async (id: string) => {
                  const prior = await ports
                    .readTeachingTurn(tx, id)
                    .catch(e => (isFactReadDenied(e) && e.reason === 'purpose' ? undefined : Promise.reject(e)));
                  return prior && { ref: prior.ref, accessEpoch: prior.accessEpoch, data: ports.parseStudyTurn(prior.value) };
                },
                readReply: (id: string, previous?: SubmissionT) => readFeedback(tx, id, check, previous),
                savedNotionWitnesses: (reply: { manifest: Manifest }) => ports.savedNotionWitnesses(tx, reply.manifest.inputs),
                readAssessmentBasis: (slot: unknown) => ports.workspaceAssessmentBasis(tx, slot, maySend),
                readRetentionBasis: (slot: unknown) => ports.readRetentionBasis(tx, slot, maySend),
                confirmNotionSend: async (witnesses: Iterable<WitnessT>) => {
                  await ports.notionSendBasis(tx, witnesses, maySend, check);
                },
              }),
            ),
          isAssessmentSlot: ports.isWorkspaceAssessmentSlot,
          isRetentionSlot: ports.isRadarRetentionSlot,
          proofKey: ports.workspaceProofKey,
          readToolContract: (stepKey: string, tool: string, version: string) =>
            localRead(
              stepKey,
              'local:tool-contract',
              { tool },
              async tx => ((await hasTeachingModelEffectHost(tx, slotKey)) ? 'legacy' : version),
              authorizeMemory,
            ),
          openWorkspace: ({
            prior,
            beliefTools,
            jitBasis,
            learningMemoryBasis,
          }: {
            prior: unknown;
            beliefTools: unknown;
            jitBasis?: readonly WitnessT[];
            learningMemoryBasis?: readonly WitnessT[];
          }) =>
            ports.openWorkspaceTools({
              turn: job.slotKey,
              presentationManifest: validInputs,
              readArtifactAssessmentWitness: ports.readArtifactAssessmentWitness,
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
          openTurnMemory: ({
            answer,
            beliefTools,
            workspace,
          }: {
            answer: string;
            beliefTools?: boolean;
            workspace?: { openedBeliefEvidence: (c: unknown) => boolean };
          }) =>
            ports.openTurnMemory({
              turn: memoryTurn!,
              answer,
              source: ports.turnClaimWitness(turn),
              ...(currentObject ? { currentObject } : {}),
              authorize: authorizeMemory,
              ...(beliefTools
                ? { belief: { maySend, opened: (citation: unknown) => workspace?.openedBeliefEvidence(citation) ?? false } }
                : {}),
              retrieve: (query: string | undefined, step: number) =>
                memoryGateway({
                  intent: 'management',
                  maxBytes: 8192,
                  ...(beliefTools ? { beliefTools } : {}),
                  ...(query ? { query } : {}),
                  owner: { kind: 'session', id: job.slotKey, step: 'retrieve-memory:' + step },
                }).then(packet => packet!),
            }),
          recordLearningTracking: async () => {
            await localRead(
              'replying',
              ports.companionReplyTrackingLabel,
              {},
              async tx => ((await hasTeachingModelEffectHost(tx, slotKey)) ? 'unknown' : 'tracked'),
              authorizeLearning,
            );
          },
          openLearningTools: ({
            workspace,
            turnMemory,
            manageBeliefs,
            methodTemplates,
          }: {
            workspace: unknown;
            turnMemory: {
              onDelivered: unknown;
              execute: (name: string, args: Record<string, unknown>, step: number) => Promise<string>;
              offerManagement: (step: number, packet: MemoryPacketT) => void;
            };
            manageBeliefs: boolean;
            methodTemplates: boolean;
          }) =>
            ports.openLearningTools({
              turn: slotKey,
              workspace,
              maySend,
              manageBeliefs,
              methodTemplates,
              authorize: authorizeLearning,
              trackRetention,
              ...(ports.notion ? { notion: ports.notion } : {}),
              track: (w: WitnessT) => {
                keepLearningBasis(w);
                trackWorkspace(w, true);
              },
              authorizeRemote: () =>
                ports
                  .confirmNotionRead(learner, async (tx, check) => {
                    await authorizeLearning(tx);
                    await ports.notionSendBasis(tx, notionWitnesses.values(), maySend, check);
                    return true;
                  })
                  .catch(e =>
                    ports.isChangedOrTeachingUnavailable(e) || isFactUnavailable(e) || e instanceof LifecycleError
                      ? false
                      : Promise.reject(e),
                  ),
              onDelivered: turnMemory.onDelivered,
              saveBelief: (args: Record<string, unknown>, step: number) => turnMemory.execute('save_belief', args, step),
              async readContext(intent: string, step: number, expand?: unknown, query?: string) {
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
          parseClassroomReply: ports.parseClassroomReply,
          isMemoryConflict: ports.isMemoryConflict,
        },
      );
    } else {
      const selected = ports.caseIdOf(submission.caseId);
      if (selected !== 'independent' && selected !== 'workedExample') throw new Error('Unknown teaching case');
      feedback = await ports.runIntroTeachingTurn(
        { selected, parentId: submission.parentId, answer: submission.answer, settings, onProgress, runEffect: runModelEffect },
        {
          loadParentReply: async parent => {
            const prior =
              (await ports.confirmNotionRead(learner, async (tx, check) => {
                const reply = await readFeedback(tx, parent, check);
                return reply && { reply, witnesses: await ports.savedNotionWitnesses(tx, reply.manifest.inputs) };
              })) ?? stale();
            prior.witnesses.forEach(trackNotion);
            trackFeedback(parent, prior.reply);
            return prior.reply.value;
          },
          readEvidenceRecord: async id => {
            const { title, text } = ports.parseStudyRecord(await read(ports.sourceIdForCase(selected, id)));
            return { id, title, text };
          },
        },
      );
    }
    const isCrisis = Boolean(feedback.carePause);
    if (isCrisis) await ports.carePause?.pause(job.slotKey);
    await settle(feedback, submission.allowBackgroundUnderstanding === true && !isCrisis);
  } catch (error) {
    const failure = ports.classifyTeachingFailure(error);
    if (!failure) throw error;
    await ports.failTeachingWork(ref, job, failure);
  }
}
