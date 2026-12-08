import { readWorkbookAppealGrades, type WorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { factId, listFactIds, type FactId, type FactSnapshot, type ReadContext, type Revision } from '@mangekyo/kernel';
import type { AssessmentResult } from './views/assessment-values.ts';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { asReadTx, catchUnavailable, openFactOrNull } from './validation.ts';
import { currentWorkbookScore, workbookAttemptUsage, workbookAttemptView, workbookMistakes, workbookSummary, type ReviewEntry } from './views/workbook.ts';
import { projectWorkbookAttemptAttachments } from './views/workbook-attachments.ts';
import { withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import { openWorkbookCorrectionSource, sameWorkbookCorrectionAttempt, workbookCorrectionItems, type readWorkbookCorrections } from './workbook-correction.ts';
import {
  workbookAttempt, workbookAttemptType, WorkbookSourceMismatch,
  type WorkbookAttempt, type WorkbookDetail, type WorkbookPaper, type WorkbookQuestionView, type WorkbookRubricAssessmentView, type WorkbookSourceView, type WorkbookSummary,
} from './views/workbook-values.ts';

export { formalDiagnosisSummary, ridingReview, workbookDiagnosisView, type DiagnosisValue, type ReviewEntry, type WorkbookDiagnosisContext } from './views/workbook.ts';

export async function readWorkbookAttempts(
  tx: ActivityEvidenceReadScope, read: ReadContext, unavailable: (error: unknown) => boolean, paperId?: FactId,
): Promise<{ id: FactId; rev: Revision; attempt: WorkbookAttempt; fact: FactSnapshot; appeals?: WorkbookAppealGrades }[]> {
  const ids = await listFactIds(asReadTx(tx), { types: [workbookAttemptType], ...(paperId !== undefined ? { jsonField: ['paperId', paperId] as const } : {}), order: 'created_desc' });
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
  const summaries: WorkbookSummary[] = [];
  for (const id of paperIds) {
    const entry = await catchUnavailable(async () => {
      const paper = await openPaper(id);
      return workbookSummary(id, paper, paper.materialId === null ? null : await openSource(paper.materialId), grouped.get(id));
    }, unavailable);
    if (entry) summaries.push(entry);
  }
  return summaries;
}

export async function projectWorkbookDetail<Question extends WorkbookQuestionView, Formal extends { score?: { earned: number; maximum: number } | null }>(
  id: FactId, revision: Revision, paper: WorkbookPaper, source: WorkbookSourceView | null, sealedPractice: boolean,
  data: {
    questions: Question[]; attempts: Awaited<ReturnType<typeof readWorkbookAttempts>>;
    assessments: ReadonlyMap<string, WorkbookRubricAssessmentView[]>; corrections: Awaited<ReturnType<typeof readWorkbookCorrections>>; read: ReadContext;
  },
  resolve: {
    frozenAttempt(fact: FactSnapshot, attempt: WorkbookAttempt): Promise<{ questions: Question[]; paperRev?: Revision } | undefined>;
    formalAssessment(paper: WorkbookPaper, ref: { id: FactId; rev: Revision }): Promise<{ view: Formal; result: AssessmentResult | undefined } | undefined>;
  },
  unavailable: (error: unknown) => boolean,
) {
  const sources = withWorkbookWorkspaceBasis(data.read);
  const attempts: (WorkbookDetail['attempts'][number] & { rev: Revision; questions: Question[]; paperRev?: Revision; formalAssessment?: Formal })[] = [];
  for (const { id: attemptId, rev, attempt, fact, appeals } of data.attempts) {
    const frozen = await resolve.frozenAttempt(fact, attempt);
    if (!frozen) continue;
    const formal = await resolve.formalAssessment(attempt.paper, { id: attemptId, rev });
    const view = workbookAttemptView(attemptId, attempt, data.assessments.get(attemptId) ?? [], formal?.result, appeals);
    const questionAttachments = await projectWorkbookAttemptAttachments(data.read, attempt, unavailable);
    const eligible = frozen.paperRev === undefined ? [] : workbookCorrectionItems(attempt, view.assessments, formal?.result, appeals);
    const correctionItemIds: string[] = [];
    for (const question of attempt.paper.questions) {
      if (!eligible.includes(question.id)) continue;
      const ok = await catchUnavailable(
        () => openWorkbookCorrectionSource(sources, attempt.paper.materialId, question).then(() => true),
        error => unavailable(error) || error instanceof WorkbookSourceMismatch,
      );
      if (ok) correctionItemIds.push(question.id);
    }
    const attemptCorrections = (data.corrections.get(attemptId) ?? []).filter(saved => sameWorkbookCorrectionAttempt(saved, fact));
    const latestByItem = new Map<string, (typeof attemptCorrections)[number]>();
    for (const saved of attemptCorrections) latestByItem.set(saved.itemId, saved);
    const correctedItemIds = correctionItemIds.filter(itemId => {
      const latest = latestByItem.get(itemId);
      return Boolean(latest && latest.verdict !== 'incorrect');
    });
    const correctionsMap = Object.fromEntries(
      [...latestByItem].filter(([itemId]) => correctionItemIds.includes(itemId)).map(([itemId, saved]) => [itemId, {
        id: saved.id, correctedAt: saved.correctedAt,
        ...(saved.correctedAnswer !== undefined ? { correctedAnswer: saved.correctedAnswer } : {}),
        ...(saved.verdict !== undefined ? { verdict: saved.verdict } : {}),
        ...(saved.note !== undefined ? { note: saved.note } : {}),
      }]),
    );
    attempts.push({
      ...view, ...(questionAttachments ? { questionAttachments } : {}), rev, ...frozen,
      ...(correctionItemIds.length ? { correctionItemIds } : {}), ...(correctedItemIds.length ? { correctedItemIds } : {}),
      ...(Object.keys(correctionsMap).length ? { corrections: correctionsMap } : {}),
      ...(formal ? { formalAssessment: appeals?.size ? { ...formal.view, score: currentWorkbookScore(attempt.paper, formal.result, formal.view.score, appeals) ?? null } : formal.view } : {}),
    });
  }
  return {
    id, revision, title: paper.title, savedAt: paper.savedAt, source, questions: data.questions, attempts,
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
    const formal = rev !== undefined && attempt.paper.assessmentRelease && formalAssessment ? await formalAssessment(attempt.paper, { id, rev }) : undefined;
    result.push(...workbookMistakes(attempt, assessments.get(id) ?? [], seen, formal, appeals));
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
  cluster: {
    readonly count: number;
    readonly anchors: readonly {
      readonly submissionRef: { readonly id: string; readonly rev: number };
      readonly itemId: string; readonly occurredAt: string; readonly activityRef: { readonly id: string };
      readonly errorStage?: string; readonly divergenceSummary?: string;
    }[];
  },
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
