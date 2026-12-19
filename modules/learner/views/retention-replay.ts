import type { Tick } from '@mangekyo/kernel';
import { eventKcOutcome, eventSourceKey, type KcOutcome } from './evidence-refs.ts';
import {
  independentRetentionEvidence, retentionBucketId,
  type reconcileRetention, type RetentionEstimate, type RetentionForecast, type RetentionObservation,
} from './retention.ts';

type ReconciliationStatus = ReturnType<typeof reconcileRetention>['status'];
type Score = { probability: number | null; expected?: 'correct' | 'incorrect' };
type ReplayCase = {
  forecastId: string;
  observationId: string;
  exposure: RetentionObservation['exposure']['kind'] | null;
  observed: RetentionObservation['result'] | null;
  recorded: { method: RetentionForecast['method']; estimate: RetentionEstimate; status: ReconciliationStatus };
  shadow: { method?: RetentionForecast['method']; estimate: RetentionEstimate; status: ReconciliationStatus };
  baseline: Score;
};

function forecastScore(estimate: RetentionEstimate): Score {
  if (estimate.kind === 'unknown') return { probability: null };
  if (estimate.kind === 'categorical') return { probability: null, expected: estimate.expected };
  const { probability } = estimate;
  if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
    throw new Error('Invalid frozen retention probability');
  }
  return { probability, expected: probability >= 0.5 ? 'correct' : 'incorrect' };
}

export function retentionBaseline({ input }: RetentionForecast): Score {
  const kcId = input.target.dimensions?.kcId ?? retentionBucketId(input);
  const evidence = new Map<string, { key: string; outcome: KcOutcome; occurredMs: number }>();
  const ambiguous = new Set<string>();
  for (const event of independentRetentionEvidence(input)) {
    const key = eventSourceKey(event);
    const outcome = eventKcOutcome(event, kcId);
    const occurredMs = Date.parse(event.occurred_at);
    const prior = evidence.get(key);
    if (!prior) evidence.set(key, { key, outcome, occurredMs });
    else if (prior.outcome !== outcome || prior.occurredMs !== occurredMs) ambiguous.add(key);
  }
  const recent = [...evidence.values()]
    .filter(event => !ambiguous.has(event.key))
    .sort((a, b) => (b.occurredMs - a.occurredMs) || a.key.localeCompare(b.key))
    .slice(0, 10);
  if (!recent.length) return { probability: null };
  const probability = recent.filter(o => o.outcome === 'correct').length / recent.length;
  return { probability, expected: probability >= 0.5 ? 'correct' : 'incorrect' };
}

export const independentOutcome = (status: string) =>
  status === 'matched' || status === 'missed' || status === 'observed';

export const isReplayObservationId = (id: unknown): id is string => typeof id === 'string' && id.trim().length > 0;

const independentEligible = (row: ReplayCase, status: string = row.recorded.status) =>
  independentOutcome(status) && row.exposure === 'independent' &&
  (row.observed === 'correct' || row.observed === 'incorrect');

// Published reports omit observation timestamps. In that case keep the first eligible row in report order.
export function selectReplayCases<T extends ReplayCase>(cases: readonly T[], compare?: (a: T, b: T) => number) {
  const observed = new Map<string, ReplayCase['observed']>();
  const conflicts = new Set<string>();
  const identified = cases.filter(row => isReplayObservationId(row.observationId));
  // 同一预测的重复行也可能互相矛盾，必须在按预测选取之前检查所有后测。
  for (const row of identified) {
    const id = row.observationId.trim();
    if (!observed.has(id)) observed.set(id, row.observed);
    else if (observed.get(id) !== row.observed) conflicts.add(id);
  }
  const selected = new Map<string, T>();
  const eligible = (row: T) => independentEligible(row, String(row.recorded.status));
  for (const row of identified) {
    if (conflicts.has(row.observationId.trim())) continue;
    const prior = selected.get(row.forecastId);
    const order = prior && compare ? compare(row, prior) : 0;
    if (!prior || order < 0 || (order === 0 && !eligible(prior) && eligible(row))) selected.set(row.forecastId, row);
  }
  return [...selected.values()];
}

