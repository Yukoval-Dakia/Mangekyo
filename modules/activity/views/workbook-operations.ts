import { readWorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  commandId, createCommandReadContext, derivationId, factId, FactNotFoundError, isFactReadDenied,
  isFactUnavailable, isJson, LifecycleError, listFactsStatus, listLiveFactRows, listTombstonedIds,
  parseManifest, readAvailable, readLearnerClock, stableId,
  type CommandId, type FactId, type FactSnapshot, type Json, type JsonObject, type ReadContext,
  type ReadTransaction, type Revision,
} from '@mangekyo/kernel';
import { RequestError, submittedWatermark } from '@mangekyo/module-capture/views/request';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { allAssessments } from './learning-attempt-read.ts';
import { materialType, storagePurpose, textMaterial } from './library-values.ts';
import { openSealedPractice, practiceCustodyId, readPracticeCustody } from './sealed-practice.ts';
import { practiceCustodyType } from './practice-custody-values.ts';
import {
  asReadTx, asRecords, catchUnavailable, compareAscii, compareCreatedId, compareTicksDesc, isPositiveRevision,
  openAttachmentReader, openFactOrNull, optionalRecord, recordAt, sameJsonValue, tryFactId,
} from './validation.ts';
import { completedLegacyRubric, legacyRubricInput, rubricAssessmentIdentity, sameWorkbookDraft } from './workbook-assessment-values.ts';
import {
  buildWorkbookAttachmentSourceEnvelope, parseWorkbookAttachmentSource, prepareWorkbookAttachmentUpload,
  projectWorkbookAttemptAttachments, readWorkbookQuestionAttachments, uniqueWorkbookAttachmentIds, workbookAttachmentErrorStatus,
  workbookAttachmentRecordedAt, workbookAttachmentUrl,
  type WorkbookAttachmentUploadInput, type WorkbookAttachmentUploadReceipt, type WorkbookQuestionAttachments,
} from './workbook-attachments.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { historicalWorkbookMount, memoWorkbookFacts, withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import {
  gradeWorkbookCorrectionAnswer, openWorkbookCorrectionSource, openWorkbookCorrectionTarget, readWorkbookCorrections,
  sameWorkbookCorrectionAttempt, workbookCorrectionItems,
} from './workbook-correction.ts';
import { workbookCorrectionTarget, workbookCorrectionType } from './workbook-correction-values.ts';
import { authorizeWorkbookPresentation } from './workbook-presentation.ts';
import { recordWorkbookPresentationCommand, workbookPresentation, WorkbookPresentationError } from './workbook-presentation-values.ts';
import { isWorkbookUnavailable } from './workbook-read-helpers.ts';
import {
  checkWorkbookPacingItems, gradeWorkbook, independentlyAuthoredPaper, saveWorkbookPaperCommand,
  submitWorkbookAttemptCommand, workbookAssessmentRequest, workbookAssessmentResult, workbookAttempt,
  workbookAttemptRequest, workbookAttemptType, workbookBankReference, workbookDraft, workbookPaper,
  workbookPaperType, workbookQuestionsView, workbookRequestId, WorkbookRevisionMismatch,
  workbookRubricAssessmentType, workbookRubricAssessmentVersion, WorkbookSourceMismatch,
  type WorkbookAnswer, type WorkbookAssessmentRequest, type WorkbookAttempt, type WorkbookAttemptRequest,
  type WorkbookDraft, type WorkbookPaper, type WorkbookQuestionView,
  type WorkbookRubricQuestion, type WorkbookSourceView,
} from './workbook-values.ts';
import { currentWorkbookScore, workbookAttemptView } from './workbook.ts';
import { readWorkbookAttempts } from './workbook-views.ts';

export class UncertainRubricEffect extends Error {}
type FactRevisionRef = { id: FactId; rev: Revision };
type PaperMount = { paper: FactRevisionRef; epoch: string };
export type RecordedWorkbookCommand = { type: string; state: string; input: unknown };
export type WorkbookPaperSnapshot =
  | { paper: WorkbookPaper; revision: Revision; pending: true; epoch?: undefined }
  | { paper: WorkbookPaper; revision: Revision; epoch: string; pending?: undefined };
export type PreparedWorkbookSubmit = {
  readonly paperId: FactId; readonly data: WorkbookAttemptRequest; readonly attemptId: FactId;
  readonly attachmentIds: readonly FactId[]; readonly paperRev: Revision | undefined;
  readonly versioned: boolean; readonly legacyCommand: CommandId; readonly versionedCommand: CommandId;
};

