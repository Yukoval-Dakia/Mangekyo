import type { RecurringErrorCluster } from '@mangekyo/module-learner/views/recurring-error-cluster';
import {
  readWorkbookAppealGrades, workbookAppealGradeId, type WorkbookAppealGrades,
} from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { factId, listFactIds, type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import type { AssessmentResult } from './assessment-values.ts';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { asReadTx, catchUnavailable, memoAsync, openFactOrNull } from './validation.ts';
import { storagePurpose } from './library-values.ts';
import { workbookAttemptUsage, workbookMistakes, workbookSummary, type ReviewEntry as Mistake } from './workbook.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { historicalWorkbookMount, withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import {
  correctionCompleted, personalWorkbookCorrections, readableCorrectionItems, readWorkbookCorrections,
} from './workbook-correction.ts';
import { workbookCorrectionType, type SavedCorrection } from './workbook-correction-values.ts';
import { isWorkbookUnavailable } from './workbook-read-helpers.ts';
import {
  workbookAttempt, workbookAttemptType, type WorkbookAttempt, type WorkbookPaper,
  type WorkbookRubricAssessmentView, type WorkbookSourceView, type WorkbookSummary,
} from './workbook-values.ts';

export { formalDiagnosisSummary, workbookDiagnosisView, type DiagnosisValue, type WorkbookDiagnosisContext } from './workbook.ts';

export type ReviewEntry = Mistake & {
  correction?: Pick<SavedCorrection, 'correctedAnswer' | 'verdict' | 'repairedStepIndex'> & { completed: boolean };
};

