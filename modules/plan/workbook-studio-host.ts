import {
  commandId,
  factId,
  isFactUnavailable,
  parseManifest,
  readLearnerClock,
  revalidateManifest,
  stableId,
  storeSettledValue,
  type DerivationId,
  type CommandId,
  type CommandReceipt,
  type CommandRequest,
  type DbTransaction,
  type FactId,
  type FactSnapshot,
  type Json,
  type LearnerId,
  type Manifest,
  type ReadContext,
  type ReadTransaction,
  type Revision,
} from '@mangekyo/kernel';

export type WorkbookStudioPorts<
  PaperT extends { title: string; assessmentRelease?: ReleaseT },
  ReleaseT,
  DetailT extends {
    sealedPractice?: boolean;
    attempts: readonly ({ id: string; rev: number; paperRev?: number } & Record<string, unknown>)[];
  },
  SummaryT,
  ReviewT,
  ExamTimeBundleT extends {
    paperRef: { id: FactId; rev: Revision };
    attemptRef: { id: FactId; rev: Revision };
    attempt: unknown;
    request: unknown;
    purpose: string;
  },
  ExamTimeViewT,
  ExamTimeAccessT extends { purpose?: string; maySend?: (fact: FactSnapshot) => boolean },
  FormalViewT extends { releaseRef?: unknown },
  AttachmentInputT,
  SettingsT extends {
    baseUrl: string;
    apiKey?: string;
    model: string;
    protocol: string;
    activeProviderId: string;
    allowSearch: boolean;
    exaApiKey?: string;
  },
