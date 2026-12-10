import { factId, stableId, type FactId, type Manifest, type ReadContext, type Revision } from '@mangekyo/kernel';
import type { PriorWorkbookAssessment, WorkbookAppealResolution } from './workbook-appeal-evaluation.ts';

export const workbookSelfEvaluationType = 'learner.workbookSelfEvaluation';
export const workbookGradeAppealType = 'learner.workbookGradeAppeal';
export const saveWorkbookSelfEvaluation = 'learner.saveWorkbookSelfEvaluation';
export const submitWorkbookAppeal = 'learner.submitWorkbookAppeal';
export const resolveWorkbookAppeal = 'learner.resolveWorkbookAppeal';

export function reviewObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('复查记录格式无效。');
  return value as Record<string, unknown>;
}

export function text(value: unknown, label: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || !value.isWellFormed() || value.includes('\0'))
    throw new Error(label + '无效。');
  return value.trim();
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  const match = allowed.find(entry => entry === value);
  if (match === undefined) throw new Error(label + '无效。');
  return match;
}

export function reviewRevision(value: unknown): Revision {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('作答版本无效。');
  return value as Revision;
}

export function instant(value: unknown) {
  const timestamp = text(value, '记录时间', 40);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(timestamp) ||
      !Number.isFinite(Date.parse(timestamp)) || new Date(timestamp).toISOString() !== timestamp)
    throw new Error('记录时间无效。');
  return timestamp;
}

export function versionRef(value: unknown) {
  const row = reviewObject(value);
  return { id: reviewFactId(row.id), rev: reviewRevision(row.rev) };
}

export function reviewFactId(value: unknown) {
  if (typeof value !== 'string') throw new Error('记录标识无效。');
  return factId(value);
}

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

export function attemptBinding(value: unknown, target: WorkbookReviewTarget) {
  const attemptRef = versionRef(value);
  if (attemptRef.id !== target.attemptId) throw new Error('作答引用与复查记录不符。');
  return attemptRef;
}

export function selfEvaluationInput(value: unknown) {
  const row = reviewObject(value);
  const verdict = oneOf(row.verdict, ['mastered', 'partial', 'need_help'], '自评选项');
  const note = row.note === undefined || row.note === '' ? undefined : text(row.note, '自评备注', 1000);
  return { ...workbookReviewTarget(row), verdict, ...(note === undefined ? {} : { note }) };
}

export function workbookSelfEvaluation(value: unknown) {
  const row = reviewObject(value);
  const data = selfEvaluationInput(row);
  return { ...data, attemptRef: attemptBinding(row.attemptRef, data), recordedAt: instant(row.recordedAt) };
}

export function appealInput(value: unknown) {
  const row = reviewObject(value);
  return { ...workbookReviewTarget(row), reason: text(row.reason, '申诉理由', 2000) };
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
  return Object.assign(read, { [witnessKey]: witness });
}

export function workbookReviewWitness(read: ReadContext, target: WorkbookReviewTarget): ReviewWitness {
  const witness = (read as ReadContext & { [witnessKey]?: ReviewWitness })[witnessKey];
  if (!witness || witness.paperId !== target.paperId || witness.attemptId !== target.attemptId || witness.itemId !== target.itemId)
    throw new Error('需要已核对的交卷题目。');
  return witness;
}