const validProbability = (value: number | null): value is number =>
  value !== null && Number.isFinite(value) && value >= 0 && value <= 1;

type OrderedOutcome = {
  observation: { submittedAt: string; admittedAt: Tick; submission: { id: string } };
  status: ReconciliationStatus;
};

export function compareRetentionObservations(a: OrderedOutcome, b: OrderedOutcome) {
  const tickA = BigInt(a.observation.admittedAt);
  const tickB = BigInt(b.observation.admittedAt);
  return Number(independentOutcome(b.status)) - Number(independentOutcome(a.status)) ||
    Date.parse(a.observation.submittedAt) - Date.parse(b.observation.submittedAt) ||
    (tickA < tickB ? -1 : tickA > tickB ? 1 : 0) ||
    a.observation.submission.id.localeCompare(b.observation.submission.id);
}

function summarize(cases: readonly ReplayCase[], method: 'recorded' | 'shadow' | 'baseline') {
  const bins = Array.from({ length: 10 }, (_, i) => ({
    from: i / 10, through: (i + 1) / 10, count: 0, positives: 0, sum: 0,
    intervalCount: 0, lowSum: 0, highSum: 0,
  }));
  let eligible = 0;
  let classified = 0;
  let matched = 0;
  let scored = 0;
  let squaredError = 0;
  let totalLogLoss = 0;
  let contaminated = 0;
  let missingIndependent = 0;

  for (const row of cases) {
    if (!independentEligible(row)) {
      if (row.recorded.status === 'contaminated') contaminated++;
      else missingIndependent++;
      continue;
    }
    eligible++;
    if (method === 'shadow' && !independentOutcome(row.shadow.status)) continue;
    const score = method === 'baseline' ? row.baseline : forecastScore(row[method].estimate);
    if (score.expected !== undefined) {
      classified++;
      if (score.expected === row.observed) matched++;
    }
    const p = score.probability;
    if (p === null) continue;
    const actual = row.observed === 'correct' ? 1 : 0;
    const bin = bins[Math.min(9, Math.floor(p * 10))]!;
    bin.count++;
    bin.positives += actual;
    bin.sum += p;
    if (method !== 'baseline') {
      const estimate = row[method].estimate;
      if (estimate.kind === 'probabilistic' && estimate.interval.length === 2) {
        const [low, high] = estimate.interval;
        if (Number.isFinite(low) && Number.isFinite(high) && low >= 0 && high <= 1 && low <= high) {
          bin.intervalCount++;
          bin.lowSum += low;
          bin.highSum += high;
        }
      }
    }
    scored++;
    squaredError += (p - actual) ** 2;
    const clampedP = Math.min(1 - 1e-12, Math.max(1e-12, p));
    totalLogLoss += -(actual * Math.log(clampedP) + (1 - actual) * Math.log(1 - clampedP));
  }

  let intervalTotal = 0;
  let intervalCovered = 0;
  for (const b of bins) {
    if (b.intervalCount === 0 || b.count === 0) continue;
    intervalTotal += b.intervalCount;
    const obsRate = b.positives / b.count;
    const tol = 1.96 * Math.sqrt(Math.max(obsRate * (1 - obsRate), 0.25 / b.count) / b.count);
    if (obsRate >= b.lowSum / b.intervalCount - tol && obsRate <= b.highSum / b.intervalCount + tol) {
      intervalCovered += b.intervalCount;
    }
  }
  const missed = classified - matched;
  return {
    eligible, classified, matched, missed, scored, contaminated, missingIndependent,
    missingPrediction: eligible - classified,
    coverage: eligible ? classified / eligible : null,
    probabilityCoverage: eligible ? scored / eligible : null,
    classificationError: classified ? missed / classified : null,
    brier: scored ? squaredError / scored : null,
    logLoss: scored ? totalLogLoss / scored : null,
    intervalCoverage: intervalTotal ? intervalCovered / intervalTotal : null,
    calibrationError: scored ? bins.reduce((total, b) => total + Math.abs(b.positives - b.sum), 0) / scored : null,
    bins: bins.map(b => ({
      from: b.from, through: b.through, count: b.count,
      meanPredicted: b.count ? b.sum / b.count : null,
      observedRate: b.count ? b.positives / b.count : null,
      absoluteError: b.count ? Math.abs(b.positives - b.sum) / b.count : null,
    })),
  };
}

