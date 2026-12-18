import type { BusWitness, CriterionObservationV2, FactId, Revision, Tick } from '@mangekyo/kernel';
import { eventAttributedKcIds, eventKcIsWeak, eventKcOutcome, eventKcPartialScore } from './evidence-refs.ts';
import {
  classifyMasteryState, DAY_MS, MASTERY_CROSSING_PROBABILITY, summarizeCorrectionMastery, toConceptMasteryStatus,
  type ConceptMasteryStatus,
} from './mastery.ts';
import type { ParameterFitStatus } from './retention.ts';

export type { ConceptMasteryStatus } from './mastery.ts';

export type ConceptMasteryBasisRef = { readonly id: FactId; readonly rev: Revision; readonly type: string };

export type ConceptMasteryView = {
  readonly beliefState?: 'observed' | 'prior_belief' | 'unknown';
  readonly crammingRisk?: boolean;
  readonly interferenceKind?: 'retrieval' | 'encoding';
  readonly masteryCrossingAt?: string;
  readonly masteryInterval?: readonly [number, number];
  readonly fitStatus?: ParameterFitStatus;
  readonly stabilityDays?: number;
  readonly status: ConceptMasteryStatus; readonly retrievability: number | null; readonly independentCount: number;
  readonly correctionCount?: number; readonly lastCorrectionAt?: string;
  readonly basisRefs: readonly ConceptMasteryBasisRef[];
  readonly reason?: 'no-independent-evidence' | 'incomplete-coverage' | 'unavailable';
};

export type ConceptAttemptEvidence = {
  readonly conceptId: FactId; readonly submission: ConceptMasteryBasisRef; readonly questionId: FactId;
  readonly itemId?: string; readonly occurredAt: string; readonly recordedTick: Tick;
  readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown'; readonly scoreNorm?: number;
  readonly exposure: 'independent' | 'exposed' | 'unknown'; readonly evidenceKind?: 'attempt' | 'correction';
  readonly basisRefs: readonly ConceptMasteryBasisRef[]; readonly criteria?: readonly CriterionObservationV2[];
};

export type ConceptForecastSignal = {
  readonly crammingRisk?: boolean;
  readonly interferenceKind?: 'retrieval' | 'encoding';
  readonly interval?: readonly [number, number];
  readonly conceptId: FactId; readonly effectiveTick: Tick; readonly observedThrough: Tick;
  readonly probability: number; readonly crossingAt?: string; readonly basisRefs: readonly ConceptMasteryBasisRef[];
  readonly basisWitnesses?: readonly BusWitness[];
  readonly stabilityDays?: number;
  readonly fitStatus?: ParameterFitStatus;
};

export type BatchConceptMasteryInput = {
  readonly asOf: string; readonly conceptIds: readonly FactId[]; readonly attempts: readonly ConceptAttemptEvidence[];
  readonly forecasts?: readonly ConceptForecastSignal[];
  readonly incompleteConceptIds?: ReadonlySet<string>; readonly activeMisconceptionConceptIds?: ReadonlySet<string>;
};

export type CalibrationInputRecord = {
  readonly id: string; readonly key: string; readonly forecastId: string; readonly itemId: string;
  readonly status: 'contaminated' | 'awaiting-independent' | 'observed' | 'matched' | 'missed';
  readonly effectiveTick: Tick; readonly method: { readonly id: string; readonly version: string };
  readonly window: { readonly requestedAt: string; readonly through: string };
  readonly observation: { readonly result: 'correct' | 'incorrect' | 'unknown'; readonly exposure: 'independent' | 'exposed' | 'unknown' };
  readonly href: string;
};

export type CalibrationRecord = Omit<CalibrationInputRecord, 'observation'> & {
  readonly outcome: 'confirmed' | 'missed' | 'contaminated' | 'awaiting-independent' | 'observed';
  readonly observedResult: 'correct' | 'incorrect' | 'unknown'; readonly exposure: 'independent' | 'exposed' | 'unknown';
};

export type CalibrationSummary = {
  readonly status: 'available' | 'unknown'; readonly totalReconciliations: number;
  readonly confirmed: number; readonly missed: number; readonly recent: readonly CalibrationRecord[];
};

