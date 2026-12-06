import { readWorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  commandId,
  derivationId,
  factId,
  FactNotFoundError,
  isJson,
  listLiveFactRows,
  type CommandId,
  type FactId,
  type FactSnapshot,
  type Json,
  type JsonObject,
  type ReadContext,
  type Revision,
} from '@mangekyo/kernel';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { materialType, storagePurpose, textMaterial } from './library-values.ts';
import { practiceCustodyType } from './sealed-practice.ts';
import {
  asReadTx,
  asRecords,
  compareCreatedId,
  isPositiveRevision,
  openFactOrNull,
  optionalRecord,
  sameJsonValue,
  tryFactId,
} from './validation.ts';
import { completedLegacyRubric, legacyRubricInput, rubricAssessmentIdentity, sameWorkbookDraft } from './workbook-assessment-values.ts';
import {
  buildWorkbookAttachmentSourceEnvelope,
  parseWorkbookAttachmentSource,
  prepareWorkbookAttachmentUpload,
  readWorkbookQuestionAttachments,
  uniqueWorkbookAttachmentIds,
  workbookAttachmentErrorStatus,
  workbookAttachmentRecordedAt,
  workbookAttachmentUrl,
  type WorkbookAttachmentUploadInput,
  type WorkbookAttachmentUploadReceipt,
  type WorkbookQuestionAttachments,
} from './views/workbook-attachments.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import {
  openWorkbookCorrectionTarget,
  readWorkbookCorrections,
  sameWorkbookCorrectionAttempt,
  workbookCorrectionItems,
  workbookCorrectionTarget,
  workbookCorrectionType,
} from './workbook-correction.ts';
import {
  authorizeWorkbookPresentation,
  recordWorkbookPresentationCommand,
  workbookPresentation,
  WorkbookPresentationError,
} from './workbook-presentation.ts';
import {
  checkWorkbookPacingItems,
  gradeWorkbook,
  independentlyAuthoredPaper,
  saveWorkbookPaperCommand,
  submitWorkbookAttemptCommand,
  workbookAssessmentRequest,
  workbookAssessmentResult,
  workbookAttempt,
  workbookAttemptRequest,
  workbookAttemptType,
  workbookBankReference,
  workbookDraft,
  workbookPaper,
  workbookPaperType,
  workbookQuestionsView,
  workbookRequestId,
  WorkbookRevisionMismatch,
  workbookRubricAssessmentType,
  workbookRubricAssessmentVersion,
  WorkbookSourceMismatch,
  type WorkbookAnswer,
  type WorkbookAssessmentRequest,
  type WorkbookAttempt,
  type WorkbookAttemptRequest,
  type WorkbookDetail,
  type WorkbookDraft,
  type WorkbookPaper,
  type WorkbookQuestionView,
  type WorkbookRubricAssessmentView,
  type WorkbookRubricQuestion,
  type WorkbookSourceView,
} from './views/workbook-values.ts';
import { projectWorkbookDetail, type readWorkbookAttempts } from './workbook-views.ts';

export class UncertainRubricEffect extends Error {}
type StableId = (...parts: string[]) => string;
type FactRevisionRef = { id: FactId; rev: Revision };
type PaperMount = { paper: FactRevisionRef; epoch: string };
type RecordedCommand = { type: string; state: string; input: unknown };
export type WorkbookFail = (status: number, message: string) => never;
export type WorkbookErrorChecks = {
  readonly fail: WorkbookFail;
  readonly isRequestError: (error: unknown) => boolean;
  readonly isReadDenied: (error: unknown) => boolean;
  readonly isLifecycleError: (error: unknown) => boolean;
};
type InputChecks = Pick<WorkbookErrorChecks, 'fail' | 'isRequestError'>;
type ReadChecks = Pick<WorkbookErrorChecks, 'fail' | 'isReadDenied'>;
type WriteChecks = Pick<WorkbookErrorChecks, 'fail' | 'isRequestError' | 'isReadDenied'>;
export type WorkbookPaperSnapshot =
  | { paper: WorkbookPaper; revision: Revision; pending: true; epoch?: undefined }
  | { paper: WorkbookPaper; revision: Revision; epoch: string; pending?: undefined };
type PreparedWorkbookSubmit = {
  readonly paperId: FactId;
  readonly data: WorkbookAttemptRequest;
  readonly attemptId: FactId;
  readonly attachmentIds: readonly FactId[];
  readonly paperRev: Revision | undefined;
  readonly versioned: boolean;
  readonly legacyCommand: CommandId;
  readonly versionedCommand: CommandId;
};

const isCommandConflict = (error: unknown) =>
  error instanceof Error && error.message === 'Command ID already used with a different command identity';
