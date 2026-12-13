import { derivationId, parseManifest } from '@mangekyo/kernel';
import { workbookReviewTarget, type WorkbookReviewTarget } from '../../views/workbook-review-values.ts';
import { attemptBinding, instant, oneOf, reviewObject, reviewRevision, text, versionRef } from './fields.ts';

const verdicts = ['correct', 'partial', 'incorrect', 'pending'] as const;
function score(value: unknown) {
  const { earned, maximum } = reviewObject(value);
  if (typeof earned !== 'number' || typeof maximum !== 'number' || !Number.isFinite(earned) ||
      !Number.isFinite(maximum) || earned < 0 || maximum <= 0 || earned > maximum) throw new Error('评估分数无效。');
  return { earned, maximum };
}

function priorAssessment(value: unknown, target: WorkbookReviewTarget) {
  const row = reviewObject(value);
  return {
    attemptRef: attemptBinding(row.attemptRef, target),
    source: oneOf(row.source, ['feedback', 'rubric', 'formal'], '原判来源'),
    verdict: oneOf(row.verdict, [...verdicts, 'unanswered', 'self-check'], '原判结果'),
    feedback: row.feedback === '' ? '' : text(row.feedback, '原判反馈', 128_000),
    ...(row.score === undefined ? {} : { score: score(row.score) }),
    ...(row.assessmentId === undefined ? {} : { assessmentId: derivationId(text(row.assessmentId, '原判标识', 26)) }),
    ...(row.releaseRef === undefined ? {} : { releaseRef: versionRef(row.releaseRef) }),
  };
}

function workbookAppealScoring(row: Record<string, unknown>) {
  return {
    verdict: oneOf(row.verdict, verdicts, '复核判分'),
    ...(row.score === undefined ? {} : { score: score(row.score) }),
    resolvedAt: instant(row.resolvedAt),
  };
}

function workbookAppealResolution(value: unknown) {
  const row = reviewObject(value);
  return {
    ...workbookAppealScoring(row),
    outcome: oneOf(row.outcome, ['upheld', 'partially_upheld', 'overturned'], '复核结论'),
    rationale: text(row.rationale, '复核说明', 16_000),
    model: text(row.model, '复核方法', 300),
  };
}

function appealRecord(value: unknown, target: WorkbookReviewTarget) {
  const row = reviewObject(value);
  const attemptRef = attemptBinding(row.attemptRef, target);
  const priorAssessmentSnapshot = priorAssessment(row.priorAssessmentSnapshot, target);
  if (priorAssessmentSnapshot.attemptRef.rev !== attemptRef.rev) throw new Error('原判与作答版本不符。');
  const entry = { attemptRef, reason: text(row.reason, '申诉理由', 2000), submittedAt: instant(row.submittedAt), priorAssessmentSnapshot };
  if (row.status === 'pending' && row.resolution === undefined) return { ...entry, status: 'pending' as const };
  if (row.status !== 'resolved') throw new Error('申诉状态无效。');
  const resolution = workbookAppealResolution(row.resolution);
  if (resolution.verdict === 'pending' || resolution.resolvedAt < entry.submittedAt) throw new Error('复核结论无效。');
  return { ...entry, status: 'resolved' as const, resolution };
}

export function workbookGradeAppeal(value: unknown) {
  const row = reviewObject(value);
  const target = workbookReviewTarget(row);
  if (!Array.isArray(row.history)) throw new Error('申诉历史无效。');
  return { ...target, ...appealRecord(row, target), history: row.history.map(entry => appealRecord(entry, target)) };
}

export function workbookAppealGrade(value: unknown) {
  const row = reviewObject(value);
  const target = workbookReviewTarget(row);
  const resolution = workbookAppealScoring(row);
  const basis = parseManifest(row.basis);
  if (resolution.verdict === 'pending' || !['storage', 'teaching'].includes(basis.purpose) ||
      !basis.inputs.length || basis.inputs.some(witness => witness.kind !== 'fact'))
    throw new Error('改判依据无效。');
  return { ...target, attemptRev: reviewRevision(row.attemptRev), verdict: resolution.verdict,
    resolvedAt: resolution.resolvedAt, ...(resolution.score ? { score: resolution.score } : {}), basis };
}
