import { readWorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  createCommandReadContext, factId, isFactMemoryHeld, isFactUnavailable, listFactsStatus, listLiveFactRows,
  listTombstonedIds, parseManifest, readAvailable, readLearnerClock, stableId,
  type FactId, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel';
import { applyOpenCritiqueRecheck, openCritiqueValue, type OpenCritique } from './assessment-values.ts';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { allAssessments } from './learning-attempt-read.ts';
import { materialType, storagePurpose, textMaterial } from './library-values.ts';
import { openSealedPractice, practiceCustodyId, readPracticeCustody } from './sealed-practice.ts';
import { practiceCustodyType } from './practice-custody-values.ts';
import {
  allowsPurpose, asReadTx, asRecords, catchUnavailable, compareAscii, compareCreatedId, compareTicksDesc,
  openFactOrNull, optionalRecord, recordAt, sameJsonValue,
} from './validation.ts';
import { legacyRubricInput, rubricAssessmentIdentity } from './workbook-assessment-values.ts';
import {
  parseWorkbookAttachmentSource, projectWorkbookAttemptAttachments,
} from './workbook-attachments.ts';
import { readableWorkbookHistory, readFrozenWorkbookBank } from './workbook-bank.ts';
import { historicalWorkbookMount, memoWorkbookFacts, withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import {
  correctionCompleted, gradeWorkbookCorrectionAnswer, openWorkbookCorrectionTarget, personalWorkbookCorrections,
  readableCorrectionItems, readWorkbookCorrections, workbookCorrectionItems,
} from './workbook-correction.ts';
import { workbookCorrectionTarget, workbookCorrectionType, type SavedCorrection } from './workbook-correction-values.ts';
import { workbookStepVerdicts } from './workbook-derivation.ts';
import type { StepAssessment } from './workbook-step-checks.ts';
import { isWorkbookUnavailable } from './workbook-read-helpers.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
  workbookAssessmentResult, workbookQuestionsView, workbookRequestId, WorkbookSourceMismatch,
  type workbookCritiqueDefinition,
  type WorkbookAttempt, type WorkbookPaper, type WorkbookQuestionView, type WorkbookSourceView,
} from './workbook-values.ts';
import { workbookRubricBasis } from './workbook-rubric-basis.ts';
import { currentWorkbookScore, workbookAttemptView } from './workbook.ts';
import { readWorkbookAttempts } from './workbook-views.ts';

type FactRevisionRef = { id: FactId; rev: Revision };
type PaperMount = { paper: FactRevisionRef; epoch: string };
export type WorkbookPaperSnapshot =
  | { paper: WorkbookPaper; revision: Revision; pending: true; epoch?: undefined }
  | { paper: WorkbookPaper; revision: Revision; epoch: string; pending?: undefined; teaching?: boolean };

const storageRead = (tx: ReadTransaction) => createCommandReadContext(tx, storagePurpose);
const factTypeOf = async (tx: ReadTransaction, id: FactId): Promise<string | null> => (await listFactsStatus(tx, [id]))[0]?.type ?? null;
export const isPracticeWorkbookTx = async (tx: ReadTransaction, paperId: FactId): Promise<boolean> =>
  (await readPracticeCustody(storageRead(tx), await practiceCustodyId(paperId)))?.value.paper.id === paperId;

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
  tx: ReadTransaction, paperId: FactId, attemptId: FactId, attachmentIds: readonly FactId[],
): Promise<boolean> {
  const read = storageRead(tx);
  const onceSet = new Set<string>();
  for (const id of attachmentIds) {
    const attachment = await read.fact(id, { mode: 'following' });
    if (parseWorkbookAttachmentSource(attachment, paperId)?.scope === 'once') onceSet.add(id);
  }
  if (!onceSet.size) return false;
  return (await listLiveFactRows(tx, { types: [workbookAttemptType] })).some(
    row => row.id !== attemptId && asRecords(optionalRecord(row.data)?.basis).some(b => typeof b.id === 'string' && onceSet.has(b.id)),
  );
}