export async function readWorkbookAttempts(
  tx: ActivityEvidenceReadScope, read: Parameters<typeof readWorkbookAppealGrades>[0],
  unavailable: (error: unknown) => boolean, paperId?: FactId, limit?: number,
): Promise<{ id: FactId; rev: Revision; attempt: WorkbookAttempt; fact: FactSnapshot; appeals?: WorkbookAppealGrades }[]> {
  const ids = await listFactIds(asReadTx(tx), {
    types: [workbookAttemptType], order: 'created_desc',
    ...(paperId !== undefined ? { jsonField: ['paperId', paperId] as const } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  const attempts: Awaited<ReturnType<typeof readWorkbookAttempts>> = [];
  await read.preloadFollowing?.(ids.map(factId));
  for (const id of ids) {
    const fact = await openFactOrNull(read, factId(id), { mode: 'following' }, unavailable);
    if (!fact) continue;
    const attempt = workbookAttempt(fact.value);
    attempts.push({ id: fact.ref.id, rev: fact.ref.rev, attempt, fact });
  }
  await read.preloadFollowing?.(attempts.flatMap(({ id, rev, attempt }) =>
    attempt.paper.questions.map(q => workbookAppealGradeId({ paperId: factId(attempt.paperId), attemptId: id, itemId: q.id }, rev))));
  for (const row of attempts) {
    const appeals = await readWorkbookAppealGrades(read, row.attempt.paperId, row.fact.ref, row.attempt.paper.questions);
    if (appeals.size) row.appeals = appeals;
  }
  return attempts;
}

export async function readWorkbookSummaries(
  paperIds: readonly FactId[], attempts: readonly { attempt: WorkbookAttempt }[],
  openPaper: (id: FactId) => Promise<WorkbookPaper>, openSource: (id: string) => Promise<WorkbookSourceView>, unavailable: (error: unknown) => boolean,
): Promise<WorkbookSummary[]> {
  const grouped = workbookAttemptUsage(attempts);
  const source = memoAsync(openSource);
  const summaries: WorkbookSummary[] = [];
  for (const id of paperIds) {
    const entry = await catchUnavailable(async () => {
      const paper = await openPaper(id);
      return workbookSummary(id, paper, paper.materialId === null ? null : await source(paper.materialId), grouped.get(id));
    }, unavailable);
    if (entry) summaries.push(entry);
  }
  return summaries;
}

type ReviewAttempt = Awaited<ReturnType<typeof readWorkbookAttempts>>[number];

async function reviewCorrections(
  tx: ReadTransaction, read: ReadContext, { fact, attempt }: ReviewAttempt, mistakes: Mistake[], saved: SavedCorrection[],
) {
  const paperId = factId(attempt.paperId);
  if (!await historicalWorkbookMount(tx, paperId, fact, read, isWorkbookUnavailable)) return;
  const prior = await personalWorkbookCorrections(tx, fact, paperId, mistakes.map(m => m.questionId), saved);
  if (!prior.length) return;
  const openBank = () => readFrozenWorkbookBank(read, attempt.paper, undefined, tx).then(() => true);
  if (!await catchUnavailable(openBank, isWorkbookUnavailable)) return;
  const latest = new Map(prior.map(row => [row.itemId, row]));
  const readable = await readableCorrectionItems(withWorkbookWorkspaceBasis(read), attempt, new Set(latest.keys()));
  const result = new Map<string, ReviewEntry['correction']>();
  for (const id of readable) {
    const row = latest.get(id)!;
    result.set(id, {
      completed: correctionCompleted(row),
      ...(row.verdict && { verdict: row.verdict }),
      ...(row.repairedStepIndex !== undefined && { repairedStepIndex: row.repairedStepIndex }),
      ...(row.correctedAnswer !== undefined && { correctedAnswer: row.correctedAnswer }),
    });
  }
  return result;
}

export async function projectWorkbookReview(
  tx: ReadTransaction, read: ReadContext, attempts: readonly ReviewAttempt[],
  assessments: ReadonlyMap<string, WorkbookRubricAssessmentView[]>, paperAvailable: (id: string) => Promise<boolean>,
  formalAssessment?: (paper: WorkbookPaper, ref: { id: FactId; rev: Revision }) => Promise<AssessmentResult | undefined>,
): Promise<ReviewEntry[]> {
  const seen = new Set<string>();
  const available = memoAsync(paperAvailable);
  const result: ReviewEntry[] = [];
  let corrections: Awaited<ReturnType<typeof readWorkbookCorrections>> | undefined;
  for (const row of attempts) {
    const { id, rev, attempt, appeals } = row;
    if (!await available(attempt.paperId)) continue;
    const formal = attempt.paper.assessmentRelease && formalAssessment ? await formalAssessment(attempt.paper, { id, rev }) : undefined;
    const mistakes = workbookMistakes(attempt, assessments.get(id) ?? [], seen, formal, appeals);
    if (!mistakes.length) continue;
    corrections ??= await readWorkbookCorrections(
      await listFactIds(tx, { types: [workbookCorrectionType], purpose: storagePurpose }), read, isWorkbookUnavailable,
    );
    const saved = corrections.get(id);
    const visible = saved && await reviewCorrections(tx, read, row, mistakes, saved);
    for (const entry of mistakes) {
      const correction = visible?.get(entry.questionId);
      result.push({ ...entry, attemptId: id, occurredAt: attempt.submittedAt, ...(correction && { correction }) });
    }
  }
  return result;
}

export function formatWorkbookErrorCluster(
  ref: string,
  cluster: RecurringErrorCluster,
  paperTitles: ReadonlyMap<string, string>,
) {
  return {
    ref, count: cluster.count,
    anchors: cluster.anchors.map(anchor => ({
      ref: `${anchor.submissionRef.id}:${anchor.submissionRef.rev}:${anchor.itemId}`,
      occurredAt: anchor.occurredAt, sourceLabel: paperTitles.get(anchor.activityRef.id) ?? '历史练习',
      ...(anchor.errorStage ? { errorStage: anchor.errorStage } : {}),
      ...(anchor.divergenceSummary ? { divergenceSummary: anchor.divergenceSummary } : {}),
    })),
  };
}
