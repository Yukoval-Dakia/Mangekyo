import type { CanonicalEvidenceSliceV1, EvidenceEventV1, FactId, MasteryBeliefV2, Revision, Tick } from '@mangekyo/kernel';
import {
  eventAttributedKcIds, eventHasScoredKcOutcome, eventIsOmitted, eventKcOutcome, eventRefCandidates, eventSourceKey, parseEventRefKey,
  type SliceOmission,
} from './evidence-refs.ts';
import { adaptV1SliceToV2 } from './evidence-slice-v2.ts';
import { arr, buildFallbackCriterion, extractEventCoordinates, extractPriorBeliefMeta, num, rec, str } from './mastery.ts';

export const forecastType = 'predict.forecast';
export const reconciliationType = 'predict.reconciliation';
export const defaultRetentionMethod = 'cognition@6.1';

export type RetentionDimensions = { kcId?: string; representation?: string; context?: string; method?: string };

export type RetentionTarget = {
  activity: 'frozen-workbook-item'; paper: { id: FactId; rev: Revision }; itemId: string;
  condition: 'same-item' | 'variant' | 'fresh-context'; gradingVersion: string; dimensions?: RetentionDimensions;
};

export type RetentionObservation = {
  submission: { id: FactId; rev: Revision }; submittedAt: string; admittedAt: Tick;
  result: 'correct' | 'incorrect' | 'unknown'; novelty?: 'same-item' | 'variant' | 'fresh-context';
  scoreNorm?: number; effectiveDurationMs?: number; confidence?: NonNullable<EvidenceEventV1['confidence']>;
  errorStage?: NonNullable<EvidenceEventV1['error_stage']>; polarity?: 'support' | 'counterevidence';
  dimensions?: RetentionDimensions;
  exposure:
    | { kind: 'independent' }
    | { kind: 'exposed'; level?: Exclude<EvidenceEventV1['help_level'], 'independent' | 'unknown'>; refs: readonly { id: FactId; rev: Revision }[] }
    | { kind: 'unknown'; reason: string };
};

export type RetentionInput = {
  target: RetentionTarget; window: { requestedAt: string; scheduledAt?: string; through: string };
  observedThrough: Tick; observations: readonly RetentionObservation[]; canonicalEvidence?: CanonicalEvidenceSliceV1;
};

export type CognitionEnvPolicy = {
  readonly knowledge_form: string;
  readonly local_scale: 'collapsed' | 'expanded' | 'blank' | 'rethickening';
  readonly micro_response: 'silent' | 'hint' | 'counterexample' | 'fast_lane';
  readonly explanation_depth?: 'retrieval_cue' | 'minimal_contrast' | 'full_derivation';
  readonly representation_shift?: boolean; readonly prereq_bridge?: string;
  readonly interleave_mode?: 'contrast_pair' | 'neutral';
  readonly action?: 'silent' | 'counterexample' | 'retrieval_cue' | 'representation_shift' | 'micro_etude' | 'neutral_probe';
  readonly etude?: { readonly criterion_id: string; readonly seconds: number };
};

export type CognitionControlState = {
  readonly mu: number; readonly var: number; readonly sigma2: number; readonly mu_dot: number;
  readonly s_long: number; readonly s_short: number; readonly r_long: number; readonly r_short: number;
  readonly r_mrr: number; readonly i_enc: number; readonly i_ret: number; readonly n_indep: number;
  readonly max_interval_days: number; readonly cramming_risk: boolean; readonly exam_urgency: number;
  readonly dominant_error_stage?: string; readonly crossing_at?: string;
};

export type CognitionAnomaly = {
  readonly type: string; readonly refs: readonly string[];
  readonly evidence_refs?: readonly { readonly ref: string; readonly rev: number }[]; readonly error_stage?: string;
};

export type CognitionStoppingSignal = {
  readonly stop_recommended: boolean; readonly reason: string;
  readonly due_count: number; readonly high_uncertainty_count: number; readonly exam_urgent_count: number;
  readonly fatigue_kind?: 'rush' | 'slow' | null;
};

export type CognitionRankedProbe = {
  readonly ref: string; readonly concept_ids: readonly string[];
  readonly mi_bits: number; readonly mi_per_min: number; readonly est_min: number;
  readonly lane: 'due_urgent' | 'high_uncertainty' | 'fire_maintenance'; readonly reason_code: string;
};

