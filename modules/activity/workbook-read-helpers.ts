import type { WorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  factId, isFactUnavailable, revisionsOnlyChangeGrants,
  type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel';
import { denialReasonOf, sameJsonValue, scoreReleaseItem } from './validation.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import {
  workbookPaper, workbookPaperType, WorkbookSourceMismatch,
  type WorkbookAttempt, type WorkbookPaper,
} from './views/workbook-values.ts';

type FactRead = { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> };

export const isWorkbookUnavailable = (error: unknown): boolean =>
  isFactUnavailable(error) || error instanceof WorkbookSourceMismatch;

export const questionOf = (paper: WorkbookPaper, itemId: string) =>
  paper.questions.find(q => q.id === itemId);

export const releaseItemOf = (paper: WorkbookPaper, itemId: string) =>
  paper.assessmentRelease?.items.find(item => item.itemId === itemId);

export const feedbackOf = (attempt: WorkbookAttempt, itemId: string) =>
  attempt.feedback.find(item => item.questionId === itemId);

export const gradeRefsOf = (appeals: WorkbookAppealGrades): string[] =>
  [...appeals.values()].map(g => `${g.ref.id}@${g.ref.rev}`);

export function itemFormalScore(
  criteria: readonly { readonly criterionId: string; readonly maximum: number | null }[],
  outcomes: readonly { readonly itemId: string; readonly criterionId?: string; readonly state: string; readonly earned?: number }[],
  itemId: string,
  mode: 'scored-only' | 'strict',
  appeals?: WorkbookAppealGrades,
) {
  const appeal = appeals?.get(itemId);
  if (appeal) {
    return appeal.score?.maximum === criteria.reduce((sum, c) => sum + (c.maximum ?? 0), 0) ? appeal.score : undefined;
  }
  return scoreReleaseItem(
    criteria,
    outcomes as { itemId: string; criterionId: string; state: string; earned?: number }[],
    itemId,
    mode,
  );
}

export async function openFrozenPaperAndSources(
  tx: ReadTransaction,
  read: FactRead,
  paperId: FactId,
  paperRev: Revision,
  attemptPaper: WorkbookPaper,
): Promise<FactSnapshot | undefined> {
  const matches = (fact: FactSnapshot) =>
    fact.type === workbookPaperType && sameJsonValue(workbookPaper(fact.value), attemptPaper);
  let paper: FactSnapshot | undefined;
  try {
    const pinned = await read.fact(paperId, { mode: 'pinned', rev: paperRev });
    paper = matches(pinned) ? pinned : undefined;
  } catch (error) {
    if (denialReasonOf(error) !== 'purpose') throw error;
    const current = await read.fact(paperId, { mode: 'following' });
    paper =
      matches(current) && (await revisionsOnlyChangeGrants(tx, paperId, paperRev, current.ref.rev))
        ? current
        : undefined;
  }
  if (!paper) return;
  if (attemptPaper.materialId !== null) await read.fact(factId(attemptPaper.materialId), { mode: 'following' });
  await readFrozenWorkbookBank(read as Pick<ReadContext, 'fact'>, attemptPaper);
  return paper;
}