export async function readWorkbookPaperSnapshot(
  tx: ReadTransaction, id: FactId, assertUnburnedFact: (ids: readonly string[]) => Promise<void>,
  mode?: 'history',
): Promise<WorkbookPaperSnapshot | null> {
  const type = await factTypeOf(tx, id);
  if (type === null) {
    await assertUnburnedFact([id]);
    const opened = await readAvailable(() => openSealedPractice(storageRead(tx), id));
    if (opened) return { paper: opened.paper, revision: opened.custody.value.paper.rev, pending: true };
  }
  if (type !== workbookPaperType) return null;
  const read = storageRead(tx);
  const fact = await read.fact(id, { mode: 'following' });
  const original = workbookPaper(fact.value);
  const paper = mode === 'history' ? await readableWorkbookHistory(read, original, tx) : original;
  if (mode !== 'history') await readFrozenWorkbookBank(read, paper);
  return { paper, revision: fact.ref.rev, epoch: fact.accessEpoch, teaching: allowsPurpose(fact.purpose, 'teaching') };
}

export async function readWorkbookAttemptOrNull(tx: ReadTransaction, id: FactId): Promise<WorkbookAttempt | null> {
  if ((await factTypeOf(tx, id)) !== workbookAttemptType) return null;
  return workbookAttempt((await storageRead(tx).fact(id, { mode: 'following' })).value);
}

export const workbookBankPaperId = (requestId: unknown) =>
  factId(stableId('workbook-paper', workbookRequestId(requestId)));

function correctionReceipt(
  { id, correctedAnswer, verdict, note }: Pick<SavedCorrection, 'id' | 'correctedAnswer' | 'verdict' | 'note'>,
) {
  return {
    id, ...(correctedAnswer !== undefined ? { correctedAnswer } : {}),
    ...(verdict !== undefined ? { verdict } : {}), ...(note !== undefined ? { note } : {}),
  };
}

type MemoryHoldCheck = (id: FactId) => Promise<boolean>;

function memoMemoryHold(read: ReadContext): MemoryHoldCheck {
  const cache = new Map<FactId, Promise<boolean>>();
  return (id: FactId) => {
    let hit = cache.get(id);
    if (!hit) {
      hit = isFactMemoryHeld(read, id);
      cache.set(id, hit);
    }
    return hit;
  };
}

async function unheldFactIds(isHeld: MemoryHoldCheck, ids: readonly FactId[]): Promise<FactId[]> {
  const visible: FactId[] = [];
  for (const id of ids) {
    if (!await isHeld(id)) visible.push(id);
  }
  return visible;
}

async function unheldCorrectionItems(
  isHeld: MemoryHoldCheck, attempt: WorkbookAttempt, itemIds: readonly string[],
): Promise<string[]> {
  if (!itemIds.length) return [];
  if (attempt.paper.materialId !== null && await isHeld(factId(attempt.paper.materialId))) {
    return [];
  }
  const byId = new Map(attempt.paper.questions.map(q => [q.id, q] as const));
  const visible: string[] = [];
  for (const itemId of itemIds) {
    const q = byId.get(itemId);
    if (!q) continue;
    if (q.sourceQuestionRef && await isHeld(factId(q.sourceQuestionRef.id))) {
      continue;
    }
    const attachments = attempt.questionAttachments?.[itemId] ?? [];
    let heldAttachment = false;
    for (const att of attachments) {
      if (await isHeld(factId(att.originalId))) { heldAttachment = true; break; }
    }
    if (!heldAttachment) visible.push(itemId);
  }
  return visible;
}

export async function loadWorkbookDetail<
  TQuestion extends WorkbookQuestionView,
  TFormal extends { releaseRef?: unknown; score?: { earned: number; maximum: number } | null },