const failAttachmentError = (error: unknown, fail: WorkbookFail): void => {
  const status = workbookAttachmentErrorStatus(error);
  if (status) fail(status, (error as Error).message);
};
function invalidInput(error: unknown, message: string, checks: InputChecks): never {
  if (checks.isRequestError(error)) throw error;
  checks.fail(400, error instanceof Error ? error.message : message);
}
function parseOrInvalid<T>(run: () => T, message: string, checks: InputChecks): T {
  try {
    return run();
  } catch (error) {
    invalidInput(error, message, checks);
  }
}
export function workbookFactIdOf(value: unknown, message: string, fail: WorkbookFail): FactId {
  const id = tryFactId(value);
  if (!id) fail(404, message);
  return id;
}
export function mapWorkbookReadFailure(error: unknown, missing: string, denied: string, checks: ReadChecks): never {
  if (error instanceof FactNotFoundError) checks.fail(404, missing);
  if (checks.isReadDenied(error) || error instanceof WorkbookSourceMismatch) checks.fail(403, denied);
  throw error;
}
export async function readWorkbookSourceView(
  read: ReadContext,
  id: string,
  unavailable: (error: unknown) => boolean,
): Promise<WorkbookSourceView> {
  const fact = await openFactOrNull(read, factId(id), { mode: 'following' }, unavailable);
  return fact?.type === materialType
    ? { id, title: textMaterial(fact.value).title, available: true }
    : { id, title: null, available: false };
}

export async function listWorkbookPaperIds(tx: ActivityEvidenceReadScope): Promise<FactId[]> {
  return (
    await tx.query<{ id: string }>(
      `SELECT id, created_tick FROM facts WHERE learner_id=$1 AND type=$2 AND retracted_rev IS NULL
     UNION ALL
     SELECT r.data#>>'{paper,id}' AS id, f.created_tick FROM facts f
       JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.type=$3 AND f.retracted_rev IS NULL AND r.kind='value' AND r.data->>'kind'='sealed'
       AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=r.data#>>'{paper,id}')
     ORDER BY created_tick DESC, id`,
      [tx.learner, workbookPaperType, practiceCustodyType],
    )
  ).rows.map(row => factId(row.id));
}

export async function listWorkbookCorrectionIds(tx: ActivityEvidenceReadScope, paperId: FactId, attemptId?: FactId): Promise<FactId[]> {
  return (await listLiveFactRows(asReadTx(tx), { types: [workbookCorrectionType] }))
    .filter(row => {
      const data = optionalRecord(row.data);
      return data?.paperId === paperId && (attemptId === undefined || optionalRecord(data.attempt)?.id === attemptId);
    })
    .sort(compareCreatedId)
    .map(row => row.id);
}

export async function hasWorkbookOnceAttachmentReuse(
  tx: ActivityEvidenceReadScope,
  attemptId: FactId,
  onceIds: readonly FactId[],
): Promise<boolean> {
  if (!onceIds.length) return false;
  const onceSet = new Set<string>(onceIds);
  return (await listLiveFactRows(asReadTx(tx), { types: [workbookAttemptType] })).some(
    row => row.id !== attemptId && asRecords(optionalRecord(row.data)?.basis).some(b => typeof b.id === 'string' && onceSet.has(b.id)),
  );
}

export async function readWorkbookPaperSnapshot(ports: {
  id: FactId;
  factType: (id: FactId) => Promise<string | null>;
  assertUnburnedFact: (ids: readonly string[]) => Promise<void>;
  sealedPracticePaper: (
    id: FactId,
  ) => Promise<{ paper: WorkbookPaper; custody: { value: { paper: { rev: Revision } } } } | null | undefined>;
  read: () => ReadContext;
  checks: ReadChecks;
}): Promise<WorkbookPaperSnapshot> {
  const type = await ports.factType(ports.id);
  if (type === null) {
    await ports.assertUnburnedFact([ports.id]);
    const opened = await ports.sealedPracticePaper(ports.id);
    if (opened) return { paper: opened.paper, revision: opened.custody.value.paper.rev, pending: true };
  }
  if (type !== workbookPaperType) ports.checks.fail(404, '找不到这份试卷。');
  try {
    const read = ports.read();
    const fact = await read.fact(ports.id, { mode: 'following' });
    const paper = workbookPaper(fact.value);
    await readFrozenWorkbookBank(read, paper);
    return { paper, revision: fact.ref.rev, epoch: fact.accessEpoch };
  } catch (error) {
    mapWorkbookReadFailure(error, '找不到这份试卷。', '这份试卷当前不可读取。', ports.checks);
  }
}

export async function readWorkbookAttemptOrNull(ports: {
  id: FactId;
  factType: (id: FactId) => Promise<string | null>;
  read: () => ReadContext;
  checks: ReadChecks;
}): Promise<WorkbookAttempt | null> {
  if ((await ports.factType(ports.id)) !== workbookAttemptType) return null;
  try {
    return workbookAttempt((await ports.read().fact(factId(ports.id), { mode: 'following' })).value);
  } catch (error) {
    mapWorkbookReadFailure(error, '找不到这次作答。', '这次作答当前不可读取。', ports.checks);
  }
}