> = {
  readonly learner: LearnerId;
  readonly storagePurpose: string;
  readonly posttestIssuanceType: string;
  readonly workbookPaperType: string;
  readonly recordWorkbookCorrection: string;
  readonly recordWorkbookPresentationCommand: string;
  readonly captureSourceCommand: string;
  readonly hasCaptureModule: boolean;
  readonly newRequestId: () => string;
  readonly sha256: (bytes: unknown) => string;
  readonly submittedWatermark: (input: unknown) => string;
  readonly fail: (status: number, message: string) => never;
  readonly isRequestError: (error: unknown) => boolean;
  readonly snapshot: <T>(run: (tx: ReadTransaction) => Promise<T>) => Promise<T>;
  readonly lockedTx: <T>(run: (tx: DbTransaction) => Promise<T>) => Promise<T>;
  readonly storageRead: (tx: ReadTransaction) => ReadContext;
  readonly factType: (tx: ReadTransaction, id: FactId) => Promise<string | null>;
  readonly assertUnburned: (tx: ReadTransaction, kind: 'fact' | 'command', ids: readonly string[]) => Promise<void>;
  readonly assertDeletionWatermark: (tx: ReadTransaction, wm: string) => Promise<void>;
  readonly readDeletionWatermark: (tx: ReadTransaction) => Promise<string>;
  readonly readRecordedCommand: (tx: ReadTransaction, id: CommandId) => Promise<unknown>;
  readonly hooks: Parameters<typeof storeSettledValue>[3];
  readonly handleActivity: (request: { purpose: string; id: CommandId; type: string; input: Json; deletionWatermark?: string }) => Promise<CommandReceipt>;
  readonly boundActivity: (
    tx: DbTransaction,
    withQuestionSlot?: boolean,
  ) => (request: { purpose: string; id: CommandId; type: string; input: Json; deletionWatermark?: string }) => Promise<CommandReceipt>;
  readonly submitBoundCommand: (tx: DbTransaction, pending: boolean, paperId: FactId, request: CommandRequest) => Promise<void>;
  readonly captureSourceInTx: (tx: DbTransaction, req: { id: CommandId; input: Json; deletionWatermark?: string }) => Promise<CommandReceipt>;
  readonly withOriginal: <T>(
    originalId: string,
    bytes: AttachmentInputT,
    original: unknown,
    run: (install: () => Promise<void>) => Promise<T>,
  ) => Promise<T>;
  readonly paperIdOf: (value: unknown) => FactId;
  readonly factIdOf: (value: unknown, message: string) => FactId;
  readonly readPaperSnapshot: (tx: ReadTransaction, id: FactId) => Promise<{ paper: PaperT; revision: Revision }>;
  readonly readAttemptOrNull: (tx: ReadTransaction, id: FactId) => Promise<unknown>;
  readonly readAttempts: (tx: ReadTransaction, read: ReadContext, paperId?: FactId) => Promise<unknown>;
  readonly sourceView: (read: ReadContext, id: string) => Promise<{ available: boolean }>;
  readonly isPracticeWorkbook: (tx: ReadTransaction, id: FactId) => Promise<boolean>;
  readonly allAssessments: (tx: ReadTransaction, paperId?: FactId, assessmentId?: string) => Promise<Map<string, readonly { id: string }[]>>;
  readonly listWorkbookPaperIds: (tx: ReadTransaction) => Promise<readonly FactId[]>;
  readonly listWorkbookCorrectionIds: (tx: ReadTransaction, paperId: FactId, attemptId?: FactId) => Promise<readonly FactId[]>;
  readonly historicalWorkbookMount: (tx: ReadTransaction, paperId: FactId, fact: FactSnapshot, read: ReadContext) => Promise<unknown>;
  readonly capsules: {
    issued: (tx: ReadTransaction, paperId: FactId) => Promise<DetailT>;
    questions: (tx: ReadTransaction) => unknown;
    labels: (paperId: FactId, query: URLSearchParams, signal: AbortSignal) => Promise<unknown>;
    event: (paperId: FactId, input: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  };
  readonly readFormalAssessment: (
    tx: ReadTransaction,
    release: ReleaseT,
    ref: { id: FactId; rev: Revision },
    access?: Record<string, unknown>,
  ) => Promise<FormalViewT>;
  readonly loadWorkbookDetail: (args: Record<string, unknown>) => Promise<DetailT>;
  readonly mapWorkbookReadFailure: (error: unknown, notFound: string, denied: string) => never;
  readonly openExamTimeBundle: (
    tx: ReadTransaction,
    paperId: FactId,
    attemptId: FactId,
    readFormal: (release: ReleaseT, ref: { id: FactId; rev: Revision }, epochs: Record<string, unknown>) => Promise<FormalViewT>,
    access?: ExamTimeAccessT,
  ) => Promise<ExamTimeBundleT | undefined>;
  readonly verifyExamTimeBundle: (
    tx: ReadTransaction,
    bundle: ExamTimeBundleT,
    readFormal: (release: ReleaseT, ref: { id: FactId; rev: Revision }, epochs: Record<string, unknown>) => Promise<FormalViewT>,
    maySend?: (fact: FactSnapshot) => boolean,
  ) => Promise<boolean>;
  readonly derivePythonExamTime: (request: unknown) => Promise<{ kind: string; outcome?: { kind: string; value?: unknown } }>;
  readonly projectExamTimeValue: (args: {
    paperRef: { id: FactId; rev: Revision };
    attemptRef: { id: FactId; rev: Revision };
    attempt: unknown;
    rawResult: unknown;
  }) => ExamTimeViewT;
  readonly unknownExamTimeValue: (
    paperRef: { id: FactId; rev: Revision },
    attemptRef: { id: FactId; rev: Revision },
  ) => ExamTimeViewT;
  readonly runWorkbookBankSave: (args: Record<string, unknown>) => Promise<{ id: FactId }>;
  readonly runWorkbookCorrection: (args: Record<string, unknown>) => Promise<unknown>;
  readonly readWorkbookSummaries: (
    ids: readonly FactId[],
    attempts: unknown,
    readPaper: (id: FactId) => Promise<PaperT>,
    readSource: (id: string) => Promise<unknown>,
    unavailable: (e: unknown) => boolean,
  ) => Promise<SummaryT[]>;
  readonly readPreSubmitPitfalls: (tx: ReadTransaction, paperId: FactId, options: Record<string, unknown>) => Promise<unknown>;
  readonly workbookQuestionsView: (paper: PaperT) => unknown;
  readonly runWorkbookPresentation: (args: Record<string, unknown>) => Promise<unknown>;
  readonly projectWorkbookReview: (
    attempts: unknown,
    assessments: unknown,
    paperExists: (pid: string) => Promise<boolean>,
    formalFor: (paper: PaperT, ref: { id: FactId; rev: Revision }) => Promise<unknown>,
  ) => Promise<ReviewT[]>;
  readonly includesBankReferences: (input: unknown) => boolean;
  readonly prepareWorkbookRelease: unknown;
  readonly runWorkbookSavePaper: (args: Record<string, unknown>) => Promise<string>;
  readonly runWorkbookAttachmentUpload: (args: Record<string, unknown>) => Promise<unknown>;
  readonly prepareWorkbookSubmit: (id: string, input: unknown, now: string) => { paperId: FactId };
  readonly hasWorkbookOnceAttachmentReuse: (tx: ReadTransaction, attemptId: FactId, onceIds: readonly FactId[]) => Promise<boolean>;
  readonly checkFrozenSubmission: unknown;
  readonly runWorkbookSubmitTransaction: (args: Record<string, unknown>) => Promise<void>;
  readonly parseAssessmentParams: (paperValue: string, attemptValue: string, input: unknown) => {
    paperId: FactId;
    attemptId: FactId;
    request: {
      questionId: string;
      requestId: string;
      providerBaseUrl: string;
      publicSearchQuery?: string;
    };
  };
  readonly selectRubricAssessment: (args: Record<string, unknown>) => Promise<{
    existing?: { id: string; verdict: string; requestId: string };
    assessmentId: string;
    question: { rubric: string } & Record<string, unknown>;
    answer: string;
    independent: boolean;
    manifestInputs: Manifest['inputs'];
  }>;
  readonly loadAssessmentSettings: () => Promise<SettingsT>;
  readonly validateRubricRoute: (args: { request: unknown; inputRoute: unknown; settings: SettingsT }) => void;
  readonly sameActiveProvider: (a: SettingsT, b: SettingsT) => boolean;
  readonly buildRubricEffectInput: (args: Record<string, unknown>) => { stepKey: string; label: string; input: Json };
  readonly runRubricEffect: (
    attemptId: FactId,
    desc: { stepKey: string; label: string; input: Json },
    invoke: (providerEffectId: string) => Promise<Json>,
    authorize: (tx: ReadTransaction) => Promise<void>,
    manifest?: Manifest,
  ) => Promise<unknown>;
  readonly validateRubricPreSend: (args: Record<string, unknown>) => void;
  readonly invokeAssessAgent: (
    question: Record<string, unknown>,
    answer: string,
    settings: SettingsT,
    runEffect: (step: { provider: string } & Record<string, unknown>, invoke: (id: string) => Promise<Json>) => Promise<unknown>,
    publicSearchQuery?: string,
  ) => Promise<unknown>;
  readonly classifyRubricError: (error: unknown) => unknown;
  readonly buildRubricPublication: (args: Record<string, unknown>) => {
    slotType: string;
    key: string;
    id: ReturnType<typeof import('@mangekyo/kernel').derivationId>;
    deriver: string;
    scope: import("@mangekyo/kernel").JsonObject;
    value: Json;
    kind: 'publish';
    previous: DerivationId | null;
  };
};

export function createWorkbookStudioHost<
  PaperT extends { title: string; assessmentRelease?: ReleaseT },
  ReleaseT,
  DetailT extends {
    sealedPractice?: boolean;
    attempts: readonly ({ id: string; rev: number; paperRev?: number } & Record<string, unknown>)[];
  },
  SummaryT,
  ReviewT,
  ExamTimeBundleT extends {
    paperRef: { id: FactId; rev: Revision };
    attemptRef: { id: FactId; rev: Revision };
    attempt: unknown;
    request: unknown;
    purpose: string;
  },
  ExamTimeViewT,
  ExamTimeAccessT extends { purpose?: string; maySend?: (fact: FactSnapshot) => boolean },
  FormalViewT extends { releaseRef?: unknown },
  AttachmentInputT,
  SettingsT extends {
    baseUrl: string;
    apiKey?: string;
    model: string;
    protocol: string;
    activeProviderId: string;
    allowSearch: boolean;
    exaApiKey?: string;
  },
>(ports: WorkbookStudioPorts<PaperT, ReleaseT, DetailT, SummaryT, ReviewT, ExamTimeBundleT, ExamTimeViewT, ExamTimeAccessT, FormalViewT, AttachmentInputT, SettingsT>) {
  const workbookUnavailable = (error: unknown) =>
    isFactUnavailable(error) ||
    (ports.isRequestError(error) && [403, 404].includes((error as { status?: number }).status ?? 0));
  const readPaper = async (tx: ReadTransaction, id: FactId) => (await ports.readPaperSnapshot(tx, id)).paper;
  const readPaperOrNull = async (tx: ReadTransaction, id: FactId): Promise<PaperT | null> =>
    (await ports.factType(tx, id)) === ports.workbookPaperType ? readPaper(tx, id) : null;

  const saveBank = (tx: DbTransaction, input: unknown) => {
    const bound = ports.boundActivity(tx, true);
    return ports.runWorkbookBankSave({
      input,
      deletionWatermark: ports.submittedWatermark(input),
      now: new Date().toISOString(),
      stableId,
      assertUnburnedFact: (ids: readonly string[]) => ports.assertUnburned(tx, 'fact', ids),
      readRecordedCommand: (id: CommandId) => ports.readRecordedCommand(tx, id),
      saveCommand: (request: { id: CommandId; type: string; input: Json; deletionWatermark?: string }) =>
        bound({ purpose: ports.storagePurpose, ...request }),
      readPaper: (id: FactId) => readPaper(tx, id),
    });
  };

  const formalAssessment = async (tx: ReadTransaction, paper: PaperT, ref: { id: FactId; rev: Revision }) => {
    if (!paper.assessmentRelease) return;
    const view = await ports.readFormalAssessment(tx, paper.assessmentRelease, ref);
    return { view, result: 'result' in view ? (view as { result?: unknown }).result : undefined };
  };

  async function deriveExamTimeValue(bundle: ExamTimeBundleT, maySend?: (fact: FactSnapshot) => boolean): Promise<ExamTimeViewT> {
    const fallback = ports.unknownExamTimeValue(bundle.paperRef, bundle.attemptRef);
    const derived = await ports.derivePythonExamTime(bundle.request);
    if (derived.kind !== 'ok' || derived.outcome?.kind !== 'value') return fallback;
    const valid = await ports.snapshot(tx =>
      ports.verifyExamTimeBundle(
        tx,
        bundle,
        (release, attemptRef, epochs) =>
          ports.readFormalAssessment(tx, release, attemptRef, {
            ...epochs,
            purpose: bundle.purpose,
            ...(maySend ? { maySend } : {}),
          }),
        maySend,
      ),
    );
    return valid
      ? ports.projectExamTimeValue({
          paperRef: bundle.paperRef,
          attemptRef: bundle.attemptRef,
          attempt: bundle.attempt,
          rawResult: derived.outcome.value,
        })
      : fallback;
  }

  async function get(id: string): Promise<DetailT> {
    const paperId = ports.paperIdOf(id);
    const gathered = await ports.snapshot(async tx => {
      if ((await ports.factType(tx, paperId)) === ports.posttestIssuanceType) {
        try {
          return { issued: await ports.capsules.issued(tx, paperId) };
        } catch (error) {
          ports.mapWorkbookReadFailure(error, '找不到已发放的后测。', '后测当前不可读取。');
        }
      }
      const snapshot = await ports.readPaperSnapshot(tx, paperId);
      const read = ports.storageRead(tx);
      const detail = await ports.loadWorkbookDetail({
        paperId,
        snapshot,
        sealedPractice: await ports.isPracticeWorkbook(tx, paperId),
        read,
        unavailable: isFactUnavailable,
        sourceView: (materialId: string) => ports.sourceView(read, materialId),
        assessments: await ports.allAssessments(tx, paperId),
        attempts: await ports.readAttempts(tx, read, paperId),
        correctionIds: () => ports.listWorkbookCorrectionIds(tx, paperId),
        historicalMount: (fact: FactSnapshot) => ports.historicalWorkbookMount(tx, paperId, fact, read),
        projectQuestions: ports.capsules.questions(tx),
        formalAssessment: (frozen: PaperT, ref: { id: FactId; rev: Revision }) => formalAssessment(tx, frozen, ref),
      });
      const bundles = new Map<string, ExamTimeBundleT>();
      if (!detail.sealedPractice) {
        for (const attempt of detail.attempts) {
          if (attempt.paperRev !== undefined) {
            const bundle = await ports.openExamTimeBundle(tx, paperId, factId(attempt.id), (release, attemptRef, epochs) =>
              ports.readFormalAssessment(tx, release, attemptRef, epochs),
            );
            if (bundle) bundles.set(attempt.id, bundle);
          }
        }
      }
      return { detail, bundles };
    });
    if ('issued' in gathered) return gathered.issued;
    if (gathered.detail.sealedPractice) return gathered.detail;
    const resolved = new Map<string, ExamTimeViewT>();
    for (const [attemptId, bundle] of gathered.bundles) {
      resolved.set(attemptId, await deriveExamTimeValue(bundle));
    }
    return {
      ...gathered.detail,
      attempts: gathered.detail.attempts.map(attempt =>
        attempt.paperRev === undefined
          ? attempt
          : {
              ...attempt,
              examTimeValue:
                resolved.get(attempt.id) ??
                ports.unknownExamTimeValue(
                  { id: paperId, rev: attempt.paperRev as Revision },
                  { id: factId(attempt.id), rev: attempt.rev as Revision },
                ),
            },
      ),
    } as DetailT;
  }

  return {
    get,
    correct: (paperId: string, attemptId: string, input: Record<string, unknown>, deletionWatermark: string) =>
      ports.lockedTx(tx =>
        ports.runWorkbookCorrection({
          paperId,
          attemptId,
          input,
          deletionWatermark,
          stableId,
          unavailable: isFactUnavailable,
          locked: <T>(run: () => Promise<T>) => run(),
          assertDeletionWatermark: (wm: string) => ports.assertDeletionWatermark(tx, wm),
          read: () => ports.storageRead(tx),
          hasHistoricalMount: async (pid: FactId, orig: FactSnapshot, read: ReadContext) =>
            Boolean(await ports.historicalWorkbookMount(tx, pid, orig, read)),
          formalResult: async (paper: PaperT, ref: { id: FactId; rev: Revision }) => (await formalAssessment(tx, paper, ref))?.result,
          gradesForAttempt: async (pid: FactId, aid: string) => (await ports.allAssessments(tx, pid)).get(aid) ?? [],
          correctionIds: (pid: FactId, aid: FactId) => ports.listWorkbookCorrectionIds(tx, pid, aid),
          recordCorrection: (id: string, data: Json) =>
            ports.boundActivity(tx)({
              purpose: ports.storagePurpose,
              deletionWatermark,
              id: commandId(id),
              type: ports.recordWorkbookCorrection,
              input: { id, data },
            }),
        }),
      ),
    issueBank: (
      tx: DbTransaction,
      input: { requestId: string; questionRefs: readonly { id: FactId; rev: Revision }[]; deletionWatermark?: string },
    ) =>
      saveBank(tx, {
        requestId: input.requestId,
        title: '题库练习',
        deletionWatermark: input.deletionWatermark ?? '0',
        questions: input.questionRefs.map(sourceQuestionRef => ({ sourceQuestionRef })),
      } satisfies Json),
    list: (): Promise<SummaryT[]> =>
      ports.snapshot(async tx => {
        const read = ports.storageRead(tx);
        return ports.readWorkbookSummaries(
          await ports.listWorkbookPaperIds(tx),
          await ports.readAttempts(tx, read),
          id => readPaper(tx, id),
          id => ports.sourceView(read, id),
          workbookUnavailable,
        );
      }),
    preSubmitPitfalls: (id: string, options: Record<string, unknown> = {}) =>
      ports.snapshot(tx => ports.readPreSubmitPitfalls(tx, ports.paperIdOf(id), options)),
    async examTimeValue(paperValue: string, attemptValue: string, access: ExamTimeAccessT = {} as ExamTimeAccessT): Promise<ExamTimeViewT> {
      const paperId = ports.paperIdOf(paperValue);
      const attemptId = ports.factIdOf(attemptValue, '找不到这次作答。');
      const opened = await ports.snapshot(async tx => {
        const bundle = await ports.openExamTimeBundle(
          tx,
          paperId,
          attemptId,
          (release, attemptRef, epochs) =>
            ports.readFormalAssessment(tx, release, attemptRef, {
              ...epochs,
              ...(access.purpose ? { purpose: access.purpose } : {}),
              ...(access.maySend ? { maySend: access.maySend } : {}),
            }),
          access,
        );
        if (bundle) return { bundle };
        const read = ports.storageRead(tx);
        const paper = await read.fact(paperId, { mode: 'following' }).catch(() => undefined);
        const attempt = await read.fact(attemptId, { mode: 'following' }).catch(() => undefined);
        return {
          paperRef: { id: paperId, rev: (paper?.ref.rev ?? 1) as Revision },
          attemptRef: { id: attemptId, rev: (attempt?.ref.rev ?? 1) as Revision },
        };
      });
      return 'bundle' in opened
        ? deriveExamTimeValue(opened.bundle!, access.maySend)
        : ports.unknownExamTimeValue(opened.paperRef, opened.attemptRef);
    },
    readingLabels: (id: string, query: URLSearchParams, signal: AbortSignal) => ports.capsules.labels(ports.paperIdOf(id), query, signal),
    readingContext: (id: string, input: Record<string, unknown>, signal: AbortSignal) => ports.capsules.event(ports.paperIdOf(id), input, signal),
    sheet: (id: string) =>
      ports.snapshot(async tx => {
        const { paper, revision } = await ports.readPaperSnapshot(tx, ports.paperIdOf(id));
        return { revision, title: paper.title, questions: ports.workbookQuestionsView(paper) };
      }),
    recordPresentation: (id: string, input: unknown) =>
      ports.lockedTx(tx =>
        ports.runWorkbookPresentation({
          id,
          input,
          stableId,
          locked: (run: () => Promise<void>) => run(),
          read: () => ports.storageRead(tx),
          record: async (key: CommandId, data: Json) => {
            await ports.boundActivity(tx)({
              purpose: ports.storagePurpose,
              id: key,
              type: ports.recordWorkbookPresentationCommand,
              input: { id: key, data },
            });
          },
        }),
      ),
    review: (): Promise<ReviewT[]> =>
      ports.snapshot(async tx =>
        ports.projectWorkbookReview(
          await ports.readAttempts(tx, ports.storageRead(tx)),
          await ports.allAssessments(tx),
          async pid => {
            try {
              return Boolean(await readPaperOrNull(tx, factId(pid)));
            } catch (error) {
              if (workbookUnavailable(error)) return false;
              throw error;
            }
          },
          (paper, ref) => formalAssessment(tx, paper, ref).then(found => found?.result),
        ),
      ),
    async save(input: unknown): Promise<DetailT> {
      if (ports.includesBankReferences(input)) return get((await ports.lockedTx(tx => saveBank(tx, input))).id);
      return get(
        await ports.runWorkbookSavePaper({
          input,
          now: new Date().toISOString(),
          stableId,
          prepareRelease: ports.prepareWorkbookRelease,
          readPaperOrNull: (pid: FactId) => ports.snapshot(tx => readPaperOrNull(tx, pid)),
          sourceAvailable: (mid: string) => ports.snapshot(async tx => (await ports.sourceView(ports.storageRead(tx), mid)).available),
          saveCommand: async (request: { id: CommandId; type: string; input: Json; deletionWatermark?: string }) => {
            await ports.handleActivity({ purpose: ports.storagePurpose, ...request });
          },
        }),
      );
    },
    uploadAttachment(paperValue: string, input: { bytes: AttachmentInputT } & Record<string, unknown>) {
      if (!ports.hasCaptureModule) ports.fail(500, '原件存储模块未启用。');
      return ports.lockedTx(tx =>
        ports.runWorkbookAttachmentUpload({
          paperValue,
          input,
          captureCommandType: ports.captureSourceCommand,
          generatedRequestId: ports.newRequestId(),
          stableId,
          sha256: ports.sha256,
          parseWatermark: ports.submittedWatermark,
          locked: <T>(run: () => Promise<T>) => run(),
          withOriginal: (originalId: string, bytes: AttachmentInputT, original: unknown, run: (install: () => Promise<void>) => Promise<unknown>) =>
            ports.withOriginal(originalId, bytes, original, run),
          assertUnburned: (kind: 'fact' | 'command', ids: readonly string[]) => ports.assertUnburned(tx, kind, ids),
          assertDeletionWatermark: (wm: string) => ports.assertDeletionWatermark(tx, wm),
          readDeletionWatermark: () => ports.readDeletionWatermark(tx),
          readPaperSnapshot: (pid: FactId) => ports.readPaperSnapshot(tx, pid),
          readRecordedCommand: (cid: CommandId) => ports.readRecordedCommand(tx, cid),
          read: () => ports.storageRead(tx),
          captureSource: (req: { id: CommandId; input: Json; deletionWatermark?: string }) => ports.captureSourceInTx(tx, req),
        }),
      );
    },
    async submit(id: string, input: unknown): Promise<DetailT> {
      const prepared = ports.prepareWorkbookSubmit(id, input, new Date().toISOString());
      const deletionWatermark = ports.submittedWatermark(input);
      await ports.lockedTx(tx =>
        ports.runWorkbookSubmitTransaction({
          prepared,
          deletionWatermark,
          assertUnburned: (kind: 'fact' | 'command', ids: readonly string[]) => ports.assertUnburned(tx, kind, ids),
          assertDeletionWatermark: (wm: string) => ports.assertDeletionWatermark(tx, wm),
          readPaperSnapshot: (pid: FactId) => ports.readPaperSnapshot(tx, pid),
          isPracticeWorkbook: (pid: FactId) => ports.isPracticeWorkbook(tx, pid),
          readAttemptOrNull: (aid: FactId) => ports.readAttemptOrNull(tx, aid),
          readRecordedCommand: (cid: CommandId) => ports.readRecordedCommand(tx, cid),
          read: () => ports.storageRead(tx),
          hasOnceAttachmentReuse: (attemptId: FactId, onceIds: readonly FactId[]) =>
            ports.hasWorkbookOnceAttachmentReuse(tx, attemptId, onceIds),
          checkFrozenSubmission: ports.checkFrozenSubmission,
          submitCommand: (pending: boolean, request: CommandRequest) =>
            ports.submitBoundCommand(tx, pending, prepared.paperId, request),
        }),
      );
      return get(prepared.paperId);
    },
    async assess(paperValue: string, attemptValue: string, input: unknown): Promise<DetailT> {
      const { paperId, attemptId, request } = ports.parseAssessmentParams(paperValue, attemptValue, input);
      const selected = await ports.snapshot(async tx => {
        const chosen = await ports.selectRubricAssessment({
          paperId,
          attemptId,
          questionId: request.questionId,
          stableId,
          fail: ports.fail,
          readPaper: (pid: FactId) => readPaper(tx, pid),
          readAttemptOrNull: (aid: FactId) => ports.readAttemptOrNull(tx, aid),
          read: () => ports.storageRead(tx),
          unavailable: isFactUnavailable,
          allAssessments: (pid: FactId, aid?: string) => ports.allAssessments(tx, pid, aid),
        });
        return {
          ...chosen,
          manifest: parseManifest({
            version: 1,
            learner: tx.learner,
            purpose: ports.storagePurpose,
            gatherTick: await readLearnerClock(tx),
            inputs: chosen.manifestInputs,
          }),
        };
      });
      const settings = await ports.loadAssessmentSettings();
      ports.validateRubricRoute({ request, inputRoute: (input as Record<string, unknown>).route, settings });
      const prior = selected.existing;
      if (prior && (prior.verdict !== 'pending' || prior.requestId === request.requestId)) return get(paperId);
      const generation =
        prior?.id ??
        stableId('rubric-input', JSON.stringify(selected.manifest.inputs), request.providerBaseUrl, request.publicSearchQuery ?? '');
      const runAssessmentEffect = async (
        step: { provider: string } & Record<string, unknown>,
        invoke: (providerEffectId: string) => Promise<Json>,
      ) => {
        const desc = ports.buildRubricEffectInput({
          attemptId,
          paperId,
          question: selected.question,
          request,
          baseUrl: settings.baseUrl,
          step,
          generation,
        });
        return ports.runRubricEffect(
          attemptId,
          desc,
          invoke,
          async tx => {
            const current = await ports.loadAssessmentSettings();
            ports.validateRubricPreSend({
              sameProvider: ports.sameActiveProvider(settings, current),
              sameApiKey: current.apiKey === settings.apiKey,
              isSearchStep: step.provider === 'tool:exa_search',
              allowSearch: current.allowSearch,
              sameExaKey: current.exaApiKey === settings.exaApiKey,
              manifestValid: (await revalidateManifest(tx, selected.manifest)).kind === 'valid',
              fail: ports.fail,
            });
          },
          selected.independent && !request.publicSearchQuery ? selected.manifest : undefined,
        );
      };
      let result;
      try {
        result = await ports.invokeAssessAgent(selected.question, selected.answer, settings, runAssessmentEffect, request.publicSearchQuery);
      } catch (error) {
        result = ports.classifyRubricError(error);
      }
      const publication = ports.buildRubricPublication({
        attemptId,
        paperId,
        assessmentId: selected.assessmentId,
        generation,
        question: selected.question,
        request,
        result,
        assessedAt: new Date().toISOString(),
        priorId: prior?.id,
        stableId,
        route: {
          providerBaseUrl: settings.baseUrl,
          requestedModel: settings.model,
          providerProtocol: settings.protocol,
          providerId: settings.activeProviderId,
        },
      });
      await ports.lockedTx(async tx => {
        if ((await revalidateManifest(tx, selected.manifest)).kind !== 'valid') ports.fail(409, '本次批改依据已经变化。');
        if ((await ports.allAssessments(tx, paperId, selected.assessmentId)).get(attemptId)?.[0]?.id !== prior?.id) return;
        await tx.withLearnerWrite(async tick => {
          await storeSettledValue(tx, tick, { ...publication, manifest: selected.manifest }, ports.hooks);
        });
      });
      return get(paperId);
    },
  };
}