>(
  tx: ReadTransaction, paperId: FactId, snapshot: WorkbookPaperSnapshot,
  projectQuestions: (paper: WorkbookPaper, mount: PaperMount) => Promise<TQuestion[]>,
  formalAssessment: (paper: WorkbookPaper, ref: FactRevisionRef) => Promise<{
    view: TFormal; result: StepAssessment | undefined;
  } | undefined>,
  attemptLimit?: number,
) {
  const storage = storageRead(tx);
  const read = { ...storage, ...memoWorkbookFacts(storage.fact) };
  const { paper, revision, epoch, pending } = snapshot;
  const [sealedPractice, assessments, submissions] = await Promise.all([
    pending || isPracticeWorkbookTx(tx, paperId), allAssessments(tx, paperId),
    readWorkbookAttempts(tx, read, isFactUnavailable, paperId, attemptLimit),
  ]);
  const isHeld = memoMemoryHold(storage);
  const source = paper.materialId === null ? null : await readWorkbookSourceView(read, paper.materialId);
  const correctionIds = submissions.length
    ? await unheldFactIds(isHeld, await listWorkbookCorrectionIds(tx, paperId))
    : [];
  const corrections = correctionIds.length
    ? await readWorkbookCorrections(correctionIds, read, isFactUnavailable)
    : undefined;
  const paperHeld = await isHeld(paperId);
  const questions = pending
    ? workbookQuestionsView(paper)
    : await projectQuestions(paper, { paper: { id: paperId, rev: revision }, epoch });
  const sources = withWorkbookWorkspaceBasis(read);
  const attempts = [];
  for (const { id, rev, attempt: original, fact, appeals } of submissions) {
    const visible = await catchUnavailable(
      () => readableWorkbookHistory(read, original.paper, tx), isWorkbookUnavailable,
    );
    if (!visible) continue;
    const attempt = visible === original.paper ? original : visibleAttempt(original, visible);
    if (attempt.focusIds && !attempt.focusIds.length) continue;
    const mount = await historicalWorkbookMount(tx, paperId, fact, read, isWorkbookUnavailable);
    if (!mount && attempt.paperRev !== undefined) continue;
    const frozen = mount ? { questions: await projectQuestions(attempt.paper, mount), paperRev: mount.paper.rev } : { questions: [] };
    const formal = await formalAssessment(attempt.paper, { id, rev });
    const view = workbookAttemptView(id, attempt, assessments.get(id) ?? [], formal?.result, appeals);
    const questionAttachments = await projectWorkbookAttemptAttachments(read, attempt, isFactUnavailable);
    const eligible = new Set(mount ? workbookCorrectionItems(attempt, view.assessments, formal?.result, appeals) : []);
    const correctionItemIds = await readableCorrectionItems(sources, attempt, eligible);
    const activeCorrectionItems = paperHeld || await isHeld(id)
      ? []
      : await unheldCorrectionItems(isHeld, attempt, correctionItemIds);
    const prior = await personalWorkbookCorrections(
      tx, fact, paperId, activeCorrectionItems, corrections?.get(id) ?? [],
    );
    const latest = new Map(prior.map(saved => [saved.itemId, saved]));
    const correctedItemIds = correctionItemIds.filter(item => {
      const saved = latest.get(item);
      return saved && correctionCompleted(saved);
    });
    const summary = Object.fromEntries([...latest].map(([item, saved]) =>
      [item, { ...correctionReceipt(saved), correctedAt: saved.correctedAt }]));
    const stepVerdicts = Object.fromEntries(sealedPractice ? [] : correctionItemIds.flatMap(itemId => {
      const chain = workbookStepVerdicts(attempt, itemId, view.assessments, formal?.result, latest.get(itemId));
      return chain.length ? [[itemId, chain] as const] : [];
    }));
    const formalAssessmentView = formal && appeals?.size
      ? { ...formal.view, score: currentWorkbookScore(attempt.paper, formal.result, formal.view.score, appeals) ?? null }
      : formal?.view;
    attempts.push({
      ...view, ...(Object.keys(stepVerdicts).length ? { stepVerdicts } : {}),
      ...((attempt !== original || (mount?.paper.rev !== revision && !sameWorkbookJson(attempt.paper, paper))) &&
        { redoUnavailable: true }),
      ...(!sealedPractice && !snapshot.pending && {
        teaching: Boolean(snapshot.teaching && allowsPurpose(fact.purpose, 'teaching')),
      }),
      ...(questionAttachments ? { questionAttachments } : {}), rev, ...frozen,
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

function visibleAttempt(original: WorkbookAttempt, paper: WorkbookPaper): WorkbookAttempt {
  const ids = new Set(paper.questions.map(q => q.id));
  const { pacing: _timing, process: _process, questionAttachments, focusIds, ...base } = original;
  const restrict = <T>(rows: Readonly<Record<string, T>>) =>
    Object.fromEntries(Object.entries(rows).filter(([id]) => ids.has(id)));
  return {
    ...base, paper, answers: restrict(base.answers), feedback: base.feedback.filter(f => ids.has(f.questionId)),
    focusIds: (focusIds ?? paper.questions.map(q => q.id)).filter(id => ids.has(id)),
    ...(questionAttachments && { questionAttachments: restrict(questionAttachments) }),
  };
}

export async function readWorkbookCorrectionHistory(
  tx: ReadTransaction, data: ReturnType<typeof workbookCorrectionTarget>,
  formalResult: (paper: WorkbookPaper, ref: FactRevisionRef) => Promise<StepAssessment | undefined>,
) {
  const read = storageRead(tx);
  const { fact, attempt, question, index } = await openWorkbookCorrectionTarget(read, data, tx);
  const isHeld = memoMemoryHold(read);
  if (
    await isHeld(data.paperId) || await isHeld(fact.ref.id) ||
    !(await unheldCorrectionItems(isHeld, attempt, [data.itemId])).length
  ) return null;
  if (!await historicalWorkbookMount(tx, data.paperId, fact, read, isWorkbookUnavailable)) return null;
  const [formal, grades, appeals] = await Promise.all([
    formalResult(attempt.paper, fact.ref),
    allAssessments(tx, data.paperId).then(map => map.get(fact.ref.id) ?? []),
    readWorkbookAppealGrades(read, attempt.paperId, fact.ref, [{ id: data.itemId }]),
  ]);
  if (!workbookCorrectionItems(attempt, grades, formal, appeals).includes(data.itemId)) {
    if (data.repairedStepIndex !== undefined) return null;
    throw new WorkbookSourceMismatch('这道题没有可订正的错题或部分得分结果。');
  }
  const graded = data.correctedAnswer !== undefined
    ? gradeWorkbookCorrectionAnswer(attempt, question, index, data.correctedAnswer)
    : undefined;
  const ids = await unheldFactIds(isHeld, await listWorkbookCorrectionIds(tx, data.paperId, fact.ref.id));
  const rows = await readWorkbookCorrections(ids, read, isFactUnavailable);
  const prior = await personalWorkbookCorrections(tx, fact, data.paperId, [data.itemId], rows.get(fact.ref.id) ?? []);
  const match = prior.find(r => (data.correctedAnswer === undefined && data.note === undefined) ||
    r.repairedStepIndex === data.repairedStepIndex &&
    (sameJsonValue(r.correctedAnswer ?? null, graded?.correctedAnswer ?? null) && (r.note ?? null) === (data.note ?? null)));
  if (data.repairedStepIndex !== undefined && match && match !== prior.at(-1)) return null;
  const stepVerdicts = data.repairedStepIndex === undefined ? undefined : workbookStepVerdicts(
    attempt, data.itemId, appeals.has(data.itemId) ? [] : grades, formal, { ...graded, repairedStepIndex: data.repairedStepIndex },
  );
  const pinned = stepVerdicts?.find(v => v.status === 'first_divergence');
  if (pinned && !pinned.tentative && pinned.stepIndex !== data.repairedStepIndex) return null;
  return { accessEpoch: fact.accessEpoch, hasPrior: prior.length > 0, matched: match && correctionReceipt(match), graded, stepVerdicts };
}

export async function selectWorkbookRubricAssessment(
  tx: ReadTransaction, paperId: FactId, attemptId: FactId, attempt: WorkbookAttempt, questionId: string,
) {
  const input = legacyRubricInput(attempt, questionId);
  if (input.state !== 'ready') return input;
  const { question, answer } = input;
  const assessmentId = factId(stableId(...rubricAssessmentIdentity(attemptId, question)));
  const basis = await workbookRubricBasis(storageRead(tx), paperId, attemptId, questionId);
  if (!basis) return { state: 'source-unavailable' as const };
  const manifest = parseManifest({
    version: 1, learner: tx.learner, purpose: storagePurpose, gatherTick: await readLearnerClock(tx), inputs: basis.inputs,
  });
  return {
    state: 'ready' as const, question, answer, assessmentId, manifest,
    existing: (await allAssessments(tx, paperId, assessmentId)).get(attemptId)?.[0],
  };
}

export function verifiedWorkbookCritique(
  definition: NonNullable<ReturnType<typeof workbookCritiqueDefinition>>, raw: unknown, draft: string,
) {
  const parsed = openCritiqueValue(raw, draft);
  const checks = new Map(parsed.verifiableChecks.map(check => [check.checkId, check.label]));
  const dimensions = new Set(parsed.ungradableDimensions.map(item => item.dimension));
  if (parsed.rechecks || checks.size !== definition.verifiableChecks.length ||
      definition.verifiableChecks.some(check => checks.get(check.checkId) !== check.label) ||
      dimensions.size !== definition.ungradableDimensions.length ||
      definition.ungradableDimensions.some(name => !dimensions.has(name))) {
    throw new Error('批注与题面声明不一致。');
  }
  return parsed;
}

export function critiqueRevision(critique: OpenCritique, checkId: string, original: string, revised: string) {
  const target = critique.verifiableChecks.find(check => check.checkId === checkId);
  if (!target?.anchor) throw new Error('请选择原稿中的一处锚点。');
  const current = critique.rechecks?.reduce((draft, entry) =>
    entry.previousQuote ? draft.replace(entry.previousQuote, () => entry.revisedQuote) : draft, original) ?? original;
  const quote = target.anchor.quote;
  const at = current.indexOf(quote);
  const suffix = current.slice(at + quote.length);
  const replacement = revised.slice(at, revised.length - suffix.length);
  if (at < 0 || !revised.startsWith(current.slice(0, at)) || !revised.endsWith(suffix) ||
      !replacement.trim() || replacement === quote || Array.from(replacement).length > 500) {
    throw new Error('请只修改所选锚点，保留其余原稿。');
  }
  return { checkId, label: target.label, replacement };
}

export function mergeWorkbookCritiqueRecheck(
  prior: ReturnType<typeof workbookAssessmentResult>, checkId: string, raw: unknown, revisedAnswer: string,
  checkedAt: string, replacement?: string,
) {
  if (!prior.critique) throw new Error('这次批改没有可复核的双轨批注，请先完成整题批改。');
  const target = prior.critique.verifiableChecks.find(check => check.checkId === checkId);
  if (!target) throw new Error('找不到这条可核验硬核查。');
  const parsed = verifiedWorkbookCritique({
    verifiableChecks: [{ checkId, label: target.label }], ungradableDimensions: [],
  }, raw, revisedAnswer);
  const check = parsed.verifiableChecks[0]!;
  if (replacement && check.anchor && !replacement.includes(check.anchor.quote)) {
    throw new Error('复核锚点没有指向本次修改。');
  }
  const critique = applyOpenCritiqueRecheck(prior.critique, {
    checkId, revisedQuote: replacement ?? check.anchor?.quote ?? revisedAnswer, state: check.state,
    ...(target.anchor && { previousQuote: target.anchor.quote }),
    observation: check.observation, ...(check.followUpPrompt && { followUpPrompt: check.followUpPrompt }), checkedAt,
  });
  return workbookAssessmentResult({ ...prior, critique });
}
