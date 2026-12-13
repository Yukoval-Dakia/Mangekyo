import { readWorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  createCommandReadContext, factId, isFactUnavailable, listFactsStatus, listLiveFactRows, listTombstonedIds,
  parseManifest, readAvailable, readLearnerClock, stableId,
  type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel';
import { applyOpenCritiqueRecheck, openCritiqueValue, type OpenCritique } from './assessment-values.ts';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { allAssessments } from './learning-attempt-read.ts';
import { materialType, storagePurpose, textMaterial } from './library-values.ts';
import { openSealedPractice, practiceCustodyId, readPracticeCustody } from './sealed-practice.ts';
import { practiceCustodyType } from './practice-custody-values.ts';
import {
  allowsPurpose, asReadTx, asRecords, catchUnavailable, compareAscii, compareCreatedId, compareTicksDesc,
  openAttachmentReader, openFactOrNull, optionalRecord, recordAt, sameJsonValue,
} from './validation.ts';
import { legacyRubricInput, rubricAssessmentIdentity } from './workbook-assessment-values.ts';
import {
  parseWorkbookAttachmentSource, projectWorkbookAttemptAttachments, readWorkbookQuestionAttachments,
} from './workbook-attachments.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { historicalWorkbookMount, memoWorkbookFacts, withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import {
  gradeWorkbookCorrectionAnswer, openWorkbookCorrectionSource, openWorkbookCorrectionTarget, readWorkbookCorrections,
  sameWorkbookCorrectionAttempt, workbookCorrectionItems,
} from './workbook-correction.ts';
import { workbookCorrectionTarget, workbookCorrectionType, type SavedCorrection } from './workbook-correction-values.ts';
import { workbookStepVerdicts } from './workbook-derivation.ts';
import type { StepAssessment } from './workbook-step-checks.ts';
import { isWorkbookUnavailable } from './workbook-read-helpers.ts';
import {
  independentlyAuthoredPaper, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
  workbookAssessmentResult, workbookQuestionsView, workbookRequestId, WorkbookSourceMismatch,
  type workbookCritiqueDefinition,
  type WorkbookAttempt, type WorkbookPaper, type WorkbookQuestionView, type WorkbookSourceView,
} from './workbook-values.ts';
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
  const paper = workbookPaper(fact.value);
  await readFrozenWorkbookBank(read, paper);
  return { paper, revision: fact.ref.rev, epoch: fact.accessEpoch, teaching: allowsPurpose(fact.purpose, 'teaching') };
}

export async function readWorkbookAttemptOrNull(tx: ReadTransaction, id: FactId): Promise<WorkbookAttempt | null> {
  if ((await factTypeOf(tx, id)) !== workbookAttemptType) return null;
  return workbookAttempt((await storageRead(tx).fact(id, { mode: 'following' })).value);
}

export const workbookBankPaperId = (requestId: unknown) =>
  factId(stableId('workbook-paper', workbookRequestId(requestId)));

function correctionReceipt({ id, correctedAnswer, verdict, note }: Pick<SavedCorrection, 'id' | 'correctedAnswer' | 'verdict' | 'note'>) {
  return {
    id, ...(correctedAnswer !== undefined ? { correctedAnswer } : {}),
    ...(verdict !== undefined ? { verdict } : {}), ...(note !== undefined ? { note } : {}),
  };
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
    const correctedItemIds = correctionItemIds.filter(item => {
      const saved = latest.get(item);
      return saved && (saved.repairedStepIndex === undefined ? saved.verdict !== 'incorrect' : saved.verdict === 'correct');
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

export async function readWorkbookCorrectionHistory(
  tx: ReadTransaction, data: ReturnType<typeof workbookCorrectionTarget>,
  formalResult: (paper: WorkbookPaper, ref: FactRevisionRef) => Promise<StepAssessment | undefined>,
) {
  const read = storageRead(tx);
  const { fact, attempt, question, index } = await openWorkbookCorrectionTarget(read, data);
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
  const ids = await listWorkbookCorrectionIds(tx, data.paperId, fact.ref.id);
  const prior = (await readWorkbookCorrections(ids, read, isFactUnavailable)).get(fact.ref.id)
    ?.filter(r => r.itemId === data.itemId && sameWorkbookCorrectionAttempt(r, fact)) ?? [];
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
  tx: ReadTransaction, paperId: FactId, paper: WorkbookPaper, attemptId: FactId, attempt: WorkbookAttempt, questionId: string,
) {
  const input = legacyRubricInput(attempt, questionId);
  if (input.state !== 'ready') return input;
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
    if (!ok) return { state: 'source-unavailable' as const };
    for (const fact of tracked.values()) manifestInputs.push(inputFor(fact.ref.id, fact.ref.rev, fact.accessEpoch));
  }
  const attached = await readWorkbookQuestionAttachments(openAttachmentReader(reads, isFactUnavailable), attempt, question.id);
  for (const { basis } of attached) manifestInputs.push(inputFor(basis.id, basis.rev, basis.epoch));
  const manifest = parseManifest({ version: 1, learner: tx.learner, purpose: storagePurpose, gatherTick: await readLearnerClock(tx), inputs: manifestInputs });
  return {
    state: 'ready' as const, question, answer, assessmentId, manifest,
    independent: independentlyAuthoredPaper(paper) && independentlyAuthoredPaper(attempt.paper),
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