const OUTCOME_SEVERITY: Readonly<Record<ConceptAttemptEvidence['outcome'], number>> = { unknown: 0, correct: 1, partial: 2, incorrect: 3 };

function dedupeRefs(refs: readonly ConceptMasteryBasisRef[]): readonly ConceptMasteryBasisRef[] {
  const seen = new Map(refs.map(ref => [`${ref.id}:${ref.rev}:${ref.type}`, ref] as const));
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id) || a.rev - b.rev);
}

function compareAttempts(a: ConceptAttemptEvidence, b: ConceptAttemptEvidence) {
  const dt = Date.parse(a.occurredAt) - Date.parse(b.occurredAt);
  if (dt !== 0) return dt;
  const tickDiff = BigInt(a.recordedTick) - BigInt(b.recordedTick);
  if (tickDiff !== 0n) return tickDiff > 0n ? 1 : -1;
  return a.submission.id.localeCompare(b.submission.id) ||
    OUTCOME_SEVERITY[a.outcome] - OUTCOME_SEVERITY[b.outcome] ||
    (a.itemId ?? a.questionId).localeCompare(b.itemId ?? b.questionId);
}

/** Batch read-time concept mastery projection backed by the shared mastery classifier. */
export function projectBatchConceptMastery(input: BatchConceptMasteryInput): ReadonlyMap<FactId, ConceptMasteryView> {
  const now = Date.parse(input.asOf);
  const result = new Map<FactId, ConceptMasteryView>();
  const attempts = input.attempts.flatMap(attempt => {
    if (eventAttributedKcIds(attempt) === null) return [attempt];
    const outcome = eventKcOutcome(attempt, attempt.conceptId);
    return outcome === 'unknown' ? [] : [{ ...attempt, outcome }];
  });
  const attemptsByConcept = Map.groupBy(attempts, attempt => attempt.conceptId);
  const forecastsByConcept = Map.groupBy(input.forecasts ?? [], signal => signal.conceptId);

  for (const conceptId of input.conceptIds) {
    if (!Number.isFinite(now)) {
      result.set(conceptId, { status: 'unknown', retrievability: null, independentCount: 0, basisRefs: [], reason: 'unavailable' });
      continue;
    }
    const allAttempts = (attemptsByConcept.get(conceptId) ?? [])
      .filter(entry => Number.isFinite(Date.parse(entry.occurredAt)) && Date.parse(entry.occurredAt) <= now);
    let incomplete = input.incompleteConceptIds?.has(conceptId) === true;
    const independentByKey = new Map<string, ConceptAttemptEvidence>();
    for (const attempt of allAttempts) {
      if (attempt.exposure === 'unknown' || (attempt.exposure === 'independent' && attempt.outcome === 'unknown')) {
        incomplete = true;
        continue;
      }
      if (attempt.exposure !== 'independent') continue;
      const key = `${attempt.submission.id}:${attempt.questionId}:${attempt.itemId ?? ''}`;
      const existing = independentByKey.get(key);
      if (!existing || compareAttempts(existing, attempt) < 0) independentByKey.set(key, attempt);
    }

    const independent = [...independentByKey.values()].sort(compareAttempts);
    if (incomplete || !independent.length) {
      result.set(conceptId, {
        status: 'unknown',
        retrievability: null,
        independentCount: incomplete ? independent.length : 0,
        basisRefs: [],
        reason: incomplete ? 'incomplete-coverage' : 'no-independent-evidence',
      });
      continue;
    }

    const latest = independent.at(-1)!;
    const observedThrough = independent.reduce((max, row) => (BigInt(row.recordedTick) > BigInt(max) ? row.recordedTick : max),
      latest.recordedTick);
    const usableForecast = (forecastsByConcept.get(conceptId) ?? [])
      .filter(s => Number.isFinite(s.probability) && s.probability >= 0 && s.probability <= 1 &&
        BigInt(s.observedThrough) >= BigInt(observedThrough) && (s.crossingAt === undefined || Date.parse(s.crossingAt) >= now))
      .sort((a, b) => {
        const diff = BigInt(b.effectiveTick) - BigInt(a.effectiveTick);
        return diff === 0n ? 0 : diff > 0n ? 1 : -1;
      })[0];

    const corrections = allAttempts.filter(
      a => a.evidenceKind === 'correction' || a.submission.type === 'activity.workbookCorrection',
    );
    const basisRefs = dedupeRefs([
      ...independent.flatMap(e => [e.submission, ...e.basisRefs]),
      ...corrections.map(c => c.submission),
      ...(usableForecast?.basisRefs ?? []),
    ]);
    const retrievability = usableForecast?.probability ?? null;
    const hasMisconception = Boolean(input.activeMisconceptionConceptIds?.has(conceptId));
    const canonical = classifyMasteryState({
      isWeak: eventKcIsWeak(latest, conceptId, MASTERY_CROSSING_PROBABILITY) || hasMisconception,
      retrievability, interval: usableForecast?.interval,
      crossingAt: usableForecast?.crossingAt,
      nowMs: now,
      elapsedDays: Math.max(0, (now - Date.parse(latest.occurredAt)) / DAY_MS),
      quality: latest.outcome === 'partial' ? eventKcPartialScore(latest, conceptId) : 1,
    });
    const corrected = summarizeCorrectionMastery({
      baseStatus: toConceptMasteryStatus(canonical), latestIndependentAt: latest.occurredAt,
      hasActiveMisconception: hasMisconception, corrections, asOfMs: now,
    });
    result.set(conceptId, {
      status: corrected.status, retrievability, independentCount: independent.length,
      ...(usableForecast?.crammingRisk === true ? { crammingRisk: true } : {}),
      ...(usableForecast ? { beliefState: 'observed' as const } : {}),
      ...(usableForecast?.interferenceKind ? { interferenceKind: usableForecast.interferenceKind } : {}),
      ...(usableForecast?.interval ? { masteryInterval: usableForecast.interval } : {}),
      ...(usableForecast?.crossingAt ? { masteryCrossingAt: usableForecast.crossingAt } : {}),
      ...(usableForecast?.fitStatus ? { fitStatus: usableForecast.fitStatus } : {}),
      ...(usableForecast?.stabilityDays !== undefined && Number.isFinite(usableForecast.stabilityDays)
        ? { stabilityDays: usableForecast.stabilityDays } : {}),
      ...(corrected.correctionCount > 0 ? { correctionCount: corrected.correctionCount } : {}),
      ...(corrected.lastCorrectionAt ? { lastCorrectionAt: corrected.lastCorrectionAt } : {}),
      basisRefs,
    });
  }
  return result;
}

