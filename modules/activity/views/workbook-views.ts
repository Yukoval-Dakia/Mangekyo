import type { RecurringErrorCluster } from '@mangekyo/module-learner/views/recurring-error-cluster';
import { readWorkbookAppealGrades, type WorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { factId, listFactIds, type FactId, type FactSnapshot, type ReadContext, type Revision } from '@mangekyo/kernel';
import type { AssessmentResult } from './assessment-values.ts';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { asReadTx, catchUnavailable, memoAsync, openFactOrNull } from './validation.ts';
import { workbookAttemptUsage, workbookMistakes, workbookSummary, type ReviewEntry } from './workbook.ts';
import {
  workbookAttempt, workbookAttemptType, type WorkbookAttempt, type WorkbookPaper,
  type WorkbookRubricAssessmentView, type WorkbookSourceView, type WorkbookSummary,
} from './workbook-values.ts';

export { formalDiagnosisSummary, ridingReview, workbookDiagnosisView, type DiagnosisValue, type ReviewEntry, type WorkbookDiagnosisContext } from './workbook.ts';

export async function readWorkbookAttempts(
  tx: ActivityEvidenceReadScope, read: ReadContext, unavailable: (error: unknown) => boolean, paperId?: FactId, limit?: number,
): Promise<{ id: FactId; rev: Revision; attempt: WorkbookAttempt; fact: FactSnapshot; appeals?: WorkbookAppealGrades }[]> {
  const ids = await listFactIds(asReadTx(tx), {
    types: [workbookAttemptType], order: 'created_desc',
    ...(paperId !== undefined ? { jsonField: ['paperId', paperId] as const } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  const attempts: Awaited<ReturnType<typeof readWorkbookAttempts>> = [];
  for (const id of ids) {
    const fact = await openFactOrNull(read, factId(id), { mode: 'following' }, unavailable);
    if (!fact) continue;
    const attempt = workbookAttempt(fact.value);
    const appeals = await readWorkbookAppealGrades(read, attempt.paperId, fact.ref, attempt.paper.questions);
    attempts.push({ id: fact.ref.id, rev: fact.ref.rev, attempt, fact, ...(appeals.size ? { appeals } : {}) });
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

export async function projectWorkbookReview(
  attempts: readonly { id: FactId; rev?: Revision; attempt: WorkbookAttempt; appeals?: WorkbookAppealGrades }[],
  assessments: ReadonlyMap<string, WorkbookRubricAssessmentView[]>, paperAvailable: (id: string) => Promise<boolean>,
  formalAssessment?: (paper: WorkbookPaper, ref: { id: FactId; rev: Revision }) => Promise<AssessmentResult | undefined>,
): Promise<ReviewEntry[]> {
  const seen = new Set<string>();
  const available = memoAsync(paperAvailable);
  const result: ReviewEntry[] = [];
  for (const { id, rev, attempt, appeals } of attempts) {
    if (!await available(attempt.paperId)) continue;
    const formal = rev !== undefined && attempt.paper.assessmentRelease && formalAssessment ? await formalAssessment(attempt.paper, { id, rev }) : undefined;
    result.push(...workbookMistakes(attempt, assessments.get(id) ?? [], seen, formal, appeals)
      .map(entry => ({ ...entry, attemptId: id, occurredAt: attempt.submittedAt })));
  }
  return result;
}

export function matchWorkbookMisconceptions<W>(
  facts: readonly FactSnapshot[], submissionId: string, itemId: string,
  subWitness: W, toWitness: (fact: FactSnapshot) => W,
): { readonly ref: W; readonly stage: 'supported'; readonly basis: [W] }[] {
  return facts.flatMap(mf => {
    const refs = (mf.value as { evidence_refs?: unknown }).evidence_refs;
    const matched = Array.isArray(refs) && refs.some(r =>
      r && typeof r === 'object' && (r as { id?: unknown }).id === submissionId &&
      (r as { anchor?: unknown }).anchor === itemId && (r as { direction?: unknown }).direction === 'support',
    );
    return matched ? [{ ref: toWitness(mf), stage: 'supported' as const, basis: [subWitness] as [W] }] : [];
  });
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