function fail(status: number, message: string): never {
  throw new RequestError(status, message);
}
const storageRead = (tx: ReadTransaction) => createCommandReadContext(tx, storagePurpose);
const factTypeOf = async (tx: ReadTransaction, id: FactId): Promise<string | null> => (await listFactsStatus(tx, [id]))[0]?.type ?? null;
export const isPracticeWorkbookTx = async (tx: ReadTransaction, paperId: FactId): Promise<boolean> =>
  (await readPracticeCustody(storageRead(tx), await practiceCustodyId(paperId)))?.value.paper.id === paperId;
const isCommandConflict = (error: unknown) =>
  error instanceof Error && error.message === 'Command ID already used with a different command identity';
const failAttachmentError = (error: unknown): void => {
  const status = workbookAttachmentErrorStatus(error);
  if (status) fail(status, (error as Error).message);
};
function invalidInput(error: unknown, message: string): never {
  if (error instanceof RequestError) throw error;
  fail(400, error instanceof Error ? error.message : message);
}
function parseOrInvalid<T>(run: () => T, message: string): T {
  try { return run(); }
  catch (error) { invalidInput(error, message); }
}

export function workbookFactIdOf(value: unknown, message: string): FactId {
  return tryFactId(value) ?? fail(404, message);
}

export function mapWorkbookReadFailure(error: unknown, missing: string, denied: string): never {
  if (error instanceof FactNotFoundError) fail(404, missing);
  if (isFactReadDenied(error) || error instanceof WorkbookSourceMismatch) fail(403, denied);
  throw error;
}

export async function readWorkbookSourceView(read: ReadContext, id: string): Promise<WorkbookSourceView> {
  const fact = await openFactOrNull(read, factId(id), { mode: 'following' }, isFactUnavailable);
  return fact?.type === materialType
    ? { id, title: textMaterial(fact.value).title, available: true }
    : { id, title: null, available: false };
}

export async function listWorkbookPaperIds(tx: ActivityEvidenceReadScope): Promise<FactId[]> {
  const readTx = asReadTx(tx);
  const rows = await listLiveFactRows(readTx, { types: [workbookPaperType, practiceCustodyType] });
  const papers = rows.filter(r => r.type === workbookPaperType).map(r => ({ id: r.id as string, createdTick: r.createdTick }));
  const sealed = rows.flatMap(r => {
    const data = r.type === practiceCustodyType ? optionalRecord(r.data) : undefined;
    const id = data?.kind === 'sealed' ? recordAt(data, 'paper')?.id : undefined;
    return typeof id === 'string' && id ? [{ id, createdTick: r.createdTick }] : [];
  });
  const burned = await listTombstonedIds(readTx, 'fact', sealed.map(s => s.id));
  return [...papers, ...sealed.filter(s => !burned.has(s.id))]
    .sort((a, b) => compareTicksDesc(a.createdTick, b.createdTick) || compareAscii(a.id, b.id))
    .map(row => factId(row.id));
}

export async function listWorkbookCorrectionIds(tx: ActivityEvidenceReadScope, paperId: FactId, attemptId?: FactId): Promise<FactId[]> {
  const rows = await listLiveFactRows(asReadTx(tx), { types: [workbookCorrectionType], jsonField: ['paperId', paperId] });
  return rows.filter(({ data }) => optionalRecord(data)?.paperId === paperId &&
    (attemptId === undefined || recordAt(data, 'attempt')?.id === attemptId))
    .sort(compareCreatedId)
    .map(row => row.id);
}

export async function hasWorkbookOnceAttachmentReuse(
  tx: ActivityEvidenceReadScope, attemptId: FactId, onceIds: readonly FactId[],
): Promise<boolean> {
  if (!onceIds.length) return false;
  const onceSet = new Set<string>(onceIds);
  return (await listLiveFactRows(asReadTx(tx), { types: [workbookAttemptType] })).some(
    row => row.id !== attemptId && asRecords(optionalRecord(row.data)?.basis).some(b => typeof b.id === 'string' && onceSet.has(b.id)),
  );
}

export async function readWorkbookPaperSnapshot(
  tx: ReadTransaction, id: FactId, assertUnburnedFact: (ids: readonly string[]) => Promise<void>,
): Promise<WorkbookPaperSnapshot> {
  const type = await factTypeOf(tx, id);
  if (type === null) {
    await assertUnburnedFact([id]);
    const opened = await readAvailable(() => openSealedPractice(storageRead(tx), id));
    if (opened) return { paper: opened.paper, revision: opened.custody.value.paper.rev, pending: true };
  }
  if (type !== workbookPaperType) fail(404, '找不到这份试卷。');
  try {
    const read = storageRead(tx);
    const fact = await read.fact(id, { mode: 'following' });
    const paper = workbookPaper(fact.value);
    await readFrozenWorkbookBank(read, paper);
    return { paper, revision: fact.ref.rev, epoch: fact.accessEpoch };
  } catch (error) {
    mapWorkbookReadFailure(error, '找不到这份试卷。', '这份试卷当前不可读取。');
  }
}