export type CalibrationEvidence = {
  view: {
    id: string;
    key: string;
    kind: string;
    forecastId?: string;
    status?: string;
    observation?: { result: string; exposure: string };
    evidence: readonly { id: string }[];
  };
  forecast: {
    estimate: { kind: string; probability?: number; bucket?: { kcId: string } };
    input: { target: { itemId: string; dimensions?: { kcId?: string } } };
    method: { id: string; version: string };
  };
};

export function selectExamCalibration<T extends CalibrationEvidence>(rows: readonly T[], conceptIds: ReadonlySet<string>) {
  type Sample = { forecastId: string; observationId: string; conceptId: string; predicted: number; observed: number };
  const selected: { row: T; sample: Sample }[] = [];
  let calibrationMethod: string | undefined;
  for (const row of rows) {
    const { view, forecast } = row;
    const { estimate, input } = forecast;
    const conceptId = input.target.dimensions?.kcId ?? estimate.bucket?.kcId;
    const methodRef = `${forecast.method.id}@${forecast.method.version}`;
    const submission = view.evidence.at(-1)?.id;
    if (
      view.kind !== 'reconciliation' ||
      !view.forecastId ||
      !submission ||
      !['matched', 'missed'].includes(view.status ?? '') ||
      view.observation?.exposure !== 'independent' ||
      !['correct', 'incorrect'].includes(view.observation.result) ||
      estimate.kind !== 'probabilistic' ||
      estimate.probability === undefined ||
      conceptId === undefined || !conceptIds.has(conceptId) ||
      (calibrationMethod !== undefined && calibrationMethod !== methodRef)
    )
      continue;
    calibrationMethod = methodRef;
    const sample = {
      forecastId: view.forecastId,
      observationId: JSON.stringify([submission, input.target.itemId]),
      conceptId,
      predicted: estimate.probability,
      observed: view.observation.result === 'correct' ? 1 : 0,
    };
    selected.push({ row, sample });
  }
  return { selected, calibrationMethod };
}