export type CognitionPriorBeliefMeta = {
  readonly priorReason: 'graph' | 'hierarchy' | 'fire' | string;
  readonly probability?: number; readonly interval?: readonly [number, number];
  readonly basisRefs?: readonly { readonly id: string; readonly rev: number }[];
};

export type ParameterFitStatus = NonNullable<MasteryBeliefV2['parameter_fit']>['fit_status'];

export function readParameterFitStatus(value: unknown): ParameterFitStatus | undefined {
  switch (value) {
    case 'prior_locked':
    case 'intercept_adapted':
    case 'regularized_map':
    case 'individualized_map':
    case 'unknown':
      return value;
    default:
      return undefined;
  }
}

export type RetentionEstimate =
  | {
      kind: 'unknown'; reason: string; needed?: string; priorBelief?: CognitionPriorBeliefMeta;
      envPolicy?: CognitionEnvPolicy; anomalies?: readonly CognitionAnomaly[]; stoppingSignal?: CognitionStoppingSignal;
    }
  | { kind: 'categorical'; expected: 'correct' | 'incorrect'; basis: RetentionObservation['submission'] }
  | {
      kind: 'probabilistic'; expected?: 'correct' | 'incorrect'; asOfAt?: string; crossingAt?: string;
      stabilityDays?: number; probability: number; interval: readonly [number, number]; uncertainty: number;
      readonly fitStatus?: ParameterFitStatus;
      effectiveEvidence: number; masteryProb?: number; difficulty?: number; intervalDays?: readonly number[];
      evidenceRefs?: readonly { ref: string; rev: number }[]; envPolicy?: CognitionEnvPolicy;
      controlState?: CognitionControlState; anomalies?: readonly CognitionAnomaly[]; stoppingSignal?: CognitionStoppingSignal;
      bucket: { kcId: string; representation: string; context: string; method: string };
      basis: RetentionObservation['submission'] | null;
    };

export type RetentionMethod = { id: string; version: string; predict(input: RetentionInput): RetentionEstimate };
export type PythonRetentionMethod = { id: string; version: string; engine: 'python'; deriver: string };

type CognitionRow = {
  state: 'known' | 'unknown'; concept_id: string; item_novelty: string;
  representation: string | null; context: string | null; method: string | null;
  uncertainty: { kind: 'interval'; low: number; high: number } | { kind: 'unknown'; reason: string; needed: string };
  evidence_refs: readonly { ref: string; rev: number }[];
  mastery_prob?: number; difficulty?: number; interval_days?: readonly number[];
  r_now?: number; crossing_at?: string; stability_days?: number; effective_evidence?: number;
};

export type CognitionBeliefSummary = {
  readonly kc_id: string; readonly state: 'observed' | 'prior_belief' | 'unknown';
  readonly reason?: string; readonly needed?: readonly string[]; readonly prior_reason?: string;
  readonly probability?: number; readonly r_now?: number; readonly interval?: readonly [number, number];
  readonly basis_refs?: readonly { readonly id: string; readonly rev: number }[];
  readonly env_policy?: CognitionEnvPolicy; readonly control_state?: CognitionControlState;
  readonly parameter_fit?: { readonly fit_status: ParameterFitStatus; readonly effective_evidence?: number };
};

export type CognitionOutput = {
  method_version: string; state_vector: readonly CognitionRow[];
  beliefs_v2?: readonly CognitionBeliefSummary[]; anomalies?: readonly CognitionAnomaly[];
  ranked_probes?: readonly CognitionRankedProbe[]; stopping_signal?: CognitionStoppingSignal; stu_mu?: number;
  prior_bundle?: {
    readonly version: string; readonly status: 'verified_file' | 'builtin_safe' | 'fallback_builtin_safe';
    readonly content_hash?: string; readonly fallback_reason?: string;
  };
};

const pythonRetentionMethods: readonly PythonRetentionMethod[] = [
  { id: 'cognition', version: '6.1', engine: 'python', deriver: 'learner/cognition@6.1' },
  { id: 'cognition', version: '6', engine: 'python', deriver: 'learner/cognition@6' },
];

export function readPythonRetentionMethod(ref: string) {
  return pythonRetentionMethods.find(method => `${method.id}@${method.version}` === ref);
}

