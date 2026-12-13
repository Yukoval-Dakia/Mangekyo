import { factId, stableId, type FactId, type Manifest, type ReadContext } from '@mangekyo/kernel';
import { reviewFactId, reviewObject, text, type versionRef } from '../facts/workbook/fields.ts';
import type { PriorWorkbookAssessment, WorkbookAppealResolution } from './workbook-appeal-evaluation.ts';

export const workbookSelfEvaluationType = 'learner.workbookSelfEvaluation';
export const workbookGradeAppealType = 'learner.workbookGradeAppeal';
export const saveWorkbookSelfEvaluation = 'learner.saveWorkbookSelfEvaluation';
export const submitWorkbookAppeal = 'learner.submitWorkbookAppeal';
export const resolveWorkbookAppeal = 'learner.resolveWorkbookAppeal';

export function workbookReviewTarget(value: unknown) {
  const row = reviewObject(value);
  const itemId = text(row.itemId, '题目标识', 40);
  if (!/^[A-Za-z0-9_-]+$/.test(itemId)) throw new Error('题目标识无效。');
  return { paperId: reviewFactId(row.paperId), attemptId: reviewFactId(row.attemptId), itemId };
}
export type WorkbookReviewTarget = ReturnType<typeof workbookReviewTarget>;

export function workbookReviewId(type: string, { paperId, attemptId, itemId }: WorkbookReviewTarget): FactId {
  return factId(stableId(type, paperId, attemptId, itemId));
}

type ReviewWitness = ReturnType<typeof workbookReviewTarget> & {
  attemptRef: ReturnType<typeof versionRef>;
  now: string;
  prior?: PriorWorkbookAssessment;
  resolution?: WorkbookAppealResolution;
  assessmentBasis?: Manifest;
};
const witnessKey = Symbol('verifiedWorkbookReview');

export function bindWorkbookReviewWitness(read: ReadContext, witness: ReviewWitness): ReadContext {
  return Object.assign({}, read, { [witnessKey]: witness });
}

export function workbookReviewWitness(read: ReadContext, target: WorkbookReviewTarget): ReviewWitness {
  const witness = (read as ReadContext & { [witnessKey]?: ReviewWitness })[witnessKey];
  if (!witness || witness.paperId !== target.paperId || witness.attemptId !== target.attemptId || witness.itemId !== target.itemId)
    throw new Error('需要已核对的交卷题目。');
  return witness;
}
