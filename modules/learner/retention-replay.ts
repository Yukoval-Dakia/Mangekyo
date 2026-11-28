import type { DerivationId, Tick } from '@mangekyo/kernel';
import { eventKcOutcome, eventSourceKey, type KcOutcome } from './evidence-refs.ts';
import {
  evaluateFrozenRetention, reconcileRetention, independentRetentionEvidence, retentionBucketId,
  type RetentionEstimate, type RetentionForecast, type RetentionObservation,
} from './retention.ts';

type ReconciliationStatus = ReturnType<typeof reconcileRetention>['status'];
type Score = { probability: number | null; expected?: 'correct' | 'incorrect' };
type ReplayCase = {
  forecastId: string;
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
  if (!Number.isFinite(probability) || probability < 0 || probability > 1)
    throw new Error('Invalid frozen retention probability');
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
    else if (prior.outcome !== outcome || prior.occurredMs !== occurredMs)
      ambiguous.add(key);
  }
  const recent = [...evidence.values()].filter(event => !ambiguous.has(event.key))
    .sort((a, b) => (b.occurredMs - a.occurredMs) || a.key.localeCompare(b.key)).slice(0, 10);
  if (!recent.length) return { probability: null };
  const probability = recent.filter(o => o.outcome === 'correct').length / recent.length;
  return { probability, expected: probability >= 0.5 ? 'correct' : 'incorrect' };
}

function independentOutcome(status: ReconciliationStatus) {
  return status === 'matched' || status === 'missed' || status === 'observed';
}

function independentEligible(row: ReplayCase) {
  return independentOutcome(row.recorded.status) && row.exposure === 'independent' &&
    row.observed !== null && row.observed !== 'unknown';
}

function validProbability(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value >= 0 && value <= 1;
}

type OrderedOutcome = {
  observation: { submittedAt: string; admittedAt: Tick; submission: { id: string } };
  status: ReconciliationStatus;
};

export function compareRetentionObservations(a: OrderedOutcome, b: OrderedOutcome) {
  const tickA = BigInt(a.observation.admittedAt), tickB = BigInt(b.observation.admittedAt);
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
  let eligible = 0, classified = 0, matched = 0, scored = 0, squaredError = 0, totalLogLoss = 0;
  let contaminated = 0, missingIndependent = 0;
  for (const row of cases) {
    const { observed, recorded } = row;
    if (!independentEligible(row)) {
      if (recorded.status === 'contaminated') contaminated++;
      else missingIndependent++;
      continue;
    }
    eligible++;
    const score = method === 'baseline' ? row.baseline : forecastScore(row[method].estimate);
    if (score.expected !== undefined) {
      classified++;
      if (score.expected === observed) matched++;
    }
    const p = score.probability;
    if (p === null) continue;
    const actual = observed === 'correct' ? 1 : 0;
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
  const missed = classified - matched;
  let intervalTotal = 0;
  let intervalCovered = 0;
  for (const b of bins) {
    if (b.intervalCount === 0 || b.count === 0) continue;
    intervalTotal += b.intervalCount;
    const meanLow = b.lowSum / b.intervalCount;
    const meanHigh = b.highSum / b.intervalCount;
    const obsRate = b.positives / b.count;
    const tol = 1.96 * Math.sqrt(Math.max(obsRate * (1 - obsRate), 0.25 / b.count) / b.count);
    if (obsRate >= meanLow - tol && obsRate <= meanHigh + tol) intervalCovered += b.intervalCount;
  }
  // Ten fixed bins, left-inclusive and right-exclusive except for p = 1.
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
    bins: bins.map(b => ({ from: b.from, through: b.through, count: b.count,
      meanPredicted: b.count ? b.sum / b.count : null, observedRate: b.count ? b.positives / b.count : null,
      absoluteError: b.count ? Math.abs(b.positives - b.sum) / b.count : null })),
  };
}