export async function runWorkbookBankSave(ports: {
  partEdges?: (ids: readonly string[]) => Promise<Record<string, string>>;
  input: unknown;
  deletionWatermark: string;
  now: string;
  stableId: StableId;
  checks: WorkbookErrorChecks;
  assertUnburnedFact: (ids: readonly string[]) => Promise<void>;
  readRecordedCommand: (id: CommandId) => Promise<{ input: unknown } | null | undefined>;
  saveCommand: (request: {
    id: CommandId;
    type: typeof saveWorkbookPaperCommand;
    deletionWatermark: string;
    input: { id: FactId; bankDraft: Json; savedAt: string };
  }) => Promise<{ state: string; wrote: readonly { id: FactId }[] }>;
  readPaper: (paperId: FactId) => Promise<WorkbookPaper>;
}): Promise<{ id: FactId }> {
  const checks: WorkbookErrorChecks = ports.checks;
  if (!isJson(ports.input) || !optionalRecord(ports.input)) checks.fail(400, '题库组卷格式无效。');
  const { requestId, title, questions, materialId, assessmentRelease } = ports.input as JsonObject;
  if (assessmentRelease !== undefined) checks.fail(400, '题库题项的评估契约由服务器冻结。');
  const paperId = factId(
    ports.stableId(
      'workbook-paper',
      parseOrInvalid(() => workbookRequestId(requestId), '题库请求标识无效。', checks),
    ),
  );
  const key = commandId(ports.stableId('save-workbook-paper', paperId));
  const bankDraft = { title, questions, materialId: materialId ?? null };
  if (!isJson(bankDraft)) checks.fail(400, '题库组卷格式无效。');
  await ports.assertUnburnedFact([paperId, ...(typeof materialId === 'string' ? [materialId] : [])]);
  const previous = (
    (await ports.readRecordedCommand(key))?.input as { input?: { savedAt?: string; bankDraft?: { partEdges?: JsonObject } } } | undefined
  )?.input;
  try {
    const refIds = Array.isArray(questions) ? questions.map(workbookBankReference).flatMap(r => (r ? [r.id] : [])) : [];
    if (refIds.length) await ports.assertUnburnedFact(refIds);
    const edges = previous ? previous.bankDraft?.partEdges : await ports.partEdges?.(refIds);
    const draft = edges && Object.keys(edges).length ? { ...(bankDraft as JsonObject), partEdges: edges } : bankDraft;
    const receipt = await ports.saveCommand({
      id: key,
      type: saveWorkbookPaperCommand,
      deletionWatermark: ports.deletionWatermark,
      input: { id: paperId, bankDraft: draft, savedAt: previous?.savedAt ?? ports.now },
    });
    if (receipt.state !== 'done' || !receipt.wrote.some(ref => ref.id === paperId)) checks.fail(409, '试卷发放未完成。');
    await ports.readPaper(paperId);
    return { id: paperId };
  } catch (error) {
    if (checks.isLifecycleError(error)) throw error;
    if (error instanceof WorkbookSourceMismatch || isCommandConflict(error)) checks.fail(409, '题版、来源、独立核验或请求标识已变化。');
    invalidInput(error, '试卷格式无效。', checks);
  }
}

export async function runWorkbookSavePaper<TRelease extends NonNullable<WorkbookPaper['assessmentRelease']>>(ports: {
  input: unknown;
  now: string;
  stableId: StableId;
  checks: WriteChecks;
  prepareRelease: (release: unknown, paperId: FactId, draft: WorkbookDraft) => TRelease;
  readPaperOrNull: (paperId: FactId) => Promise<WorkbookPaper | null>;
  sourceAvailable: (materialId: string) => Promise<boolean>;
  saveCommand: (request: {
    id: CommandId;
    type: typeof saveWorkbookPaperCommand;
    input: { id: FactId; data: WorkbookPaper; expectedIntakeRev?: number };
  }) => Promise<void>;
}): Promise<FactId> {
  const { checks } = ports;
  const { paperId, draft, expectedIntakeRev } = parseOrInvalid(
    () => {
      const row = ports.input as { requestId?: unknown; assessmentRelease?: unknown; expectedIntakeRev?: unknown } | null;
      const id = factId(ports.stableId('workbook-paper', workbookRequestId(row?.requestId)));
      const parsedDraft: WorkbookDraft & Pick<WorkbookPaper, 'assessmentRelease'> = workbookDraft(ports.input);
      const intakeRev = row?.expectedIntakeRev;
      if (intakeRev !== undefined && !isPositiveRevision(intakeRev)) throw new Error('题卡版本无效。');
      if (row?.assessmentRelease !== undefined)
        parsedDraft.assessmentRelease = ports.prepareRelease(row.assessmentRelease, id, parsedDraft);
      return { paperId: id, draft: parsedDraft, expectedIntakeRev: intakeRev };
    },
    '试卷格式无效。',
    checks,
  );
  const existing = await ports.readPaperOrNull(paperId);
  if (existing) {
    if (!sameWorkbookDraft(existing, draft)) checks.fail(409, '同一个请求标识已经用于不同的试卷。');
    return paperId;
  }
  if (draft.materialId !== null && !(await ports.sourceAvailable(draft.materialId))) checks.fail(400, '来源材料不存在或当前不可读取。');
  try {
    await ports.saveCommand({
      id: commandId(ports.stableId('save-workbook-paper', paperId)),
      type: saveWorkbookPaperCommand,
      input: { id: paperId, data: { ...draft, savedAt: ports.now }, ...(expectedIntakeRev === undefined ? {} : { expectedIntakeRev }) },
    });
  } catch (error) {
    if (error instanceof WorkbookSourceMismatch) checks.fail(409, error.message);
    if (error instanceof FactNotFoundError) checks.fail(409, '找不到引用的来源版本。');
    if (checks.isReadDenied(error)) checks.fail(409, '来源材料已撤回，不能保存这份试卷。');
    if (isCommandConflict(error)) {
      const saved = await ports.readPaperOrNull(paperId);
      if (saved && sameWorkbookDraft(saved, draft)) return paperId;
      checks.fail(409, '同一个请求标识已经用于不同的试卷。');
    }
    throw error;
  }
  return paperId;
}

