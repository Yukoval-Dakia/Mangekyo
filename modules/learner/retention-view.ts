import type { EvidenceEventV1, FactSnapshot, Outcome, Tick } from '@mangekyo/kernel';
import { reconcileRetention, type RetentionForecast, type RetentionInput, type RetentionObservation, type RetentionTarget } from './retention.ts';
import { compareRetentionObservations, retentionBaseline, summarizeRetentionReplay } from './retention-replay.ts';

export type FlashCheckPriority = 'high-confidence-error' | 'lucky-guess-check' | 'threshold-crossing';

type FlashCheckSignal =
  | { priority: 'high-confidence-error' | 'lucky-guess-check'; submission?: RetentionObservation['submission'] }
  | { priority: 'threshold-crossing' };

export function nearFlashCrossing(crossing: string, now: number) {
  const remaining = Date.parse(crossing) - now;
  return remaining > 0 && remaining <= 86_400_000;
}

function matchingCutoff(input: RetentionInput) {
  const slice = input.canonicalEvidence;
  return !slice || (slice.clock_watermark === input.observedThrough &&
    Date.parse(slice.as_of_at) === Date.parse(input.window.requestedAt));
}

function confidenceSignal(input: RetentionInput, submission?: RetentionObservation['submission']): FlashCheckSignal | undefined {
  const slice = input.canonicalEvidence;
  const cutoff = Date.parse(input.window.requestedAt);
  const key = (id: string, rev: number) => JSON.stringify([id, rev]);
  const omitted = new Set(slice?.omissions?.map(({ ref }) => key(ref.id, ref.rev)));
  const same = new Map<string, EvidenceEventV1 | null>();
  for (const event of slice?.events ?? []) {
    if (event.item_novelty !== 'same' || 'exam_pacing' in event || 'exam_pacing_item' in event) continue;
    const id = key(event.ref, event.rev);
    same.set(id, same.has(id) ? null : event);
  }
  let luckyGuess: FlashCheckSignal | undefined;
  for (const row of input.observations) {
    if (submission && (submission.id !== row.submission.id || submission.rev !== row.submission.rev)) continue;
    if (row.result === 'unknown' || (row.novelty ?? 'same-item') !== 'same-item' ||
        BigInt(row.admittedAt) > BigInt(input.observedThrough)) continue;
    const time = Date.parse(row.submittedAt), id = key(row.submission.id, row.submission.rev);
    if (!(time <= cutoff) || omitted.has(id)) continue;
    const event = same.get(id);
    const confidence = row.confidence;
    if (confidence === undefined || (slice && !(event?.outcome === row.result &&
        Date.parse(event.occurred_at) === time && event.confidence === confidence))) continue;
    if (row.result === 'incorrect' && confidence >= 0.8 && confidence <= 1) {
      return { priority: 'high-confidence-error', submission: row.submission };
    }
    if (input.target.condition === 'same-item' && row.result === 'correct' && row.exposure.kind === 'independent' &&
        event?.help_level === 'independent' && confidence >= 0 && confidence <= 0.35) {
      luckyGuess = { priority: 'lucky-guess-check', submission: row.submission };
    }
  }
  return luckyGuess;
}

/** Read flash priority signal from cognition@6.1 anomalies + nearFlashCrossing. */
export function flashCheckSignal(forecast: RetentionForecast, asOf?: string): FlashCheckSignal | undefined {
  const { input, estimate } = forecast;
  const cutoff = Date.parse(input.window.requestedAt);
  const now = asOf === undefined ? cutoff : Date.parse(asOf);
  if (!(cutoff <= now) || !matchingCutoff(input)) return;
  const anomalies = estimate.kind === 'probabilistic' || estimate.kind === 'unknown' ? estimate.anomalies : undefined;
  const matchObs = (refs?: readonly { readonly ref: string; readonly rev: number }[]) =>
    refs?.map(r => input.observations.find(o => o.submission.id === r.ref && o.submission.rev === r.rev)?.submission).find(Boolean);
  if (anomalies?.length && input.canonicalEvidence && input.target.condition === 'same-item') {
    const hc = anomalies.find(a => a.type === 'high-confidence-error');
    if (hc) {
      const sub = matchObs(hc.evidence_refs);
      if (sub) return { priority: 'high-confidence-error', submission: sub };
    }
    const lg = anomalies.find(a => a.type === 'lucky-guess-check');
    if (lg) {
      const sub = matchObs(lg.evidence_refs);
      if (sub) return { priority: 'lucky-guess-check', submission: sub };
    }
  }
  const direct = input.canonicalEvidence ? confidenceSignal(input) : undefined;
  if (direct) return direct;
  if (asOf === undefined || estimate.kind !== 'probabilistic' || !estimate.crossingAt ||
      !(Date.parse(estimate.asOfAt ?? '') <= now && Date.parse(estimate.crossingAt) <= Date.parse(input.window.through))) return;
  return nearFlashCrossing(estimate.crossingAt, now) ? { priority: 'threshold-crossing' } : undefined;
}

