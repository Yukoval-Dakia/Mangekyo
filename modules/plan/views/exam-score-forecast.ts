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
const unknown = (reason: UnknownReason, detail: string, coverageRatio: number | null = null) =>
  ({ kind: 'unknown' as const, reason, detail, coverageRatio });
const probability = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1;

export function estimateCalibratedExamScoreInterval({ exam, mastery, calibration }: ExamScoreForecastInput) {
  const maximum = exam.maximumScore ?? 100;
  const weights = exam.weights.filter(row => row.weight > 0);
  if (!exam.scope.length || !weights.length || !Number.isFinite(maximum) || maximum <= 0 ||
      new Set(exam.scope.map(row => row.topic)).size !== exam.scope.length ||
      new Set(exam.weights.map(row => row.topic)).size !== exam.weights.length ||
      exam.weights.some(row => !exam.scope.some(scope => scope.topic === row.topic) || !probability(row.weight / 100)) ||
      !exam.scope.every(scope => exam.weights.some(row => row.topic === scope.topic)) ||
      Math.abs(weights.reduce((sum, row) => sum + row.weight, 0) - 100) > 1e-8)
    return unknown('missing_exam_weights', '缺少完整考试范围或合计为 100% 的考试权重。');

  const scopeByTopic = new Map(exam.scope.map(row => [row.topic, row.conceptIds]));
  const conceptWeights = new Map<string, number>();
  let unresolvedTopics = 0;
  for (const { topic, weight } of weights) {
    const ids = new Set(scopeByTopic.get(topic));
    if (!ids.size) unresolvedTopics++;
    for (const id of ids) conceptWeights.set(id, (conceptWeights.get(id) ?? 0) + weight / 100 / ids.size);
  }
  const concepts = new Map(mastery.filter(row => conceptWeights.has(row.conceptId) &&
    probability(row.mean) && probability(row.uncertainty) &&
    Number.isSafeInteger(row.independentAttemptCount) && row.independentAttemptCount > 0 &&
    (!row.attemptIds || row.attemptIds.length > 0)).map(row => [row.conceptId, row]));
  // 宿主逐主题定位目标。未能唯一定位的主题仍占一个未测目标，不能从分母消失。
  const targetCount = conceptWeights.size + unresolvedTopics;
  const coverageRatio = concepts.size / targetCount;
  const attemptIds = new Set<string>();
  let attemptCount = 0;
  for (const row of concepts.values()) {
    if (row.attemptIds) for (const id of row.attemptIds) attemptIds.add(id);
    else attemptCount += row.independentAttemptCount;
  }
  attemptCount += attemptIds.size;
  if (attemptCount < 3) return unknown('cold_start', '加权考试范围内至少需要 3 次有记录的独立作答。', coverageRatio);
  if (concepts.size < targetCount) return unknown('insufficient_scope_coverage',
    `考试范围内仅 ${concepts.size}/${targetCount} 个目标有独立证据，暂不估分。`, coverageRatio);

  const forecasts = new Set<string>(), observations = new Set<string>(), errors: number[] = [];
  for (const row of calibration) {
    if (!concepts.has(row.conceptId) || !probability(row.predicted) || !probability(row.observed) ||
        !row.forecastId || !row.observationId || forecasts.has(row.forecastId) || observations.has(row.observationId)) continue;
    forecasts.add(row.forecastId);
    observations.add(row.observationId);
    errors.push(Math.abs(row.predicted - row.observed));
  }
  if (errors.length < 2) return unknown('uncalibrated_predictions',
    '考试范围内至少需要 2 条已由独立作答对账的适用预测。', coverageRatio);

  const calibrationMae = errors.reduce((sum, error) => sum + error, 0) / errors.length;
  // uncertainty 是概念后验标准差。同一概念合并权重，跨概念按独立近似传播方差。
  let center = 0;
  let posteriorVariance = 0;
  for (const [id, weight] of conceptWeights) {
    const row = concepts.get(id)!;
    center += weight * row.mean;
    posteriorVariance += (weight * row.uncertainty) ** 2;
  }
  const radius = Math.sqrt(posteriorVariance) + calibrationMae;
  return {
    kind: 'interval' as const, examTitle: exam.title,
    low: Math.max(0, Math.floor((center - radius) * maximum)),
    high: Math.min(maximum, Math.ceil((center + radius) * maximum)),
    maximum, posteriorVariance, calibrationSampleCount: errors.length, calibrationMae, coverageRatio,
    basisSummary: `${attemptCount} 次独立作答，覆盖 ${concepts.size}/${targetCount} 个目标，${errors.length} 条独立后测对账。`,
    disclaimer: '按概念独立近似，以一个后验标准差加题目级平均绝对误差估算区间。实际考试覆盖率尚未验证。',
  };
}