export async function loadWorkbookDetail<
  TQuestion extends WorkbookQuestionView,
  TFormal extends { releaseRef?: unknown; score?: { earned: number; maximum: number } | null },
>(ports: {
  paperId: FactId;
  snapshot: WorkbookPaperSnapshot;
  sealedPractice: boolean;
  read: ReadContext;
  unavailable: (error: unknown) => boolean;
  sourceView: (materialId: string) => Promise<WorkbookSourceView>;
  assessments: Map<string, WorkbookRubricAssessmentView[]>;
  attempts: Awaited<ReturnType<typeof readWorkbookAttempts>>;
  correctionIds: () => Promise<FactId[]>;
  historicalMount: (fact: FactSnapshot) => Promise<PaperMount | null | undefined>;
  projectQuestions: (paper: WorkbookPaper, mount: PaperMount) => Promise<TQuestion[]>;
  formalAssessment: (
    paper: WorkbookPaper,
    ref: FactRevisionRef,
  ) => Promise<{ view: TFormal; result: Parameters<typeof workbookCorrectionItems>[2] } | undefined>;
}): Promise<
  WorkbookDetail & {
    assessmentReleaseRef?: TFormal['releaseRef'];
    attempts: (WorkbookDetail['attempts'][number] & {
      rev: number;
      formalAssessment?: TFormal;
      paperRev?: number;
      questions: TQuestion[];
    })[];
  }
> {
  const { paper, revision, epoch, pending } = ports.snapshot;
  const source = paper.materialId === null ? null : await ports.sourceView(paper.materialId);
  const corrections = ports.attempts.length
    ? await readWorkbookCorrections(await ports.correctionIds(), ports.read, ports.unavailable)
    : new Map();
  const questions = pending
    ? (workbookQuestionsView(paper) as TQuestion[])
    : await ports.projectQuestions(paper, { paper: { id: ports.paperId, rev: revision }, epoch });
  return projectWorkbookDetail(
    ports.paperId,
    revision,
    paper,
    source,
    Boolean(pending) || ports.sealedPractice,
    { questions, attempts: ports.attempts, assessments: ports.assessments, corrections, read: ports.read },
    {
      async frozenAttempt(fact, attempt) {
        try {
          await readFrozenWorkbookBank(ports.read, attempt.paper);
        } catch (error) {
          if (ports.unavailable(error) || error instanceof WorkbookSourceMismatch) return;
          throw error;
        }
        const mount = await ports.historicalMount(fact);
        return mount
          ? { questions: await ports.projectQuestions(attempt.paper, mount), paperRev: mount.paper.rev }
          : attempt.paperRev === undefined
            ? { questions: [] }
            : undefined;
      },
      formalAssessment: ports.formalAssessment,
    },
    ports.unavailable,
  );
}

export async function runWorkbookCorrection(ports: {
  paperId: string;
  attemptId: string;
  input: Record<string, unknown>;
  deletionWatermark: string;
  stableId: StableId;
  unavailable: (error: unknown) => boolean;
  checks: WriteChecks;
  assertDeletionWatermark: (watermark: string) => Promise<void>;
  read: () => ReadContext;
  hasHistoricalMount: (paperId: FactId, original: FactSnapshot, read: ReadContext) => Promise<boolean>;
  formalResult: (paper: WorkbookPaper, ref: FactRevisionRef) => Promise<Parameters<typeof workbookCorrectionItems>[2]>;
  gradesForAttempt: (paperId: FactId, attemptId: string) => Promise<readonly WorkbookRubricAssessmentView[]>;
  correctionIds: (paperId: FactId, attemptId: FactId) => Promise<FactId[]>;
  recordCorrection: (id: FactId, data: ReturnType<typeof workbookCorrectionTarget>) => Promise<{ state: string }>;
}): Promise<{ id: FactId }> {
  const data = parseOrInvalid(
    () =>
      workbookCorrectionTarget({
        paperId: ports.paperId,
        attempt: { id: ports.attemptId, rev: ports.input.attemptRev },
        itemId: ports.input.itemId,
      }),
    '订正请求无效。',
    ports.checks,
  );
  try {
    await ports.assertDeletionWatermark(ports.deletionWatermark);
    const read = ports.read();
    const { fact: original, attempt } = await openWorkbookCorrectionTarget(read, data);
    if (!(await ports.hasHistoricalMount(data.paperId, original, read))) ports.checks.fail(409, '无法确认这次作答的原卷版本。');
    const [formalResult, grades, appeals] = await Promise.all([
      ports.formalResult(attempt.paper, original.ref),
      ports.gradesForAttempt(data.paperId, ports.attemptId),
      readWorkbookAppealGrades(read, attempt.paperId, original.ref, [{ id: data.itemId }]),
    ]);
    if (!workbookCorrectionItems(attempt, grades, formalResult, appeals).includes(data.itemId))
      throw new WorkbookSourceMismatch('这道题没有可订正的错题或部分得分结果。');
    const saved = (await readWorkbookCorrections(await ports.correctionIds(data.paperId, original.ref.id), read, ports.unavailable))
      .get(original.ref.id)
      ?.find(r => r.itemId === data.itemId && sameWorkbookCorrectionAttempt(r, original));
    if (saved) return { id: saved.id };
    const id = factId(
      ports.stableId('workbook-correction', original.ref.id, String(original.ref.rev), String(original.accessEpoch), data.itemId),
    );
    if ((await ports.recordCorrection(id, data)).state !== 'done') ports.checks.fail(409, '原订正记录当前不可使用。');
    return { id };
  } catch (error) {
    mapWorkbookReadFailure(error, '找不到订正对应的作答。', '订正对应的卷面或作答已不可用。', ports.checks);
  }
}