export function readAnyRetentionMethod(ref: string): RetentionMethod | PythonRetentionMethod | undefined {
  return readPythonRetentionMethod(ref);
}

export function evaluateRetention(method: RetentionMethod | PythonRetentionMethod, input: RetentionInput, estimate?: RetentionEstimate) {
  const resolved = 'predict' in method ? method.predict(input) : estimate;
  if (!resolved) throw new Error('A Python retention forecast requires the worker result');
  return { method: { id: method.id, version: method.version }, estimate: resolved, input };
}

export type RetentionForecast = ReturnType<typeof evaluateRetention>;

export const retentionNovelty = Object.freeze({ 'same-item': 'same', variant: 'isomorphic', 'fresh-context': 'transfer' } as const);
const AXES = ['kcId', 'representation', 'context', 'method'] as const;

export function comparableObservation(input: RetentionInput, observation: RetentionObservation) {
  return (observation.novelty ?? 'same-item') === input.target.condition &&
    AXES.every(key => input.target.dimensions?.[key] === observation.dimensions?.[key]);
}

/** Build an assisted RetentionObservation from a graded workbook correction without fabricating independence. */
export function correctionRetentionObservation(input: {
  readonly correction: { readonly id: FactId; readonly rev: Revision };
  readonly originalAttempt: { readonly id: FactId; readonly rev: Revision };
  readonly correctedAt: string; readonly admittedAt: Tick;
  readonly verdict: 'correct' | 'incorrect' | 'unknown'; readonly dimensions?: RetentionDimensions;
}): RetentionObservation {
  return {
    submission: input.correction, submittedAt: input.correctedAt, admittedAt: input.admittedAt,
    result: input.verdict, novelty: 'same-item', ...(input.dimensions ? { dimensions: input.dimensions } : {}),
    exposure: { kind: 'exposed', level: 'solution_seen', refs: [input.originalAttempt] },
  };
}

export function retentionBucketId(input: RetentionInput) {
  return `frozen-item/${input.target.paper.id}/${input.target.paper.rev}/${input.target.itemId}`;
}

export function reconcileRetention(forecast: RetentionForecast, observation: RetentionObservation) {
  let status: 'contaminated' | 'awaiting-independent' | 'observed' | 'matched' | 'missed';
  if (BigInt(observation.admittedAt) <= BigInt(forecast.input.observedThrough) ||
      Date.parse(observation.submittedAt) < Date.parse(forecast.input.window.scheduledAt ?? forecast.input.window.requestedAt) ||
      Date.parse(observation.submittedAt) > Date.parse(forecast.input.window.through) ||
      forecast.input.observations.some(prior => prior.submission.id === observation.submission.id) ||
      forecast.input.canonicalEvidence?.events.some(event =>
        eventRefCandidates(event).some(c => c.id === observation.submission.id && (c.itemId === null || c.itemId === forecast.input.target.itemId))) ||
      !comparableObservation(forecast.input, observation)) {
    status = 'awaiting-independent';
  } else if (observation.exposure.kind === 'exposed') status = 'contaminated';
  else if (observation.exposure.kind === 'unknown' || observation.result === 'unknown') status = 'awaiting-independent';
  else if (forecast.estimate.kind === 'unknown') status = 'observed';
  else {
    const expected = forecast.estimate.kind === 'categorical' ? forecast.estimate.expected
      : forecast.estimate.probability >= 0.5 ? 'correct' : 'incorrect';
    status = expected === observation.result ? 'matched' : 'missed';
  }
  return { status, observation };
}

function matchesExposure(exposure: RetentionObservation['exposure'], level: EvidenceEventV1['help_level']) {
  return exposure.kind !== 'unknown' && (exposure.kind === 'independent') === (level === 'independent') &&
    (exposure.kind !== 'exposed' || exposure.level === undefined || exposure.level === level);
}

