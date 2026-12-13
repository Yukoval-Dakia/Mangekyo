import type appealFact from '../facts/workbook-grade-appeal.ts';

type Appeal = ReturnType<typeof appealFact.schema.parse>;
export type PriorWorkbookAssessment = Appeal['priorAssessmentSnapshot'];
export type WorkbookAppealResolution = Extract<Appeal, { status: 'resolved' }>['resolution'];

export function resolveAppealEvaluation(
  prior: PriorWorkbookAssessment,
  evaluation: {
    readonly verdict: Exclude<WorkbookAppealResolution['verdict'], 'pending'>;
    readonly score?: WorkbookAppealResolution['score'];
    readonly feedback: string;
    readonly model: string;
  },
  resolvedAt: string,
): WorkbookAppealResolution {
  const sameVerdict = prior.verdict === evaluation.verdict;
  const sameScore = prior.score === undefined ||
    (prior.score.earned === evaluation.score?.earned && prior.score.maximum === evaluation.score?.maximum);
  const outcome = sameVerdict && sameScore ? 'upheld'
    : sameVerdict || evaluation.verdict === 'partial' ? 'partially_upheld' : 'overturned';
  const explanation = outcome === 'upheld' ? '独立复核与原判一致。'
    : outcome === 'partially_upheld' ? '独立复核调整了部分得分或判定。' : '独立复核得出不同判定。';
  return {
    outcome,
    verdict: evaluation.verdict,
    rationale: explanation + evaluation.feedback,
    model: evaluation.model,
    resolvedAt,
    ...(evaluation.score ? { score: evaluation.score } : {}),
  };
}
