import { readWorkbookAppealGrades, type WorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { factId, listFactIds, type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import type { AssessmentResult } from './views/assessment-values.ts';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { openFactOrNull } from './validation.ts';
import {
  currentWorkbookScore, workbookAttemptUsage, workbookAttemptView, workbookMistakes, workbookSummary, type ReviewEntry,
} from './views/workbook.ts';
import { projectWorkbookAttemptAttachments } from './views/workbook-attachments.ts';
import { withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import {
  openWorkbookCorrectionSource, sameWorkbookCorrectionAttempt, workbookCorrectionItems, type readWorkbookCorrections,
} from './workbook-correction.ts';
import {
  workbookAttempt, workbookAttemptType, WorkbookSourceMismatch,
  type WorkbookAttempt, type WorkbookDetail, type WorkbookPaper, type WorkbookQuestionView,
  type WorkbookRubricAssessmentView, type WorkbookSourceView, type WorkbookSummary,
} from './views/workbook-values.ts';

export {
  formalDiagnosisSummary, ridingReview, workbookDiagnosisView,
  type DiagnosisValue, type ReviewEntry, type WorkbookDiagnosisContext,
} from './views/workbook.ts';

export async function readWorkbookAttempts(
  tx: ActivityEvidenceReadScope, read: ReadContext, unavailable: (error: unknown) => boolean, paperId?: FactId,
): Promise<{ id: FactId; rev: Revision; attempt: WorkbookAttempt; fact: FactSnapshot; appeals?: WorkbookAppealGrades }[]> {
  const ids = await listFactIds(tx as unknown as ReadTransaction, {
    types: [workbookAttemptType], ...(paperId !== undefined ? { jsonField: ['paperId', paperId] as const } : {}), order: 'created_desc',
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
  openPaper: (id: FactId) => Promise<WorkbookPaper>, openSource: (id: string) => Promise<WorkbookSourceView>,
  unavailable: (error: unknown) => boolean,
): Promise<WorkbookSummary[]> {
  const grouped = workbookAttemptUsage(attempts);
  const summaries: WorkbookSummary[] = [];
  for (const id of paperIds) {
    try {
      const paper = await openPaper(id);
      summaries.push(workbookSummary(id, paper, paper.materialId === null ? null : await openSource(paper.materialId), grouped.get(id)));
    } catch (error) { if (!unavailable(error)) throw error; }
  }
  return summaries;
}

export async function projectWorkbookDetail<
  Question extends WorkbookQuestionView, Formal extends { score?: { earned: number; maximum: number } | null },
>(
  id: FactId, revision: Revision, paper: WorkbookPaper, source: WorkbookSourceView | null, sealedPractice: boolean,
  reads: {
    attempts: Awaited<ReturnType<typeof readWorkbookAttempts>>;
    assessments: ReadonlyMap<string, WorkbookRubricAssessmentView[]>; read: ReadContext;
    unavailable(error: unknown): boolean; corrections: Awaited<ReturnType<typeof readWorkbookCorrections>>;
    frozenAttempt(fact: FactSnapshot, attempt: WorkbookAttempt): Promise<{ questions: Question[]; paperRev?: Revision } | undefined>;
    formalAssessment(paper: WorkbookPaper, ref: { id: FactId; rev: Revision }): Promise<{ view: Formal; result: AssessmentResult | undefined } | undefined>;
    questions(): Promise<Question[]>;
  },
) {
  const sources = withWorkbookWorkspaceBasis(reads.read);
  const attempts: (WorkbookDetail['attempts'][number] & { rev: Revision; questions: Question[]; paperRev?: Revision; formalAssessment?: Formal })[] = [];
  for (const { id: attemptId, rev, attempt, fact, appeals } of reads.attempts) {
    const frozen = await reads.frozenAttempt(fact, attempt);
    if (!frozen) continue;
    const formal = await reads.formalAssessment(attempt.paper, { id: attemptId, rev });
    const view = workbookAttemptView(attemptId, attempt, reads.assessments.get(attemptId) ?? [], formal?.result, appeals);
    const questionAttachments = await projectWorkbookAttemptAttachments(reads.read, attempt, reads.unavailable);
    const eligible = frozen.paperRev === undefined ? [] : workbookCorrectionItems(attempt, view.assessments, formal?.result, appeals);
    const correctionItemIds: string[] = [];
    for (const question of attempt.paper.questions) {
      if (!eligible.includes(question.id)) continue;
      try {
        await openWorkbookCorrectionSource(sources, attempt.paper.materialId, question);
        correctionItemIds.push(question.id);
      } catch (error) { if (!(reads.unavailable(error) || error instanceof WorkbookSourceMismatch)) throw error; }
    }
    const correctedItemIds = correctionItemIds.filter(itemId =>
      reads.corrections.get(attemptId)?.some(saved => saved.itemId === itemId && sameWorkbookCorrectionAttempt(saved, fact)));
    attempts.push({
      ...view, ...(questionAttachments ? { questionAttachments } : {}), rev, ...frozen,
      ...(correctionItemIds.length ? { correctionItemIds } : {}), ...(correctedItemIds.length ? { correctedItemIds } : {}),
      ...(formal ? {
        formalAssessment: appeals?.size ? { ...formal.view, score: currentWorkbookScore(attempt.paper, formal.result, formal.view.score, appeals) ?? null } : formal.view,
      } : {}),
    });
  }
  return {
    id, revision, title: paper.title, savedAt: paper.savedAt, source, questions: await reads.questions(), attempts,
    ...(sealedPractice ? { sealedPractice: true as const } : { pacingVersion: 1 as const }),
    ...(paper.assessmentRelease ? { assessmentReleaseRef: paper.assessmentRelease.releaseRef } : {}),
  };
}

export async function projectWorkbookReview(
  attempts: readonly { id: FactId; rev?: Revision; attempt: WorkbookAttempt; appeals?: WorkbookAppealGrades }[],
  assessments: ReadonlyMap<string, WorkbookRubricAssessmentView[]>, paperAvailable: (id: string) => Promise<boolean>,
  formalAssessment?: (paper: WorkbookPaper, ref: { id: FactId; rev: Revision }) => Promise<AssessmentResult | undefined>,
): Promise<ReviewEntry[]> {
  const seen = new Set<string>();
  const available = new Map<string, boolean>();
  const result: ReviewEntry[] = [];
  for (const { id, rev, attempt, appeals } of attempts) {
    if (!available.has(attempt.paperId)) available.set(attempt.paperId, await paperAvailable(attempt.paperId));
    if (!available.get(attempt.paperId)) continue;
    const formal = rev !== undefined && attempt.paper.assessmentRelease && formalAssessment
      ? await formalAssessment(attempt.paper, { id, rev }) : undefined;
    result.push(...workbookMistakes(attempt, assessments.get(id) ?? [], seen, formal, appeals));
  }
  return result;
}