export function retentionSlice(input: RetentionInput, methodVersion = defaultRetentionMethod): CanonicalEvidenceSliceV1 {
  const isV6 = methodVersion === 'cognition@6' || methodVersion === 'cognition@6.1';
  if (input.canonicalEvidence) {
    const slice = input.canonicalEvidence;
    const cutoff = Date.parse(slice.as_of_at);
    if (slice.clock_watermark !== input.observedThrough || cutoff !== Date.parse(input.window.requestedAt) ||
        slice.events.some(e => !(Date.parse(e.occurred_at) <= cutoff))) {
      throw new Error('Canonical evidence does not match the frozen forecast cutoff');
    }
    if (input.target.dimensions?.kcId || input.target.condition !== 'same-item') return slice;
    const localBucket = retentionBucketId(input);
    const scoped = new Map<string, RetentionObservation>();
    for (const obs of input.observations) {
      if (comparableObservation(input, obs) && BigInt(obs.admittedAt) <= BigInt(input.observedThrough) &&
          Date.parse(obs.submittedAt) <= cutoff) {
        scoped.set(`${obs.submission.id}/${obs.submission.rev}`, obs);
      }
    }
    if (!scoped.size) return slice;
    const counts = new Map<string, number>();
    const itemCounts = new Map<string, number>();
    const coordsOf = (event: EvidenceEventV1) => {
      const { baseId, rev, itemId } = extractEventCoordinates(event);
      return { baseKey: `${baseId}/${rev}`, itemId };
    };
    for (const event of slice.events) {
      if (event.item_novelty !== 'same') continue;
      const { baseKey, itemId } = coordsOf(event);
      counts.set(baseKey, (counts.get(baseKey) ?? 0) + 1);
      if (itemId !== null) itemCounts.set(`${baseKey}#${itemId}`, (itemCounts.get(`${baseKey}#${itemId}`) ?? 0) + 1);
    }
    return {
      ...slice,
      events: slice.events.map(event => {
        if ('exam_pacing' in event || event.exam_pacing_item) return event;
        const { baseKey, itemId } = coordsOf(event);
        const obs = scoped.get(baseKey);
        const uniqueRow = itemId === null ? counts.get(baseKey) === 1
          : itemId === input.target.itemId && itemCounts.get(`${baseKey}#${itemId}`) === 1;
        if (!uniqueRow || !obs || event.item_novelty !== 'same' || event.outcome !== obs.result ||
            Date.parse(event.occurred_at) !== Date.parse(obs.submittedAt)) return event;
        const linkedKcs = eventAttributedKcIds(event);
        const hasLocal = event.concept_ids.includes(localBucket);
        const linkedLocal = linkedKcs?.includes(localBucket);
        if (hasLocal && (linkedKcs === null || linkedLocal)) return event;
        if (!matchesExposure(obs.exposure, event.help_level)) return event;
        const nextConcepts = hasLocal ? event.concept_ids : [...event.concept_ids, localBucket];
        const realConcepts = [...new Set(event.concept_ids.filter(id => id !== localBucket))];
        if (linkedLocal || (linkedKcs === null && !realConcepts.length)) return { ...event, concept_ids: nextConcepts };
        const localCriterion = buildFallbackCriterion(event, [localBucket], 1, `retention_local:${localBucket}`, 'retention-local-bucket');
        if (linkedKcs !== null) {
          if (isV6) return event;
          const existing = (event as { readonly criteria?: readonly Record<string, unknown>[] }).criteria ?? [];
          return { ...event, concept_ids: nextConcepts, criteria: [...existing, localCriterion] };
        }
        if (isV6 && realConcepts.length > 1) return event;
        const realFallback = buildFallbackCriterion(event, realConcepts, 1 / realConcepts.length);
        return { ...event, concept_ids: nextConcepts, criteria: [realFallback, localCriterion] };
      }),
    };
  }
  const events = input.observations.flatMap<EvidenceEventV1>(obs => {
    const { exposure, dimensions = {} } = obs;
    const help = exposure.kind === 'independent' ? 'independent' : exposure.kind === 'exposed' ? exposure.level : undefined;
    if (!help || BigInt(obs.admittedAt) > BigInt(input.observedThrough) ||
        Date.parse(obs.submittedAt) > Date.parse(input.window.requestedAt)) return [];
    const { kcId, ...otherAxes } = dimensions;
    const itemNovelty = retentionNovelty[obs.novelty ?? 'same-item'];
    const concept = kcId ?? (itemNovelty === 'same' ? retentionBucketId(input) : undefined);
    return [{
      ref: obs.submission.id, rev: obs.submission.rev, occurred_at: obs.submittedAt,
      concept_ids: concept ? [concept] : [], item_novelty: itemNovelty, ...otherAxes,
      help_level: help, outcome: obs.result, claim_ids: [],
      ...(obs.scoreNorm === undefined ? {} : { score_norm: obs.scoreNorm }),
      ...(obs.effectiveDurationMs === undefined ? {} : { effective_duration_ms: obs.effectiveDurationMs }),
      ...(obs.confidence === undefined ? {} : { confidence: obs.confidence }),
      ...(obs.errorStage === undefined ? {} : { error_stage: obs.errorStage }),
    }];
  });
  return { clock_watermark: input.observedThrough, as_of_at: input.window.requestedAt, events, constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [] };
}

