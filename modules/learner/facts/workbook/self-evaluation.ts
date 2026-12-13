import { workbookReviewTarget } from '../../views/workbook-review-values.ts';
import { attemptBinding, instant, oneOf, reviewObject, text } from './fields.ts';

export function selfEvaluationFields(value: unknown) {
  const row = reviewObject(value);
  const verdict = oneOf(row.verdict, ['mastered', 'partial', 'need_help'], '自评选项');
  const note = row.note === undefined || row.note === '' ? undefined : text(row.note, '自评备注', 1000);
  return { ...workbookReviewTarget(row), verdict, ...(note === undefined ? {} : { note }) };
}

export function workbookSelfEvaluation(value: unknown) {
  const row = reviewObject(value);
  const data = selfEvaluationFields(row);
  return { ...data, attemptRef: attemptBinding(row.attemptRef, data), recordedAt: instant(row.recordedAt) };
}