export function summarizeRetentionReplay(cases: readonly ReplayCase[]) {
  const byMethod = new Map<string, ReplayCase[]>();
  for (const row of cases) {
    const { id, version } = row.recorded.method;
    const key = id + '@' + version;
    const group = byMethod.get(key);
    if (group) group.push(row);
    else byMethod.set(key, [row]);
  }
  const recorded = summarize(cases, 'recorded');
  // Paired fair-comparison subsets: only rows where each side emits a valid
  // probability on the same independent sample enter the head-to-head metrics.
  const pairedCases = cases.filter(row => independentEligible(row) &&
    validProbability(forecastScore(row.recorded.estimate).probability) &&
    validProbability(forecastScore(row.shadow.estimate).probability));
  const commonCases = pairedCases.filter(row => validProbability(row.baseline.probability));
  const summarizeSet = (rows: readonly ReplayCase[]) => ({
    recorded: summarize(rows, 'recorded'),
    shadow: summarize(rows, 'shadow'),
    baseline: summarize(rows, 'baseline'),
  });
  const paired = { ...summarizeSet(pairedCases), baselineCommon: summarizeSet(commonCases) };
  const shadowMethods = [...new Map(
    cases
      .map(row => row.shadow.method)
      .filter((m): m is RetentionForecast['method'] => m !== undefined)
      .map(m => [`${m.id}@${m.version}`, m] as const),
  ).values()];
  const shadowMethod = shadowMethods.length === 1
    ? `${shadowMethods[0]!.id}@${shadowMethods[0]!.version}`
    : undefined;
  return {
    state: cases.length === 0 ? 'empty' as const : recorded.eligible === 0 ? 'awaiting-independent' as const : 'ready' as const,
    forecasts: cases.length,
    ...(shadowMethod !== undefined ? { shadowMethod } : {}),
    ...(shadowMethods.length > 0 ? { shadowMethods } : {}),
    observations: {
      independent: cases.filter(row => row.exposure === 'independent').length,
      exposed: cases.filter(row => row.exposure === 'exposed').length,
      unknown: cases.filter(row => row.exposure === 'unknown').length,
      unobserved: cases.filter(row => row.exposure === null).length,
    },
    recorded, shadow: summarize(cases, 'shadow'), baseline: summarize(cases, 'baseline'),
    paired,
    recordedByMethod: [...byMethod.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, rows]) => ({
      method: rows[0]!.recorded.method, ...summarize(rows, 'recorded'),
    })),
  };
}

export type RetentionHistoryEntry = {
  forecastId: DerivationId;
  effectiveTick: Tick;
  forecast: RetentionForecast;
  observation?: RetentionObservation;
  observations?: readonly RetentionObservation[];
};

function selectObservation(entry: RetentionHistoryEntry) {
  const { forecast, effectiveTick, observation } = entry;
  const candidates = entry.observations ?? (observation ? [observation] : []);
  const submissions = new Map<string, ReturnType<typeof reconcileRetention>>();
  for (const candidate of candidates) {
    if (BigInt(candidate.admittedAt) <= BigInt(effectiveTick))
      throw new Error('Observation predates the frozen forecast');
    const prior = submissions.get(candidate.submission.id);
    const outcome = reconcileRetention(forecast, candidate);
    if (prior && (prior.observation.submission.rev !== candidate.submission.rev || prior.status !== outcome.status ||
        prior.observation.result !== candidate.result || prior.observation.exposure.kind !== candidate.exposure.kind ||
        prior.observation.admittedAt !== candidate.admittedAt || prior.observation.submittedAt !== candidate.submittedAt))
      throw new Error('Conflicting revisions of a retention outcome');
    submissions.set(candidate.submission.id, outcome);
  }
  return [...submissions.values()].sort(compareRetentionObservations)[0];
}

// The host enumerates the complete authorized inventory of frozen forecasts and later reconciliations
// in one snapshot, pinning exact revisions. It owns revalidation and shadow candidate persistence.
export async function replayRetentionHistory(history: Iterable<RetentionHistoryEntry> | AsyncIterable<RetentionHistoryEntry>,
  method: Parameters<typeof evaluateFrozenRetention>[0], derive: Parameters<typeof evaluateFrozenRetention>[2]) {
  async function replay(entry: RetentionHistoryEntry) {
    const { forecastId, forecast, effectiveTick } = entry;
    if (BigInt(forecast.input.observedThrough) > BigInt(effectiveTick))
      throw new Error('Forecast evidence cutoff follows its effective tick');
    const outcome = selectObservation(entry);
    const alternate = await evaluateFrozenRetention(method, forecast.input, derive);
    const observation = outcome?.observation;
    return {
      forecastId, effectiveTick, observedThrough: forecast.input.observedThrough,
      observation: observation?.submission ?? null,
      exposure: observation?.exposure.kind ?? null,
      observed: observation?.result ?? null,
      recorded: { method: forecast.method, estimate: forecast.estimate, status: outcome?.status ?? 'awaiting-independent' as const },
      shadow: { method: alternate.method, estimate: alternate.estimate,
        status: observation ? reconcileRetention(alternate, observation).status : 'awaiting-independent' as const },
      baseline: retentionBaseline(forecast),
    };
  }
  const cases: Awaited<ReturnType<typeof replay>>[] = [];
  const visited = new Set<DerivationId>();
  let batch: RetentionHistoryEntry[] = [];
  async function flush() {
    const results = await Promise.allSettled(batch.map(replay));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      cases.push(result.value);
    }
    batch = [];
  }
  for await (const entry of history) {
    if (visited.has(entry.forecastId)) throw new Error('Duplicate forecast in replay inventory');
    visited.add(entry.forecastId);
    batch.push(entry);
    if (batch.length === 4) await flush();
  }
  await flush();
  return { kind: 'frozen-input-replay' as const, method: { id: method.id, version: method.version }, cases,
    ...summarizeRetentionReplay(cases) };
}