export async function readWorkbookAttemptOrNull(tx: ReadTransaction, id: FactId): Promise<WorkbookAttempt | null> {
  if ((await factTypeOf(tx, id)) !== workbookAttemptType) return null;
  try {
    return workbookAttempt((await storageRead(tx).fact(factId(id), { mode: 'following' })).value);
  } catch (error) {
    mapWorkbookReadFailure(error, '找不到这次作答。', '这次作答当前不可读取。');
  }
}

export const workbookBankPaperId = (requestId: unknown) =>
  factId(stableId('workbook-paper', parseOrInvalid(() => workbookRequestId(requestId), '题库请求标识无效。')));

export function prepareWorkbookBankSave(input: unknown) {
  if (!isJson(input) || !optionalRecord(input)) fail(400, '题库组卷格式无效。');
  const { requestId, title, questions, materialId, assessmentRelease } = input as JsonObject;
  if (assessmentRelease !== undefined) fail(400, '题库题项的评估契约由服务器冻结。');
  const paperId = workbookBankPaperId(requestId);
  const bankDraft = { title, questions, materialId: materialId ?? null };
  if (!isJson(bankDraft)) fail(400, '题库组卷格式无效。');
  const refIds = Array.isArray(questions) ? questions.map(workbookBankReference).flatMap(r => (r ? [r.id] : [])) : [];
  return {
    paperId, commandKey: commandId(stableId('save-workbook-paper', paperId)), bankDraft: bankDraft as JsonObject, refIds,
    unburnedIds: [paperId, ...(typeof materialId === 'string' ? [materialId] : [])], deletionWatermark: submittedWatermark(input),
  };
}

export function mapWorkbookBankSaveError(error: unknown): never {
  if (error instanceof LifecycleError) throw error;
  if (error instanceof WorkbookSourceMismatch || isCommandConflict(error)) fail(409, '题版、来源、独立核验或请求标识已变化。');
  invalidInput(error, '试卷格式无效。');
}

export function prepareWorkbookSavePaper<TRelease extends NonNullable<WorkbookPaper['assessmentRelease']>>(
  input: unknown, prepareRelease?: (release: unknown, paperId: FactId, draft: WorkbookDraft) => TRelease,
) {
  return parseOrInvalid(() => {
    const row = input as { requestId?: unknown; assessmentRelease?: unknown; expectedIntakeRev?: unknown } | null;
    const paperId = factId(stableId('workbook-paper', workbookRequestId(row?.requestId)));
    const draft: WorkbookDraft & Pick<WorkbookPaper, 'assessmentRelease'> = workbookDraft(input);
    const expectedIntakeRev = row?.expectedIntakeRev;
    if (expectedIntakeRev !== undefined && !isPositiveRevision(expectedIntakeRev)) throw new Error('题卡版本无效。');
    if (row?.assessmentRelease !== undefined && prepareRelease) draft.assessmentRelease = prepareRelease(row.assessmentRelease, paperId, draft);
    return { paperId, commandKey: commandId(stableId('save-workbook-paper', paperId)), draft, expectedIntakeRev };
  }, '试卷格式无效。');
}

export async function handleWorkbookSavePaperError(
  error: unknown, draft: WorkbookDraft, readExisting: () => Promise<WorkbookPaper | null>,
): Promise<boolean> {
  if (error instanceof WorkbookSourceMismatch) fail(409, error.message);
  if (error instanceof FactNotFoundError) fail(409, '找不到引用的来源版本。');
  if (isFactReadDenied(error)) fail(409, '来源材料已撤回，不能保存这份试卷。');
  if (isCommandConflict(error)) {
    const saved = await readExisting();
    if (saved && sameWorkbookDraft(saved, draft)) return true;
    fail(409, '同一个请求标识已经用于不同的试卷。');
  }
  throw error;
}

export function assertSameWorkbookDraft(existing: WorkbookPaper, draft: WorkbookDraft): void {
  if (!sameWorkbookDraft(existing, draft)) fail(409, '同一个请求标识已经用于不同的试卷。');
}

export async function loadWorkbookDetail<
  TQuestion extends WorkbookQuestionView,
  TFormal extends { releaseRef?: unknown; score?: { earned: number; maximum: number } | null },