export function flashCheckPriority(forecast: RetentionForecast, asOf?: string): FlashCheckPriority | undefined {
  return flashCheckSignal(forecast, asOf)?.priority;
}

export function submissionConfidencePriority(input: RetentionInput, submission: RetentionObservation['submission']) {
  if (input.target.condition !== 'same-item' || !input.canonicalEvidence || !matchingCutoff(input)) return;
  return confidenceSignal(input, submission)?.priority;
}

export type RetentionReconciliation = ReturnType<typeof reconcileRetention> & { forecastId: string; observedThrough: Tick };
type RetentionSelection = {
  id: string;
  key: string;
  effectiveTick: Tick;
  value: Outcome<RetentionForecast | RetentionReconciliation>;
};
type FrozenForecast = { id: string; value: RetentionForecast };
type RetentionFacts = { papers: readonly FactSnapshot[]; submissions: readonly FactSnapshot[] };

/** Project a teaching summary from source facts the caller has already opened. */
export function projectRetentionRead<Evidence>(row: RetentionSelection, forecast: FrozenForecast, facts: RetentionFacts,
  href: string, evidenceOf: (fact: FactSnapshot, itemId: string) => Evidence) {
  if (row.value.kind !== 'value') return;
  const { method, estimate, input } = forecast.value;
  const value = row.value.value;
  const { itemId, paper } = input.target;
  const matches = (ref: RetentionObservation['submission'], facts: readonly FactSnapshot[]) =>
    facts.find(fact => fact.ref.id === ref.id && fact.ref.rev === ref.rev);
  const source = matches(paper, facts.papers);
  if (!source) return;
  const observation = 'observation' in value ? value.observation : undefined;
  const submissions = facts.submissions.filter(fact => fact.ref.learner === source.ref.learner);
  const refs = [...input.observations.map(item => item.submission), ...(observation ? [observation.submission] : [])];
  if (refs.some(ref => !matches(ref, submissions))) return;
  // The frozen result and dispatch witness retain the full basis.
  const sources = new Set([source]);
  const forecastBasis = estimate.kind === 'categorical' ? estimate.basis : input.observations.at(-1)?.submission;
  const flash = 'estimate' in value ? flashCheckSignal(forecast.value) : undefined;
  const flashBasis = flash && 'submission' in flash ? flash.submission : undefined;
  for (const ref of [forecastBasis, observation?.submission, flashBasis]) {
    if (!ref) continue;
    const fact = matches(ref, submissions);
    if (!fact) return;
    sources.add(fact);
  }
  const evidence = [...sources].map(fact => evidenceOf(fact, itemId));
  const common = { id: row.id, key: row.key, state: 'current' as const, effectiveTick: row.effectiveTick,
    method: { id: method.id, version: method.version }, itemId,
    window: { requestedAt: input.window.requestedAt, through: input.window.through }, evidence, href };
  if ('status' in value && observation) return { ...common, kind: 'reconciliation' as const,
    forecastId: forecast.id, status: value.status,
    observation: { result: observation.result, exposure: observation.exposure.kind } };
  if ('estimate' in value) {
    const flag = flash ? { flash_check_priority: flash.priority } : {};
    if (estimate.kind === 'probabilistic') {
      return { ...common, ...flag, kind: 'forecast' as const,
        estimate: { kind: 'probabilistic' as const, probability: estimate.probability,
          interval: estimate.interval, uncertainty: estimate.uncertainty } };
    }
    return { ...common, ...flag, kind: 'forecast' as const,
      estimate: estimate.kind === 'unknown' ? { kind: 'unknown' as const, reason: estimate.reason }
        : { kind: 'categorical' as const, expected: estimate.expected } };
  }
  return undefined;
}