export async function runWorkbookPresentation(ports: {
  id: string;
  input: unknown;
  stableId: StableId;
  checks: ReadChecks;
  read: () => ReadContext;
  record: (key: CommandId, data: ReturnType<typeof workbookPresentation>) => Promise<void>;
}) {
  try {
    const data = workbookPresentation(ports.input);
    if (data.paper.id !== ports.id || 'issuanceId' in data) throw new WorkbookPresentationError('呈现卷面不匹配。');
    const key = commandId(ports.stableId(recordWorkbookPresentationCommand, JSON.stringify(data)));
    await authorizeWorkbookPresentation(ports.read(), data);
    await ports.record(key, data);
    if (data.phase === 'permit') return { permit: key };
    if (data.kind === 'solution' && data.phase === 'displayed') return { recorded: true, displayId: key };
  } catch (error) {
    if (error instanceof WorkbookPresentationError) ports.checks.fail(400, error.message);
    mapWorkbookReadFailure(error, '找不到呈现的试卷。', '这份试卷当前不可读取。', ports.checks);
  }
  return { recorded: true };
}

export function prepareWorkbookSubmit(
  id: string,
  input: unknown,
  now: string,
  stableId: StableId,
  checks: InputChecks,
): PreparedWorkbookSubmit {
  const paperId = workbookFactIdOf(id, '找不到这份试卷。', checks.fail);
  const data = parseOrInvalid(() => workbookAttemptRequest(input, { paperId, submittedAt: now }), '作答格式无效。', checks);
  const attemptId = factId(stableId('workbook-attempt', paperId, data.requestId));
  return {
    paperId,
    data,
    attemptId,
    attachmentIds: uniqueWorkbookAttachmentIds(data.questionAttachments),
    paperRev: data.paperRev,
    versioned: data.paperRev !== undefined,
    legacyCommand: commandId(stableId('submit-workbook-attempt', attemptId)),
    versionedCommand: commandId(stableId('submit-versioned-workbook-attempt', data.requestId)),
  };
}

export async function runWorkbookAttachmentUpload<TBytes extends Uint8Array>(ports: {
  paperValue: string;
  input: WorkbookAttachmentUploadInput<TBytes> & { readonly deletionWatermark?: unknown };
  captureCommandType: string;
  generatedRequestId: string;
  stableId: StableId;
  sha256: (bytes: TBytes) => string;
  parseWatermark: (input: { deletionWatermark: unknown }) => string;
  checks: WriteChecks;
  withOriginal: <T>(
    originalId: FactId,
    bytes: TBytes,
    original: { name: string; mediaType: string; size: number; sha256: string },
    run: (install: () => Promise<void>) => Promise<T>,
  ) => Promise<T>;
  assertUnburned: (kind: 'fact' | 'command', ids: readonly string[]) => Promise<void>;
  assertDeletionWatermark: (watermark: string) => Promise<void>;
  readDeletionWatermark: () => Promise<string>;
  readPaperSnapshot: (paperId: FactId) => Promise<WorkbookPaperSnapshot>;
  readRecordedCommand: (id: CommandId) => Promise<RecordedCommand | null | undefined>;
  read: () => ReadContext;
  captureSource: (request: {
    id: CommandId;
    deletionWatermark?: string;
    input: { id: FactId; envelope: JsonObject; purpose: string[] };
  }) => Promise<{ state: string }>;
}): Promise<{ receipt: WorkbookAttachmentUploadReceipt; watermark: string }> {
  const { checks } = ports;
  const paperId = workbookFactIdOf(ports.paperValue, '找不到这份试卷。', checks.fail);
  const explicitWatermark =
    ports.input.deletionWatermark === undefined ? undefined : ports.parseWatermark({ deletionWatermark: ports.input.deletionWatermark });
  let prepared;
  try {
    prepared = prepareWorkbookAttachmentUpload({ ...ports.input, generatedRequestId: ports.generatedRequestId });
  } catch (error) {
    failAttachmentError(error, checks.fail);
    invalidInput(error, '单题图片上传请求无效。', checks);
  }
  const originalId = factId(ports.stableId('workbook-attachment', paperId, prepared.requestId));
  const cmdId = commandId(ports.stableId('capture-workbook-attachment', paperId, prepared.requestId));
  const sha256 = ports.sha256(ports.input.bytes);
  try {
    return await ports.withOriginal(
      originalId,
      ports.input.bytes,
      { name: prepared.name, mediaType: prepared.mimeType, size: prepared.size, sha256 },
      async install => {
        await ports.assertUnburned('fact', [paperId, originalId]);
        await ports.assertUnburned('command', [cmdId]);
        if (explicitWatermark !== undefined) await ports.assertDeletionWatermark(explicitWatermark);
        const watermark = explicitWatermark ?? (await ports.readDeletionWatermark());
        const { paper } = await ports.readPaperSnapshot(paperId);
        if (prepared.itemId !== undefined && !paper.questions.some(q => q.id === prepared.itemId))
          checks.fail(400, '所选题号不在目标试卷中。');
        const prior = await ports.readRecordedCommand(cmdId);
        if (prior && prior.type !== ports.captureCommandType) checks.fail(409, '同一个请求标识已用于其他操作。');
        const existing = prior ? await ports.read().fact(originalId, { mode: 'following' }) : null;
        const envelope = buildWorkbookAttachmentSourceEnvelope({
          originalId,
          paperId,
          ...(prepared.itemId === undefined ? {} : { itemId: prepared.itemId }),
          scope: prepared.scope,
          name: prepared.name,
          title: prepared.title,
          mimeType: prepared.mimeType,
          size: prepared.size,
          sha256,
          recordedAt: (existing && workbookAttachmentRecordedAt(existing)) ?? new Date().toISOString(),
        });
        const saved = await ports.captureSource({
          id: cmdId,
          ...(explicitWatermark === undefined ? {} : { deletionWatermark: explicitWatermark }),
          input: { id: originalId, envelope, purpose: [...prepared.purpose] },
        });
        if (saved.state !== 'done') checks.fail(409, '附件保存未完成。');
        if (!prior) await install();
        return {
          watermark,
          receipt: {
            originalId,
            rev: (existing?.ref.rev ?? 1) as Revision,
            url: workbookAttachmentUrl(originalId),
            mimeType: prepared.mimeType,
            scope: prepared.scope,
          },
        };
      },
    );
  } catch (error) {
    if (checks.isReadDenied(error) || error instanceof FactNotFoundError) checks.fail(409, '附件原件状态已变更。');
    if (isCommandConflict(error)) checks.fail(409, '同一个请求标识已经用于不同的附件。');
    throw error;
  }
}