function pairedBrierGainSE(rows: readonly ReplayCase[]) {
  if (rows.length < 2) return null;
  // 对每个相同后测取损失差，保留配对协方差。只归档均值标准误，不复制逐题预测。
  let mean = 0;
  let sumSquares = 0;
  for (const [index, row] of rows.entries()) {
    const y = row.observed === 'correct' ? 1 : 0;
    const recorded = forecastScore(row.recorded.estimate).probability!;
    const shadow = forecastScore(row.shadow.estimate).probability!;
    const gain = (recorded - y) ** 2 - (shadow - y) ** 2;
    const delta = gain - mean;
    mean += delta / (index + 1);
    sumSquares += delta * (gain - mean);
  }
  return Math.sqrt(sumSquares / (rows.length - 1) / rows.length);
}

export function summarizeRetentionReplay(input: readonly ReplayCase[]) {
  // 不同冻结预测也可能共用同一道后测。先按线上可评分性选一次，选择过程不读候选得分。
  const outcomes = new Map<string, ReplayCase>();
  for (const row of selectReplayCases(input)) {
    const key = independentEligible(row) ? `outcome:${row.observationId.trim()}` : `forecast:${row.forecastId}`;
    const prior = outcomes.get(key);
    if (!prior || (prior.recorded.estimate.kind !== 'probabilistic' &&
        row.recorded.estimate.kind === 'probabilistic')) {
      outcomes.set(key, row);
    }
  }
  const cases = [...outcomes.values()];
  const byMethod = Map.groupBy(cases, row => `${row.recorded.method.id}@${row.recorded.method.version}`);
  const recorded = summarize(cases, 'recorded');
  const pairedCases = cases.filter(row => independentEligible(row) && independentOutcome(row.shadow.status) &&
    validProbability(forecastScore(row.recorded.estimate).probability) &&
    validProbability(forecastScore(row.shadow.estimate).probability));
  const commonCases = pairedCases.filter(row => validProbability(row.baseline.probability));
  const summarizeSet = (rows: readonly ReplayCase[]) => ({
    recorded: summarize(rows, 'recorded'), shadow: summarize(rows, 'shadow'), baseline: summarize(rows, 'baseline'),
  });
  const shadowMethods = [...new Map(
    cases.map(r => r.shadow.method).filter((m): m is RetentionForecast['method'] => m !== undefined)
      .map(m => [`${m.id}@${m.version}`, m] as const),
  ).values()];
  const shadowMethod = shadowMethods.length === 1 ? `${shadowMethods[0]!.id}@${shadowMethods[0]!.version}` : undefined;
  return {
    state: cases.length === 0 ? 'empty' as const : recorded.eligible === 0 ? 'awaiting-independent' as const : 'ready' as const,
    forecasts: cases.length,
    ...(shadowMethod !== undefined ? { shadowMethod } : {}),
    ...(shadowMethods.length > 0 ? { shadowMethods } : {}),
    observations: {
      independent: cases.filter(r => r.exposure === 'independent').length,
      exposed: cases.filter(r => r.exposure === 'exposed').length,
      unknown: cases.filter(r => r.exposure === 'unknown').length,
      unobserved: cases.filter(r => r.exposure === null).length,
    },
    recorded, shadow: summarize(cases, 'shadow'), baseline: summarize(cases, 'baseline'),
    paired: {
      ...summarizeSet(pairedCases), baselineCommon: summarizeSet(commonCases),
      distinctObservationCount: new Set(pairedCases.map(row => row.observationId.trim())).size,
      brierGainSE: pairedBrierGainSE(pairedCases),
    },
    recordedByMethod: [...byMethod.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([, rows]) => ({ method: rows[0]!.recorded.method, ...summarize(rows, 'recorded') })),
  };
}