>(
  tx: ReadTransaction, paperId: FactId, snapshot: WorkbookPaperSnapshot,
  projectQuestions: (paper: WorkbookPaper, mount: PaperMount) => Promise<TQuestion[]>,
  formalAssessment: (paper: WorkbookPaper, ref: FactRevisionRef) => Promise<{
    view: TFormal; result: Parameters<typeof workbookCorrectionItems>[2];
  } | undefined>,
) {
  const storage = storageRead(tx);
  const read = { ...storage, ...memoWorkbookFacts(storage.fact) };
  const { paper, revision, epoch, pending } = snapshot;
  const [sealedPractice, assessments, submissions] = await Promise.all([
    pending || isPracticeWorkbookTx(tx, paperId), allAssessments(tx, paperId), readWorkbookAttempts(tx, read, isFactUnavailable, paperId),
  ]);
  const source = paper.materialId === null ? null : await readWorkbookSourceView(read, paper.materialId);
  const corrections = submissions.length
    ? await readWorkbookCorrections(await listWorkbookCorrectionIds(tx, paperId), read, isFactUnavailable)
    : undefined;
  const questions = pending
    ? workbookQuestionsView(paper)
    : await projectQuestions(paper, { paper: { id: paperId, rev: revision }, epoch });
  const sources = withWorkbookWorkspaceBasis(read);
  const attempts = [];
  for (const { id, rev, attempt, fact, appeals } of submissions) {
    const bank = await catchUnavailable(() => readFrozenWorkbookBank(read, attempt.paper).then(() => true), isWorkbookUnavailable);
    if (!bank) continue;
    const mount = await historicalWorkbookMount(tx, paperId, fact, read, isWorkbookUnavailable);
    if (!mount && attempt.paperRev !== undefined) continue;
    const frozen = mount ? { questions: await projectQuestions(attempt.paper, mount), paperRev: mount.paper.rev } : { questions: [] };
    const formal = await formalAssessment(attempt.paper, { id, rev });
    const view = workbookAttemptView(id, attempt, assessments.get(id) ?? [], formal?.result, appeals);
    const questionAttachments = await projectWorkbookAttemptAttachments(read, attempt, isFactUnavailable);
    const eligible = new Set(mount ? workbookCorrectionItems(attempt, view.assessments, formal?.result, appeals) : []);
    const correctionItemIds: string[] = [];
    for (const question of attempt.paper.questions) {
      if (!eligible.has(question.id)) continue;
      const open = () => openWorkbookCorrectionSource(sources, attempt.paper.materialId, question);
      if (await catchUnavailable(() => open().then(() => true), isWorkbookUnavailable)) correctionItemIds.push(question.id);
    }
    const latest = new Map((corrections?.get(id) ?? [])
      .filter(saved => sameWorkbookCorrectionAttempt(saved, fact) && correctionItemIds.includes(saved.itemId))
      .map(saved => [saved.itemId, saved]));
    const correctedItemIds = correctionItemIds.filter(item => latest.has(item) && latest.get(item)?.verdict !== 'incorrect');
    const summary = Object.fromEntries([...latest].map(([item, saved]) => [item, {
      id: saved.id, correctedAt: saved.correctedAt,
      ...(saved.correctedAnswer !== undefined ? { correctedAnswer: saved.correctedAnswer } : {}),
      ...(saved.verdict !== undefined ? { verdict: saved.verdict } : {}),
      ...(saved.note !== undefined ? { note: saved.note } : {}),
    }]));
    const formalAssessmentView = formal && appeals?.size
      ? { ...formal.view, score: currentWorkbookScore(attempt.paper, formal.result, formal.view.score, appeals) ?? null }
      : formal?.view;
    attempts.push({
      ...view, ...(questionAttachments ? { questionAttachments } : {}), rev, ...frozen,
      ...(correctionItemIds.length ? { correctionItemIds } : {}), ...(correctedItemIds.length ? { correctedItemIds } : {}),
      ...(latest.size ? { corrections: summary } : {}), ...(formal ? { formalAssessment: formalAssessmentView } : {}),
    });
  }
  return {
    id: paperId, revision, title: paper.title, savedAt: paper.savedAt, source, questions, attempts,
    ...(sealedPractice ? { sealedPractice: true as const } : { pacingVersion: 1 as const }),
    ...(paper.assessmentRelease ? { assessmentReleaseRef: paper.assessmentRelease.releaseRef } : {}),
  };
}