export async function runWorkbookSubmitTransaction(ports: {
  prepared: PreparedWorkbookSubmit;
  deletionWatermark: string;
  checks: WriteChecks;
  assertUnburned: (kind: 'fact' | 'command', ids: readonly string[]) => Promise<void>;
  assertDeletionWatermark: (watermark: string) => Promise<void>;
  readPaperSnapshot: (paperId: FactId) => Promise<WorkbookPaperSnapshot>;
  isPracticeWorkbook: (paperId: FactId) => Promise<boolean>;
  readAttemptOrNull: (attemptId: FactId) => Promise<WorkbookAttempt | null>;
  readRecordedCommand: (id: CommandId) => Promise<RecordedCommand | null | undefined>;
  read: () => ReadContext;
  hasOnceAttachmentReuse: (attemptId: FactId, onceIds: readonly FactId[]) => Promise<boolean>;
  checkFrozenSubmission: (
    release: NonNullable<WorkbookPaper['assessmentRelease']>,
    ref: FactRevisionRef,
    answers: Record<string, WorkbookAnswer>,
    questionAttachments?: WorkbookQuestionAttachments,
  ) => void;
  submitCommand: (
    pending: boolean,
    request: {
      actor: 'learner';
      purpose: string;
      input: { id: FactId; data: WorkbookAttemptRequest };
      type: typeof submitWorkbookAttemptCommand;
      deletionWatermark: string;
      id: CommandId;
    },
  ) => Promise<void>;
}) {
  const { paperId, data, attemptId, attachmentIds, paperRev, versioned, legacyCommand, versionedCommand } = ports.prepared;
  const { checks } = ports;
  const conflict = (): never => checks.fail(409, '同一个提交标识已经用于不同的作答。');
  try {
    await ports.assertUnburned('fact', [attemptId, paperId, ...attachmentIds]);
    await ports.assertDeletionWatermark(ports.deletionWatermark);
    const snapshot = await ports.readPaperSnapshot(paperId);
    const sealed = Boolean(snapshot.pending) || (await ports.isPracticeWorkbook(paperId));
    if (sealed && versioned) checks.fail(400, '只有普通试卷接受逐题过程。');
    const existing = await ports.readAttemptOrNull(attemptId);
    if (existing && (existing.paperId !== paperId || existing.requestId !== data.requestId)) conflict();
    const envelope = { actor: 'learner' as const, purpose: storagePurpose, input: { id: attemptId, data } };
    const sameRecordedSubmit = (saved: WorkbookAttempt, recorded?: RecordedCommand | null) =>
      recorded?.type === submitWorkbookAttemptCommand &&
      recorded.state === 'done' &&
      sameJsonValue(recorded.input, { ...envelope, input: { id: attemptId, data: { ...data, submittedAt: saved.submittedAt } } });
    const legacyReplay = !versioned && existing !== null && existing.paperRev === undefined;
    if (!sealed) await ports.assertUnburned('command', [legacyReplay ? legacyCommand : versionedCommand]);
    if (!sealed && !legacyReplay) {
      const recorded = await ports.readRecordedCommand(versionedCommand);
      if (recorded || existing) {
        if (paperRev === undefined || !existing || !sameRecordedSubmit(existing, recorded)) return conflict();
        const read = ports.read();
        await read.fact(paperId, { mode: 'pinned', rev: paperRev });
        await readFrozenWorkbookBank(read, existing.paper);
        return;
      }
    }
    if (versioned && paperRev !== snapshot.revision) throw new WorkbookRevisionMismatch('卷版已变化，请刷新后交卷。');
    const paper = existing?.paper ?? snapshot.paper;
    const graded = parseOrInvalid(
      () => {
        checkWorkbookPacingItems(paper, data.pacing);
        const out = gradeWorkbook(paper, data.answers, data.questionAttachments);
        if (paper.assessmentRelease)
          ports.checkFrozenSubmission(
            paper.assessmentRelease,
            { id: attemptId, rev: 1 as Revision },
            out.answers,
            data.questionAttachments,
          );
        return out;
      },
      '作答格式无效。',
      checks,
    );
    if (existing) {
      const recorded = data.preSubmitRevisions !== undefined ? await ports.readRecordedCommand(legacyCommand) : undefined;
      if (
        !sameJsonValue(existing.answers, graded.answers) ||
        !sameJsonValue(existing.assessmentConsent ?? null, data.assessmentConsent ?? null) ||
        !sameJsonValue(existing.questionAttachments ?? null, data.questionAttachments ?? null) ||
        (data.preSubmitRevisions !== undefined && !sameRecordedSubmit(existing, recorded))
      )
        conflict();
      return;
    }
    if (attachmentIds.length) {
      const read = ports.read();
      const onceIds: FactId[] = [];
      for (const attachmentId of attachmentIds) {
        if (parseWorkbookAttachmentSource(await read.fact(attachmentId, { mode: 'following' }), paperId)?.scope === 'once')
          onceIds.push(attachmentId);
      }
      if (onceIds.length && (await ports.hasOnceAttachmentReuse(attemptId, onceIds)))
        checks.fail(409, '仅本次使用的图片附件已绑定到其他作答，请重新上传。');
    }
    await ports.submitCommand(Boolean(snapshot.pending), {
      ...envelope,
      type: submitWorkbookAttemptCommand,
      deletionWatermark: ports.deletionWatermark,
      id: versioned ? versionedCommand : legacyCommand,
    });
  } catch (error) {
    failAttachmentError(error, checks.fail);
    if (checks.isReadDenied(error) || error instanceof FactNotFoundError || error instanceof WorkbookSourceMismatch)
      checks.fail(403, '这份试卷或所选附件当前不可读取。');
    if (error instanceof WorkbookRevisionMismatch) checks.fail(409, error.message);
    if (isCommandConflict(error)) conflict();
    throw error;
  }
}