function targetBucket(input: RetentionInput) {
  const { kcId = retentionBucketId(input), representation, context, method } = input.target.dimensions ?? {};
  return { kcId, representation, context, method, itemNovelty: retentionNovelty[input.target.condition] };
}

function bucketEvidence(input: RetentionInput, slice: CanonicalEvidenceSliceV1) {
  const { kcId, representation, context, method, itemNovelty } = targetBucket(input);
  const omissions = (slice.omissions ?? []) as readonly SliceOmission[];
  return slice.events.filter(event => {
    const linked = eventAttributedKcIds(event);
    const inKc = linked === null ? event.concept_ids.includes(kcId) : linked.includes(kcId);
    return !eventIsOmitted(event, omissions) && inKc && event.item_novelty === itemNovelty &&
      event.representation === representation && event.context === context && event.method === method;
  });
}

export function independentRetentionEvidence(input: RetentionInput) {
  const { kcId } = targetBucket(input);
  return bucketEvidence(input, retentionSlice(input)).filter(e => e.help_level === 'independent' && eventHasScoredKcOutcome(e, kcId));
}

export function forecastConceptId(value: Record<string, unknown>) {
  const target = rec(rec(value.input).target);
  return str(rec(target.dimensions).kcId) || str(rec(rec(value.estimate).bucket).kcId);
}

function scoredObservations(input: RetentionInput) {
  const { kcId } = targetBucket(input);
  const events = bucketEvidence(input, retentionSlice(input));
  return events.flatMap(event => {
    const outcome = eventKcOutcome(event, kcId);
    if (outcome === 'unknown' || event.help_level === 'unknown') return [];
    const { baseId, rev } = extractEventCoordinates(event);
    return [{
      key: eventSourceKey(event), id: baseId, rev, kcId, outcome, at: Date.parse(event.occurred_at),
      independent: event.help_level === 'independent', transfer: event.item_novelty === 'transfer',
    }];
  });
}

/** An event only counts in its own dimension, under a reopened revision of the original answer.
 * The same item can appear through several sources. Conflicting copies cannot establish independence. */
export function teachingObservations(
  input: unknown, basis: readonly { id: string; rev: number }[], now = Infinity,
) {
  let events: ReturnType<typeof scoredObservations>;
  try {
    events = scoredObservations(input as RetentionInput);
  } catch {
    return [];
  }
  const revisions = new Set(basis.map(ref => `${ref.id}:${ref.rev}`));
  const current = events.filter(o => o.at <= now && revisions.has(`${o.id}:${o.rev}`));
  return [...Map.groupBy(current, o => o.key).values()].flatMap(group => {
    const first = group[0]!;
    if (group.some(o => o.outcome !== first.outcome || o.independent !== first.independent ||
        o.transfer !== first.transfer || o.at !== first.at)) return [];
    return [first];
  });
}

export function summarizeTeachingObservations(observations: ReturnType<typeof teachingObservations>) {
  const independent = observations.filter(o => o.independent).sort((a, b) => b.at - a.at);
  const latest = independent.filter(o => o.at === independent[0]!.at);
  const outcome = latest[0]?.outcome;
  const recent = latest.every(o => o.outcome === outcome) ? outcome : undefined;
  const second = independent[1];
  return {
    independent: independent.length, correct: independent.filter(o => o.outcome === 'correct').length,
    assisted: observations.length - independent.length,
    ...(recent && { recent }),
    ...(recent === 'correct' && latest.every(o => o.transfer) && { transferSolved: true }),
    ...(second && independent.every(o => o.at < second.at || o.outcome === 'incorrect') && { consecutiveFailures: true }),
  };
}