export const parseWorkbookCorrectionInput = (paperId: string, attemptId: string, input: Record<string, unknown>) =>
  parseOrInvalid(
    () => workbookCorrectionTarget({
      paperId, attempt: { id: attemptId, rev: input.attemptRev }, itemId: input.itemId,
      correctedAnswer: input.correctedAnswer === undefined ? input.answer : input.correctedAnswer, note: input.note,
    }),
    '订正请求无效。',
  );

export async function runWorkbookCorrection(
  tx: ReadTransaction, data: ReturnType<typeof workbookCorrectionTarget>,
  formalResult: (paper: WorkbookPaper, ref: FactRevisionRef) => Promise<Parameters<typeof workbookCorrectionItems>[2]>,
  recordCorrection: (id: FactId, data: ReturnType<typeof workbookCorrectionTarget>) => Promise<{ state: string }>,
): Promise<{ id: FactId; verdict?: string; correctedAnswer?: WorkbookAnswer; note?: string }> {
  try {
    const read = storageRead(tx);
    const { fact: original, attempt, question, index } = await openWorkbookCorrectionTarget(read, data);
    if (!(await historicalWorkbookMount(tx, data.paperId, original, read, isWorkbookUnavailable))) {
      fail(409, '无法确认这次作答的原卷版本。');
    }
    const [formal, grades, appeals] = await Promise.all([
      formalResult(attempt.paper, original.ref),
      allAssessments(tx, data.paperId).then(map => map.get(original.ref.id) ?? []),
      readWorkbookAppealGrades(read, attempt.paperId, original.ref, [{ id: data.itemId }]),
    ]);
    if (!workbookCorrectionItems(attempt, grades, formal, appeals).includes(data.itemId)) {
      throw new WorkbookSourceMismatch('这道题没有可订正的错题或部分得分结果。');
    }
    const graded = data.correctedAnswer !== undefined ? gradeWorkbookCorrectionAnswer(attempt, question, index, data.correctedAnswer) : undefined;
    const priorList = (await readWorkbookCorrections(await listWorkbookCorrectionIds(tx, data.paperId, original.ref.id), read, isFactUnavailable))
      .get(original.ref.id)
      ?.filter(r => r.itemId === data.itemId && sameWorkbookCorrectionAttempt(r, original)) ?? [];
    const matched = priorList.find(r =>
      (data.correctedAnswer === undefined && data.note === undefined)
        ? true
        : sameJsonValue(r.correctedAnswer ?? null, graded?.correctedAnswer ?? null) && (r.note ?? null) === (data.note ?? null),
    );
    if (matched) {
      return {
        id: matched.id, ...(matched.verdict !== undefined ? { verdict: matched.verdict } : {}),
        ...(matched.correctedAnswer !== undefined ? { correctedAnswer: matched.correctedAnswer } : {}),
        ...(matched.note !== undefined ? { note: matched.note } : {}),
      };
    }
    const keyParts = [original.ref.id, String(original.ref.rev), String(original.accessEpoch), data.itemId];
    if (priorList.length) keyParts.push(JSON.stringify([graded?.correctedAnswer ?? null, data.note ?? null]));
    const id = factId(stableId('workbook-correction', ...keyParts));
    if ((await recordCorrection(id, data)).state !== 'done') fail(409, '原订正记录当前不可使用。');
    return {
      id, ...(graded ? { verdict: graded.verdict, correctedAnswer: graded.correctedAnswer } : {}),
      ...(data.note !== undefined ? { note: data.note } : {}),
    };
  } catch (error) {
    mapWorkbookReadFailure(error, '找不到订正对应的作答。', '订正对应的卷面或作答已不可用。');
  }
}

export async function runWorkbookPresentation(
  tx: ReadTransaction, id: string, input: unknown,
  record: (key: CommandId, data: ReturnType<typeof workbookPresentation>) => Promise<void>,
) {
  try {
    const data = workbookPresentation(input);
    if (data.paper.id !== id || 'issuanceId' in data) throw new WorkbookPresentationError('呈现卷面不匹配。');
    const key = commandId(stableId(recordWorkbookPresentationCommand, JSON.stringify(data)));
    await authorizeWorkbookPresentation(storageRead(tx), data);
    await record(key, data);
    if (data.phase === 'permit') return { permit: key };
    if (data.kind === 'solution' && data.phase === 'displayed') return { recorded: true, displayId: key };
  } catch (error) {
    if (error instanceof WorkbookPresentationError) fail(400, error.message);
    mapWorkbookReadFailure(error, '找不到呈现的试卷。', '这份试卷当前不可读取。');
  }
  return { recorded: true };
}