export const parseWorkbookAssessmentParams = (paperValue: string, attemptValue: string, input: unknown, checks: InputChecks) => ({
  paperId: workbookFactIdOf(paperValue, '找不到这份试卷。', checks.fail),
  attemptId: workbookFactIdOf(attemptValue, '找不到这次作答。', checks.fail),
  request: parseOrInvalid(() => workbookAssessmentRequest(input), '评分标准批改请求无效。', checks),
});

export async function selectWorkbookRubricAssessment(ports: {
  paperId: FactId;
  attemptId: FactId;
  questionId: string;
  stableId: StableId;
  fail: WorkbookFail;
  readPaper: (paperId: FactId) => Promise<WorkbookPaper>;
  readAttemptOrNull: (attemptId: FactId) => Promise<WorkbookAttempt | null>;
  read: () => ReadContext;
  unavailable: (error: unknown) => boolean;
  allAssessments: (paperId: FactId, assessmentId: FactId) => Promise<Map<string, WorkbookRubricAssessmentView[]>>;
}) {
  const paper = await ports.readPaper(ports.paperId);
  const attempt = await ports.readAttemptOrNull(ports.attemptId);
  if (!attempt || attempt.paperId !== ports.paperId) ports.fail(404, '找不到这次作答。');
  const input = legacyRubricInput(attempt, ports.questionId);
  if (input.state !== 'ready') ports.fail(input.status, input.reason);
  const { question, answer } = input;
  const assessmentId = factId(ports.stableId(...rubricAssessmentIdentity(ports.attemptId, question)));
  const reads = ports.read();
  const inputFor = (id: FactId, rev: Revision, accessEpoch: string) => ({
    kind: 'fact' as const,
    id,
    rev,
    accessEpoch,
    mode: 'following' as const,
  });
  const manifestInputs = [];
  for (const source of [ports.paperId, ports.attemptId]) {
    const rec = await reads.fact(source, { mode: 'following' });
    manifestInputs.push(inputFor(source, rec.ref.rev, rec.accessEpoch));
  }
  if (question.sharedMaterials?.length) {
    const tracked = new Map<FactId, FactSnapshot>();
    try {
      await readFrozenWorkbookBank(reads, attempt.paper, (fact, mode) => {
        if (mode === 'following') tracked.set(fact.ref.id, fact);
      });
    } catch (error) {
      if (ports.unavailable(error) || error instanceof WorkbookSourceMismatch) ports.fail(409, '共享材料来源当前不可读取。');
      throw error;
    }
    for (const fact of tracked.values()) manifestInputs.push(inputFor(fact.ref.id, fact.ref.rev, fact.accessEpoch));
  }
  const attached = await readWorkbookQuestionAttachments(
    async id => (await openFactOrNull(reads, id, { mode: 'following' }, ports.unavailable)) ?? null,
    attempt,
    question.id,
  );
  for (const { basis } of attached) manifestInputs.push(inputFor(basis.id, basis.rev, basis.epoch));
  return {
    question,
    answer,
    assessmentId,
    manifestInputs,
    independent: independentlyAuthoredPaper(paper) && independentlyAuthoredPaper(attempt.paper),
    existing: (await ports.allAssessments(ports.paperId, assessmentId)).get(ports.attemptId)?.[0],
  };
}

