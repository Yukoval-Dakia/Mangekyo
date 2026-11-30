export type ExamScoreForecastInput = {
  exam: {
    title: string;
    maximumScore?: number;
    scope: readonly { topic: string; conceptIds: readonly string[] }[];
    weights: readonly { topic: string; weight: number }[];
  };
  mastery: readonly { conceptId: string; mean: number; uncertainty: number; independentAttemptCount: number; attemptIds?: readonly string[] }[];
  calibration: readonly { forecastId: string; observationId: string; conceptId: string; predicted: number; observed: number }[];
};

type UnknownReason = 'cold_start' | 'missing_exam_weights' | 'uncalibrated_predictions' | 'insufficient_scope_coverage';
const unknown = (reason: UnknownReason, detail: string) => ({ kind: 'unknown' as const, reason, detail });
const probability = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1;

export function estimateCalibratedExamScoreInterval({ exam, mastery, calibration }: ExamScoreForecastInput) {
  const maximum = exam.maximumScore ?? 100;
  const weights = exam.weights.filter(row => row.weight > 0);
  if (!exam.scope.length || !weights.length || !Number.isFinite(maximum) || maximum <= 0 ||
      new Set(exam.weights.map(row => row.topic)).size !== exam.weights.length ||
      exam.weights.some(row => !exam.scope.some(scope => scope.topic === row.topic) || !probability(row.weight / 100)) ||
      !exam.scope.every(scope => exam.weights.some(row => row.topic === scope.topic)) ||
      Math.abs(weights.reduce((sum, row) => sum + row.weight, 0) - 100) > 1e-8)
    return unknown('missing_exam_weights', '缺少完整考试范围或合计为 100% 的考试权重。');

  const scopeByTopic = new Map(exam.scope.map(row => [row.topic, row.conceptIds]));
  const posteriors = new Map(mastery.filter(row => probability(row.mean) && probability(row.uncertainty) &&
    Number.isSafeInteger(row.independentAttemptCount) && row.independentAttemptCount > 0).map(row => [row.conceptId, row]));
  const topics = weights.map(row => {
    const ids = [...new Set(scopeByTopic.get(row.topic))];
    return { weight: row.weight / 100, total: ids.length, covered: ids.flatMap(id => posteriors.get(id) ?? []) };
  });
  const concepts = new Map(topics.flatMap(topic => topic.covered.map(row => [row.conceptId, row] as const)));
  const attemptIds = new Set<string>();
  let attemptCount = 0;
  for (const row of concepts.values()) {
    if (row.attemptIds) for (const id of row.attemptIds) attemptIds.add(id);
    else attemptCount += row.independentAttemptCount;
  }
  attemptCount += attemptIds.size;
  if (attemptCount < 3) return unknown('cold_start', '加权考试范围内至少需要 3 次有记录的独立作答。');

  const coverageRatio = topics.reduce((sum, topic) => sum + topic.weight * topic.covered.length / Math.max(1, topic.total), 0);
  if (coverageRatio < 1 - 1e-8) return unknown('insufficient_scope_coverage', '部分加权范围无法对应到有适用独立证据的知识点。');

  const forecasts = new Set<string>(), observations = new Set<string>(), errors: number[] = [];
  for (const row of calibration) {
    if (!concepts.has(row.conceptId) || !probability(row.predicted) || !probability(row.observed) ||
        !row.forecastId || !row.observationId || forecasts.has(row.forecastId) || observations.has(row.observationId)) continue;
    forecasts.add(row.forecastId);
    observations.add(row.observationId);
    errors.push(Math.abs(row.predicted - row.observed));
  }
  if (errors.length < 2) return unknown('uncalibrated_predictions', '考试范围内至少需要 2 条已由独立作答对账的适用预测。');

  const calibrationMae = errors.reduce((sum, error) => sum + error, 0) / errors.length;
  const center = topics.reduce((sum, topic) =>
    sum + topic.weight * topic.covered.reduce((total, row) => total + row.mean, 0) / topic.total, 0);
  const uncertainty = topics.reduce((sum, topic) =>
    sum + topic.weight * topic.covered.reduce((total, row) => total + row.uncertainty, 0) / topic.total, 0);
  // Widen using item-level residuals and the weighted posterior standard deviations.
  // The nominal level describes the normal approximation, not observed exam coverage.
  const radius = 1.645 * uncertainty + calibrationMae;
  return {
    kind: 'interval' as const, examTitle: exam.title,
    low: Math.max(0, Math.floor((center - radius) * maximum)),
    high: Math.min(maximum, Math.ceil((center + radius) * maximum)),
    maximum, confidenceLevel: 0.9, calibrationSampleCount: errors.length, calibrationMae, coverageRatio: 1,
    basisSummary: `${attemptCount} 次独立作答，覆盖全部加权考试范围。校准依据为 ${errors.length} 条独立后测对账。`,
    disclaimer: '区间基于当前证据与题目级校准，实际考试覆盖率尚未验证。',
  };
}

export type ExamScoreForecast = ReturnType<typeof estimateCalibratedExamScoreInterval>;