export function examAttemptScore(row: Omit<ConceptAttemptEvidence, 'recordedTick'>, cutoff: number) {
  if (row.exposure !== 'independent' || !(Date.parse(row.occurredAt) <= cutoff) || row.outcome === 'unknown') return;
  if (row.outcome === 'correct') return 1;
  if (row.outcome === 'incorrect') return 0;
  return eventAttributedKcIds(row) === null ? row.scoreNorm : eventKcPartialScore(row, row.conceptId);
}

export function projectExamMastery(conceptId: FactId, scores: ReadonlyMap<string, number>) {
  const independentAttemptCount = scores.size;
  if (!independentAttemptCount) return;
  let sum = 0;
  for (const score of scores.values()) sum += score;
  const mean = (1 + sum) / (independentAttemptCount + 2);
  return {
    conceptId,
    mean,
    uncertainty: Math.sqrt((mean * (1 - mean)) / (independentAttemptCount + 3)),
    independentAttemptCount,
    attemptIds: [...scores.keys()],
  };
}

export function projectCalibrationSummary(reconciliations: readonly CalibrationInputRecord[], limit = 12): CalibrationSummary {
  const sorted = [...reconciliations].sort((a, b) => {
    const diff = BigInt(b.effectiveTick) - BigInt(a.effectiveTick);
    return diff !== 0n ? (diff > 0n ? 1 : -1) : b.id.localeCompare(a.id);
  });
  let confirmed = 0;
  let missed = 0;
  for (const row of sorted) {
    if (row.status === 'matched') confirmed += 1;
    else if (row.status === 'missed') missed += 1;
  }
  const recent: CalibrationRecord[] = sorted.slice(0, limit).map(({ observation, ...row }) => ({
    ...row,
    outcome: row.status === 'matched' ? 'confirmed' : row.status === 'missed' ? 'missed' : row.status,
    observedResult: observation.result,
    exposure: observation.exposure,
  }));
  return { status: confirmed + missed > 0 ? 'available' : 'unknown', totalReconciliations: sorted.length, confirmed, missed, recent };
}

export function extractConceptForecastSignals(
  forecasts: readonly (Omit<ConceptForecastSignal, 'conceptId'> & {
    readonly kcId?: string; readonly paperQuestionIds: readonly string[];
  })[],
  conceptIdSet: ReadonlySet<string>,
  conceptsByQuestion: ReadonlyMap<string, readonly FactId[]>,
): readonly ConceptForecastSignal[] {
  const signals: ConceptForecastSignal[] = [];
  for (const row of forecasts) {
    const targets = new Set<FactId>();
    if (row.kcId) { if (conceptIdSet.has(row.kcId)) targets.add(row.kcId as FactId); }
    else for (const qid of row.paperQuestionIds) for (const cid of conceptsByQuestion.get(qid) ?? []) targets.add(cid);
    for (const conceptId of targets) {
      signals.push({
        conceptId, effectiveTick: row.effectiveTick, observedThrough: row.observedThrough,
        probability: row.probability, ...(row.crossingAt ? { crossingAt: row.crossingAt } : {}), basisRefs: row.basisRefs,
        ...(row.basisWitnesses ? { basisWitnesses: row.basisWitnesses } : {}),
        ...(row.stabilityDays !== undefined ? { stabilityDays: row.stabilityDays } : {}),
        ...(row.interval ? { interval: row.interval } : {}),
        ...(row.crammingRisk === true ? { crammingRisk: true } : {}),
        ...(row.interferenceKind ? { interferenceKind: row.interferenceKind } : {}),
        ...(row.fitStatus ? { fitStatus: row.fitStatus } : {}),
      });
    }
  }
  return signals;
}