export type ReopenedAttempt = {
  submission: { id: string; rev: number; type: string };
  conceptId: string; itemId?: string; evidenceKind?: 'attempt' | 'correction';
  exposure: string; helpLevel: string; outcome: string;
};

/** Old beliefs cite a whole fact, while legacy vectors may cite a single item.
 * Manifest membership proves access, not an independent outcome. */
export function verifiedBeliefCount(
  belief: Record<string, unknown>, kcId: string, basis: readonly { id: string; rev: number }[] | undefined,
  attempts: ReadonlyMap<string, readonly ReopenedAttempt[]>,
) {
  const declared = num(rec(belief.control_state).n_indep);
  if (!basis || (declared !== null && (!Number.isInteger(declared) || declared < 1))) return 0;
  const unique = new Set<string>();
  for (const raw of arr(belief.evidence_refs)) {
    const ref = rec(raw);
    const { baseId, itemId } = parseEventRefKey(str(ref.id) || str(ref.ref));
    if (!basis.some(w => w.id === baseId && w.rev === ref.rev)) return 0;
    const rows = attempts.get(baseId)?.filter(row => row.conceptId === kcId && row.submission.rev === ref.rev &&
      (itemId === null || row.itemId === itemId));
    if (!rows?.length || rows.some(row =>
      !['activity.workbookAttempt', 'activity.retentionPosttestSubmission'].includes(row.submission.type) ||
      row.evidenceKind === 'correction' || row.exposure !== 'independent' || row.helpLevel !== 'independent' ||
      eventKcOutcome(row, kcId) === 'unknown')) continue;
    // A fact-only witness must resolve to one unambiguous item. Collapse aliases of that item.
    const first = rows[0]!;
    if (rows.every(row => row.itemId === first.itemId && eventKcOutcome(row, kcId) === eventKcOutcome(first, kcId)))
      unique.add(JSON.stringify([baseId, ref.rev, first.itemId]));
  }
  return Math.min(declared ?? unique.size, unique.size);
}

export function freezeCognition(input: RetentionInput, output: CognitionOutput): RetentionForecast {
  const method = readPythonRetentionMethod(output.method_version);
  if (!method) throw new Error('Unknown Python retention method');
  const { kcId, representation, context, method: strategy, itemNovelty } = targetBucket(input);
  const beliefV2 = output.beliefs_v2?.find(entry => entry.kc_id === kcId);
  const sharedMeta = {
    ...(beliefV2?.env_policy ? { envPolicy: beliefV2.env_policy } : {}),
    ...(output.anomalies?.length ? { anomalies: output.anomalies } : {}),
    ...(output.stopping_signal ? { stoppingSignal: output.stopping_signal } : {}),
  };
  const unobserved = beliefV2 && beliefV2.state !== 'observed' ? beliefV2 : undefined;
  const row = unobserved ? undefined : output.state_vector.find(r => r.concept_id === kcId && r.item_novelty === itemNovelty &&
    r.representation === (representation ?? null) && r.context === (context ?? null) && r.method === (strategy ?? null));
  if (!row || row.state === 'unknown') {
    const priorBelief = extractPriorBeliefMeta(unobserved);
    const needed = unobserved?.state === 'unknown' ? unobserved.needed?.[0] : undefined;
    return evaluateRetention(method, input, {
      kind: 'unknown',
      reason: priorBelief ? `prior-belief-only:${priorBelief.priorReason}`
        : row?.uncertainty.kind === 'unknown' ? row.uncertainty.reason : unobserved?.reason ?? 'missing-independent-scored-evidence',
      needed: needed ?? 'independent-scored-attempt-in-target-dimension',
      ...(priorBelief ? { priorBelief } : {}),
      ...sharedMeta,
    });
  }
  const fitStatus = readParameterFitStatus(beliefV2?.parameter_fit?.fit_status);
  return evaluateRetention(method, input, {
    ...observedPrediction(input, row, output.method_version),
    ...(fitStatus ? { fitStatus } : {}),
    ...(beliefV2?.control_state ? { controlState: beliefV2.control_state } : {}),
    ...sharedMeta,
    bucket: { kcId, representation: representation ?? 'unscoped', context: context ?? 'unscoped', method: strategy ?? 'unscoped' },
  });
}