export function prepareWorkbookSubmit(id: string, input: unknown, now: string): PreparedWorkbookSubmit {
  const paperId = workbookFactIdOf(id, '找不到这份试卷。');
  const data = parseOrInvalid(() => workbookAttemptRequest(input, { paperId, submittedAt: now }), '作答格式无效。');
  const attemptId = factId(stableId('workbook-attempt', paperId, data.requestId));
  return {
    paperId, data, attemptId, attachmentIds: uniqueWorkbookAttachmentIds(data.questionAttachments),
    paperRev: data.paperRev, versioned: data.paperRev !== undefined,
    legacyCommand: commandId(stableId('submit-workbook-attempt', attemptId)),
    versionedCommand: commandId(stableId('submit-versioned-workbook-attempt', data.requestId)),
  };
}

export function prepareWorkbookAttachmentRequest<TBytes extends Uint8Array>(
  paperValue: string, input: WorkbookAttachmentUploadInput<TBytes> & { readonly deletionWatermark?: unknown }, generatedRequestId: string,
) {
  const paperId = workbookFactIdOf(paperValue, '找不到这份试卷。');
  const explicitWatermark = input.deletionWatermark === undefined ? undefined : submittedWatermark({ deletionWatermark: input.deletionWatermark });
  let prepared;
  try { prepared = prepareWorkbookAttachmentUpload({ ...input, generatedRequestId }); }
  catch (error) {
    failAttachmentError(error);
    invalidInput(error, '单题图片上传请求无效。');
  }
  const originalId = factId(stableId('workbook-attachment', paperId, prepared.requestId));
  const cmdId = commandId(stableId('capture-workbook-attachment', paperId, prepared.requestId));
  return { paperId, explicitWatermark, prepared, originalId, cmdId };
}

export function buildWorkbookAttachmentCapture(params: {
  readonly paper: WorkbookPaper; readonly paperId: FactId; readonly originalId: FactId;
  readonly prepared: ReturnType<typeof prepareWorkbookAttachmentUpload>; readonly sha256: string;
  readonly prior: RecordedWorkbookCommand | null | undefined; readonly captureCommandType: string; readonly existing: FactSnapshot | null;
}): { readonly envelope: JsonObject; readonly receipt: WorkbookAttachmentUploadReceipt } {
  const { paper, paperId, originalId, prepared, sha256, prior, captureCommandType, existing } = params;
  if (prepared.itemId !== undefined && !paper.questions.some(q => q.id === prepared.itemId)) fail(400, '所选题号不在目标试卷中。');
  if (prior && prior.type !== captureCommandType) fail(409, '同一个请求标识已用于其他操作。');
  const envelope = buildWorkbookAttachmentSourceEnvelope({
    originalId, paperId, ...(prepared.itemId === undefined ? {} : { itemId: prepared.itemId }),
    scope: prepared.scope, name: prepared.name, title: prepared.title, mimeType: prepared.mimeType, size: prepared.size, sha256,
    recordedAt: (existing && workbookAttachmentRecordedAt(existing)) ?? new Date().toISOString(),
  });
  return {
    envelope,
    receipt: { originalId, rev: (existing?.ref.rev ?? 1) as Revision, url: workbookAttachmentUrl(originalId), mimeType: prepared.mimeType, scope: prepared.scope },
  };
}

export function mapWorkbookAttachmentUploadError(error: unknown): never {
  if (isFactReadDenied(error) || error instanceof FactNotFoundError) fail(409, '附件原件状态已变更。');
  if (isCommandConflict(error)) fail(409, '同一个请求标识已经用于不同的附件。');
  throw error;
}