export function validateWorkbookRubricRoute({
  request,
  inputRoute,
  settings,
  routeMatches,
  fail,
}: {
  request: WorkbookAssessmentRequest;
  inputRoute: unknown;
  settings: { readonly allowSearch: boolean; readonly baseUrl: string };
  routeMatches: (route: unknown) => boolean;
  fail: WorkbookFail;
}) {
  if (request.publicSearchQuery && !settings.allowSearch) fail(400, '请在设置中启用公开检索。');
  if (request.providerBaseUrl !== settings.baseUrl || !routeMatches(inputRoute)) fail(409, '模型端点已经变化，请重新确认本次批改。');
}

export const buildWorkbookRubricEffectInput = ({
  attemptId,
  paperId,
  question,
  request,
  baseUrl,
  step,
  generation,
}: {
  attemptId: FactId;
  paperId: FactId;
  question: WorkbookRubricQuestion;
  request: WorkbookAssessmentRequest;
  baseUrl: string;
  step: { readonly index: number; readonly model: string; readonly requestDigest: string };
  generation: string;
}) => ({
  stepKey: `rubric:${question.id}:${generation}:${step.index}`,
  label: 'workbook-rubric',
  input: {
    assessmentVersion: workbookRubricAssessmentVersion,
    attemptId,
    paperId,
    questionId: question.id,
    rubricVersion: question.rubricVersion,
    consent: request.consent,
    provider: baseUrl,
    model: step.model,
    requestDigest: step.requestDigest,
  },
});

export function validateWorkbookRubricPreSend({
  sameProvider,
  sameApiKey,
  isSearchStep,
  allowSearch,
  sameExaKey,
  manifestValid,
  fail,
}: {
  sameProvider: boolean;
  sameApiKey: boolean;
  isSearchStep: boolean;
  allowSearch: boolean;
  sameExaKey: boolean;
  manifestValid: boolean;
  fail: WorkbookFail;
}) {
  if (!sameProvider || !sameApiKey) fail(409, '模型配置已变化，请重新确认批改。');
  if (isSearchStep && (!allowSearch || !sameExaKey)) fail(409, '公开检索授权已撤回。');
  if (!manifestValid) fail(409, '批改依据已经变化。');
}

export function unwrapWorkbookRubricEffect(effect: {
  kind: string;
  providerEffectId?: string | null | undefined;
  result?: unknown;
}): string {
  if (effect.kind === 'unknown') {
    throw new UncertainRubricEffect(
      `提供方的批改结果待核对，本次没有重复发送。${effect.providerEffectId ? `请求标识 ${effect.providerEffectId}` : ''}`,
    );
  }
  if (typeof effect.result !== 'string') throw new Error('提供方返回的批改结果无效。');
  return effect.result;
}

export const resolveWorkbookRubricResult = workbookAssessmentResult;

export function classifyWorkbookRubricError(
  error: unknown,
  checks: InputChecks & { readonly isTeachingError: (error: unknown) => boolean },
) {
  if (checks.isRequestError(error)) throw error;
  if (error instanceof UncertainRubricEffect) checks.fail(409, error.message);
  if (checks.isTeachingError(error)) return { verdict: 'pending' as const, feedback: (error as Error).message, evidence: [], trace: [] };
  checks.fail(502, '批改未完成，原作答已保留。');
}

export const buildWorkbookRubricPublication = (params: {
  attemptId: FactId;
  paperId: FactId;
  assessmentId: FactId;
  generation: string;
  question: WorkbookRubricQuestion;
  request: WorkbookAssessmentRequest;
  result: ReturnType<typeof workbookAssessmentResult>;
  assessedAt: string;
  route: {
    readonly providerBaseUrl: string;
    readonly requestedModel: string;
    readonly providerProtocol: string;
    readonly providerId: string;
  };
  priorId?: string | undefined;
  stableId: StableId;
}) => ({
  kind: 'publish' as const,
  id: derivationId(params.stableId('rubric-result', params.assessmentId, params.generation, params.request.requestId)),
  slotType: workbookRubricAssessmentType,
  key: params.assessmentId,
  deriver: workbookRubricAssessmentVersion,
  scope: { paperId: params.paperId, attemptId: params.attemptId },
  value: completedLegacyRubric(params),
  previous: params.priorId ? derivationId(params.priorId) : null,
});