function observedPrediction(input: RetentionInput, row: CognitionRow, version: string) {
  if (row.uncertainty.kind !== 'interval' || row.r_now === undefined || row.effective_evidence === undefined) {
    throw new Error('Incomplete known retention output');
  }
  const slice = retentionSlice(input, version);
  const refKey = ({ ref, rev }: { ref: string; rev: number }) => `${ref}/${rev}`;
  const eventsByRef = Map.groupBy(bucketEvidence(input, slice), refKey);
  const source = row.evidence_refs.flatMap(ref => {
    const matches = eventsByRef.get(refKey(ref));
    if (!matches) throw new Error('Retention output referenced evidence outside the frozen target');
    return matches;
  }).findLast(e => e.help_level === 'independent' && eventHasScoredKcOutcome(e, row.concept_id));
  if (!source) throw new Error('Missing independent basis for known forecast');
  const sourceFactId = (source as { readonly fact_ref?: { readonly id?: string } }).fact_ref?.id ?? parseEventRefKey(source.ref).baseId;
  const basis = input.observations.find(({ submission }) =>
    (submission.id === source.ref || submission.id === sourceFactId) && submission.rev === source.rev);
  return {
    kind: 'probabilistic', probability: row.r_now, expected: row.r_now >= 0.5 ? 'correct' : 'incorrect',
    interval: [row.uncertainty.low, row.uncertainty.high], uncertainty: 1 / (1 + row.effective_evidence),
    effectiveEvidence: row.effective_evidence, basis: basis?.submission ?? null, evidenceRefs: row.evidence_refs,
    ...(row.mastery_prob !== undefined ? { masteryProb: row.mastery_prob } : {}),
    ...(row.interval_days ? { intervalDays: row.interval_days } : {}),
    ...(row.difficulty !== undefined ? { difficulty: row.difficulty } : {}),
    asOfAt: input.window.scheduledAt ?? slice.as_of_at,
    ...(row.stability_days === undefined ? {} : { stabilityDays: row.stability_days }),
    ...(row.crossing_at ? { crossingAt: row.crossing_at } : {}),
  } as const;
}

export type PreparedPythonRetention = {
  readonly kind: 'python';
  readonly method: PythonRetentionMethod;
  readonly input: RetentionInput;
  readonly slice: ReturnType<typeof retentionSlice>;
  readonly version: string;
};

export function prepareFrozenRetention(
  method: RetentionMethod | PythonRetentionMethod,
  input: RetentionInput,
): { readonly kind: 'value'; readonly value: RetentionForecast } | PreparedPythonRetention {
  const cutoff = Date.parse(input.window.requestedAt);
  if (!Number.isFinite(cutoff) || input.observations.some(obs => BigInt(obs.admittedAt) > BigInt(input.observedThrough) || !(Date.parse(obs.submittedAt) <= cutoff))) {
    throw new Error('Retention observation exceeds the frozen forecast cutoff');
  }
  if ('predict' in method) return { kind: 'value', value: evaluateRetention(method, input) };
  const version = `${method.id}@${method.version}`;
  const slice = retentionSlice(input, version);
  const scheduledAt = input.window.scheduledAt;
  if (scheduledAt && !(Date.parse(scheduledAt) >= Date.parse(slice.as_of_at))) {
    throw new Error('Retention projection predates the frozen forecast cutoff');
  }
  const projected = scheduledAt ? { ...slice, as_of_at: scheduledAt } : slice;
  const projectedExt = projected as { schema_version?: string; concept_graph?: unknown; authorization?: unknown };
  const wireSlice = (version === 'cognition@6' || version === 'cognition@6.1') && projectedExt.schema_version !== 'v2'
    ? {
        ...adaptV1SliceToV2(projected, (projectedExt.authorization as Parameters<typeof adaptV1SliceToV2>[1]) ?? { purpose: ['cognition'], recipient_id: 'retention-shadow', inputs: [] }),
        ...(projectedExt.concept_graph ? { concept_graph: projectedExt.concept_graph } : {}),
      }
    : projected;
  return { kind: 'python', method, input, slice: wireSlice as ReturnType<typeof retentionSlice>, version };
}

export function completeFrozenRetention(
  prepared: PreparedPythonRetention,
  result: CognitionOutput,
): RetentionForecast {
  const { input, version } = prepared;
  if (result.method_version !== version) throw new Error('Retention worker returned a different method');
  return freezeCognition(input, result);
}