export async function verifyWorkbookSubmit(
  tx: ReadTransaction,
  state: {
    readonly prepared: PreparedWorkbookSubmit; readonly deletionWatermark: string; readonly snapshot: WorkbookPaperSnapshot;
    readonly sealed: boolean; readonly existing: WorkbookAttempt | null; readonly legacyReplay: boolean;
    readonly recorded: RecordedWorkbookCommand | null | undefined;
  },
  checkFrozenSubmission: (
    release: NonNullable<WorkbookPaper['assessmentRelease']>, ref: FactRevisionRef,
    answers: Record<string, WorkbookAnswer>, questionAttachments?: WorkbookQuestionAttachments,
  ) => void,
) {
  const { prepared, deletionWatermark, snapshot, sealed, existing, legacyReplay, recorded } = state;
  const { paperId, data, attemptId, attachmentIds, paperRev, versioned, legacyCommand, versionedCommand } = prepared;
  const conflict = (): never => fail(409, '同一个提交标识已经用于不同的作答。');
  if (sealed && versioned) fail(400, '只有普通试卷接受逐题过程。');
  if (existing && (existing.paperId !== paperId || existing.requestId !== data.requestId)) conflict();
  const envelope = { actor: 'learner' as const, purpose: storagePurpose, input: { id: attemptId, data } };
  const sameRecordedSubmit = (saved: WorkbookAttempt, rec?: RecordedWorkbookCommand | null) =>
    rec?.type === submitWorkbookAttemptCommand &&
    rec.state === 'done' &&
    sameJsonValue(rec.input, { ...envelope, input: { id: attemptId, data: { ...data, submittedAt: saved.submittedAt } } });
  const read = storageRead(tx);
  if (!sealed && !legacyReplay && (recorded || existing)) {
    if (paperRev === undefined || !existing || !sameRecordedSubmit(existing, recorded)) return conflict();
    await read.fact(paperId, { mode: 'pinned', rev: paperRev });
    await readFrozenWorkbookBank(read, existing.paper);
    return { kind: 'replay' as const };
  }
  if (versioned && paperRev !== snapshot.revision) throw new WorkbookRevisionMismatch('卷版已变化，请刷新后交卷。');
  const paper = existing?.paper ?? snapshot.paper;
  const graded = parseOrInvalid(() => {
    checkWorkbookPacingItems(paper, data.pacing);
    const out = gradeWorkbook(paper, data.answers, data.questionAttachments);
    if (paper.assessmentRelease) checkFrozenSubmission(paper.assessmentRelease, { id: attemptId, rev: 1 as Revision }, out.answers, data.questionAttachments);
    return out;
  }, '作答格式无效。');
  if (existing) {
    if (
      !sameJsonValue(existing.answers, graded.answers) ||
      !sameJsonValue(existing.assessmentConsent ?? null, data.assessmentConsent ?? null) ||
      !sameJsonValue(existing.questionAttachments ?? null, data.questionAttachments ?? null) ||
      (data.preSubmitRevisions !== undefined && !sameRecordedSubmit(existing, recorded))
    ) conflict();
    return { kind: 'replay' as const };
  }
  if (attachmentIds.length) {
    const onceIds: FactId[] = [];
    for (const attachmentId of attachmentIds) {
      if (parseWorkbookAttachmentSource(await read.fact(attachmentId, { mode: 'following' }), paperId)?.scope === 'once') onceIds.push(attachmentId);
    }
    if (onceIds.length && (await hasWorkbookOnceAttachmentReuse(tx, attemptId, onceIds))) {
      fail(409, '仅本次使用的图片附件已绑定到其他作答，请重新上传。');
    }
  }
  return {
    kind: 'submit' as const, pending: Boolean(snapshot.pending),
    request: { ...envelope, type: submitWorkbookAttemptCommand, deletionWatermark, id: versioned ? versionedCommand : legacyCommand },
  };
}

export function mapWorkbookSubmitError(error: unknown): never {
  failAttachmentError(error);
  if (isFactReadDenied(error) || error instanceof FactNotFoundError || error instanceof WorkbookSourceMismatch) {
    fail(403, '这份试卷或所选附件当前不可读取。');
  }
  if (error instanceof WorkbookRevisionMismatch) fail(409, error.message);
  if (isCommandConflict(error)) fail(409, '同一个提交标识已经用于不同的作答。');
  throw error;
}

export const parseWorkbookAssessmentParams = (paperValue: string, attemptValue: string, input: unknown) => ({
  paperId: workbookFactIdOf(paperValue, '找不到这份试卷。'),
  attemptId: workbookFactIdOf(attemptValue, '找不到这次作答。'),
  request: parseOrInvalid(() => workbookAssessmentRequest(input), '评分标准批改请求无效。'),
});