export function againstFrozenTarget(observation: RetentionObservation, target: RetentionTarget): RetentionObservation {
  return {
    ...observation,
    ...(target.condition === 'same-item' ? {} : { novelty: target.condition }),
    ...(target.dimensions ? { dimensions: target.dimensions } : {}),
  };
}

export function retentionComparisonCase<Pair extends { forecastId: string }>(pair: Pair, recorded: RetentionForecast,
  alternate: RetentionForecast, outcome: RetentionReconciliation) {
  const { observation } = outcome;
  return {
    ...pair, forecastWatermark: recorded.input.observedThrough, observationWatermark: outcome.observedThrough,
    observation: { admittedAt: observation.admittedAt, submittedAt: observation.submittedAt, submission: { id: observation.submission.id } },
    exposure: observation.exposure.kind, observed: observation.result,
    recorded: { method: recorded.method, estimate: recorded.estimate, status: outcome.status },
    shadow: { estimate: alternate.estimate, status: reconcileRetention(alternate, outcome.observation).status },
    baseline: retentionBaseline(recorded),
  };
}

export function retentionComparisonReport<T extends ReturnType<typeof retentionComparisonCase>>(
  method: RetentionForecast['method'],
  cases: readonly T[],
  hardGates?: { readonly tristateMislabelCount: number; readonly assistedContaminationCount: number; readonly f37DriftCount: number },
) {
  const selected = new Map<string, T>();
  for (const row of cases) {
    const prior = selected.get(row.forecastId);
    if (!prior || compareRetentionObservations({ observation: row.observation, status: row.recorded.status },
      { observation: prior.observation, status: prior.recorded.status }) < 0) selected.set(row.forecastId, row);
  }
  return {
    kind: 'prospective-replay', method: { id: method.id, version: method.version },
    cases: cases.map(({ observation: _observation, ...row }) => row),
    ...(hardGates ? { hardGates } : {}),
    ...summarizeRetentionReplay([...selected.values()]),
  };
}

/** Classify a frozen prediction only while its posttest observation window is open. */
export function classifyFrozenCrossing(forecast: RetentionForecast, opensAt: string, effectiveTick: Tick,
  now: number, horizonEnd: number) {
  const { input, estimate } = forecast;
  const start = Date.parse(opensAt);
  const end = Date.parse(input.window.through);
  if (!(start <= now && now < end) || BigInt(input.observedThrough) > BigInt(effectiveTick) ||
      estimate.kind !== 'probabilistic' || estimate.asOfAt !== opensAt || !estimate.crossingAt) return;
  const crossing = Date.parse(estimate.crossingAt);
  if (!(start <= crossing && crossing <= end)) return;
  return { at: new Date(crossing).toISOString(), asOf: opensAt, inHorizon: now < crossing && crossing <= horizonEnd };
}

export function projectForgettingRisks<Risk extends { crossing_at: string; forecast_id: string }>(
  risks: Risk[], classified: number, candidates: number, asOf: string, end: number, watermark: Tick,
) {
  return {
    scope: 'active_frozen_workbook_forecasts',
    state: !classified ? 'unknown' : classified === candidates ? 'complete' : 'partial',
    as_of_at: asOf, through: new Date(end).toISOString(), clock_watermark: watermark,
    risks: risks.map(risk => nearFlashCrossing(risk.crossing_at, Date.parse(asOf))
      ? { ...risk, flash_check_priority: 'threshold-crossing' as const } : risk)
      .sort((a, b) => a.crossing_at.localeCompare(b.crossing_at) || a.forecast_id.localeCompare(b.forecast_id)),
  };
}