export async function selectWorkbookRubricAssessment(
  tx: ReadTransaction, paperId: FactId, paper: WorkbookPaper, attemptId: FactId, questionId: string,
) {
  const attempt = await readWorkbookAttemptOrNull(tx, attemptId);
  if (!attempt || attempt.paperId !== paperId) fail(404, '找不到这次作答。');
  const input = legacyRubricInput(attempt, questionId);
  if (input.state !== 'ready') fail(input.status, input.reason);
  const { question, answer } = input;
  const assessmentId = factId(stableId(...rubricAssessmentIdentity(attemptId, question)));
  const reads = storageRead(tx);
  const inputFor = (id: FactId, rev: Revision, accessEpoch: string) => ({ kind: 'fact' as const, id, rev, accessEpoch, mode: 'following' as const });
  const manifestInputs = [];
  for (const source of [paperId, attemptId]) {
    const rec = await reads.fact(source, { mode: 'following' });
    manifestInputs.push(inputFor(source, rec.ref.rev, rec.accessEpoch));
  }
  if (question.sharedMaterials?.length) {
    const tracked = new Map<FactId, FactSnapshot>();
    const ok = await catchUnavailable(
      () => readFrozenWorkbookBank(reads, attempt.paper, (fact, mode) => { if (mode === 'following') tracked.set(fact.ref.id, fact); }).then(() => true),
      isWorkbookUnavailable,
    );
    if (!ok) fail(409, '共享材料来源当前不可读取。');
    for (const fact of tracked.values()) manifestInputs.push(inputFor(fact.ref.id, fact.ref.rev, fact.accessEpoch));
  }
  const attached = await readWorkbookQuestionAttachments(openAttachmentReader(reads, isFactUnavailable), attempt, question.id);
  for (const { basis } of attached) manifestInputs.push(inputFor(basis.id, basis.rev, basis.epoch));
  const manifest = parseManifest({ version: 1, learner: tx.learner, purpose: storagePurpose, gatherTick: await readLearnerClock(tx), inputs: manifestInputs });
  return {
    question, answer, assessmentId, manifest,
    independent: independentlyAuthoredPaper(paper) && independentlyAuthoredPaper(attempt.paper),
    existing: (await allAssessments(tx, paperId, assessmentId)).get(attemptId)?.[0],
  };
}

export function validateWorkbookRubricRoute(params: {
  request: WorkbookAssessmentRequest; inputRoute: unknown;
  settings: { readonly allowSearch: boolean; readonly baseUrl: string }; routeMatches: (route: unknown) => boolean;
}) {
  if (params.request.publicSearchQuery && !params.settings.allowSearch) fail(400, '请在设置中启用公开检索。');
  if (params.request.providerBaseUrl !== params.settings.baseUrl || !params.routeMatches(params.inputRoute)) {
    fail(409, '模型端点已经变化，请重新确认本次批改。');
  }
}

export const buildWorkbookRubricEffectInput = (params: {
  attemptId: FactId; paperId: FactId; question: WorkbookRubricQuestion; request: WorkbookAssessmentRequest;
  baseUrl: string; step: { readonly index: number; readonly model: string; readonly requestDigest: string }; generation: string;
}) => ({
  stepKey: `rubric:${params.question.id}:${params.generation}:${params.step.index}`,
  label: 'workbook-rubric',
  input: {
    assessmentVersion: workbookRubricAssessmentVersion, attemptId: params.attemptId, paperId: params.paperId,
    questionId: params.question.id, rubricVersion: params.question.rubricVersion, consent: params.request.consent,
    provider: params.baseUrl, model: params.step.model, requestDigest: params.step.requestDigest,
  },
});

export function validateWorkbookRubricPreSend(params: {
  sameProvider: boolean; sameApiKey: boolean; isSearchStep: boolean;
  allowSearch: boolean; sameExaKey: boolean; manifestValid: boolean;
}) {
  if (!params.sameProvider || !params.sameApiKey) fail(409, '模型配置已变化，请重新确认批改。');
  if (params.isSearchStep && (!params.allowSearch || !params.sameExaKey)) fail(409, '公开检索授权已撤回。');
  if (!params.manifestValid) fail(409, '批改依据已经变化。');
}

export function unwrapWorkbookRubricEffect(effect: {
  kind: string; providerEffectId?: string | null | undefined; result?: unknown;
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

export function classifyWorkbookRubricError(error: unknown, isTeachingError: (error: unknown) => boolean) {
  if (error instanceof RequestError) throw error;
  if (error instanceof UncertainRubricEffect) fail(409, error.message);
  if (isTeachingError(error)) return { verdict: 'pending' as const, feedback: (error as Error).message, evidence: [], trace: [] };
  fail(502, '批改未完成，原作答已保留。');
}

export const buildWorkbookRubricPublication = (params: {
  attemptId: FactId; paperId: FactId; assessmentId: FactId; generation: string;
  question: WorkbookRubricQuestion; request: WorkbookAssessmentRequest;
  result: ReturnType<typeof workbookAssessmentResult>; assessedAt: string;
  route: { readonly providerBaseUrl: string; readonly requestedModel: string; readonly providerProtocol: string; readonly providerId: string };
  priorId?: string | undefined;
}) => ({
  kind: 'publish' as const,
  id: derivationId(stableId('rubric-result', params.assessmentId, params.generation, params.request.requestId)),
  slotType: workbookRubricAssessmentType, key: params.assessmentId, deriver: workbookRubricAssessmentVersion,
  scope: { paperId: params.paperId, attemptId: params.attemptId },
  value: completedLegacyRubric(params), previous: params.priorId ? derivationId(params.priorId) : null,
});
