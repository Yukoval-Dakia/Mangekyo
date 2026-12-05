import { type CanonicalEvidenceSliceV1, type EvidenceEventV1, type FactId, type Revision, type Tick } from '@mangekyo/kernel';
import {
  eventAttributedKcIds, eventHasScoredKcOutcome, eventIsOmitted, eventRefCandidates, parseEventRefKey,
  type SliceOmission,
} from './evidence-refs.ts';
import { adaptV1SliceToV2 } from './evidence-slice-v2.ts';

export const forecastType = 'predict.forecast';
export const reconciliationType = 'predict.reconciliation';

export type RetentionDimensions = {
  kcId?: string; representation?: string; context?: string; method?: string;
};

export type RetentionTarget = {
  activity: 'frozen-workbook-item';
  paper: { id: FactId; rev: Revision };
  itemId: string;
  condition: 'same-item' | 'variant' | 'fresh-context';
  gradingVersion: string;
  dimensions?: RetentionDimensions;
};

export type RetentionObservation = {
  submission: { id: FactId; rev: Revision };
  submittedAt: string;
  admittedAt: Tick;
  result: 'correct' | 'incorrect' | 'unknown';
  novelty?: 'same-item' | 'variant' | 'fresh-context';
  scoreNorm?: number;
  effectiveDurationMs?: number;
  confidence?: NonNullable<EvidenceEventV1['confidence']>;
  errorStage?: NonNullable<EvidenceEventV1['error_stage']>;
  polarity?: 'support' | 'counterevidence';
  dimensions?: RetentionDimensions;
  exposure:
    | { kind: 'independent' }
    | { kind: 'exposed'; level?: Exclude<EvidenceEventV1['help_level'], 'independent' | 'unknown'>; refs: readonly { id: FactId; rev: Revision }[] }
    | { kind: 'unknown'; reason: string };
};

export type RetentionInput = {
  target: RetentionTarget;
  window: { requestedAt: string; scheduledAt?: string; through: string };
  observedThrough: Tick;
  observations: readonly RetentionObservation[];
  canonicalEvidence?: CanonicalEvidenceSliceV1;
};

export type CognitionEnvPolicy = {
  readonly knowledge_form: string;
  readonly local_scale: 'collapsed' | 'expanded' | 'blank' | 'rethickening';
  readonly micro_response: 'silent' | 'hint' | 'counterexample' | 'fast_lane';
  readonly explanation_depth?: 'retrieval_cue' | 'minimal_contrast' | 'full_derivation';
  readonly representation_shift?: boolean;
  readonly prereq_bridge?: string;
  readonly interleave_mode?: 'contrast_pair' | 'neutral';
  readonly action?: 'silent' | 'counterexample' | 'retrieval_cue' | 'representation_shift' | 'micro_etude' | 'neutral_probe';
  readonly etude?: { readonly criterion_id: string; readonly seconds: number };
};

export type CognitionControlState = {
  readonly mu: number;
  readonly var: number;
  readonly sigma2: number;
  readonly mu_dot: number;
  readonly s_long: number;
  readonly s_short: number;
  readonly r_long: number;
  readonly r_short: number;
  readonly r_mrr: number;
  readonly i_enc: number;
  readonly i_ret: number;
  readonly n_indep: number;
  readonly max_interval_days: number;
  readonly cramming_risk: boolean;
  readonly exam_urgency: number;
  readonly dominant_error_stage?: string;
  readonly crossing_at?: string;
};

export type CognitionAnomaly = {
  readonly type: string;
  readonly refs: readonly string[];
  readonly evidence_refs?: readonly { readonly ref: string; readonly rev: number }[];
  readonly error_stage?: string;
};

export type CognitionStoppingSignal = {
  readonly stop_recommended: boolean;
  readonly reason: string;
  readonly due_count: number;
  readonly high_uncertainty_count: number;
  readonly exam_urgent_count: number;
};

export type CognitionRankedProbe = {
  readonly ref: string;
  readonly concept_ids: readonly string[];
  readonly mi_bits: number;
  readonly mi_per_min: number;
  readonly est_min: number;
  readonly lane: 'due_urgent' | 'high_uncertainty' | 'fire_maintenance';
  readonly reason_code: string;
};

export type CognitionPriorBeliefMeta = {
  readonly priorReason: 'graph' | 'hierarchy' | 'fire' | string;
  readonly probability?: number;
  readonly interval?: readonly [number, number];
  readonly basisRefs?: readonly { readonly id: string; readonly rev: number }[];
};

export type RetentionEstimate =
  | {
      kind: 'unknown';
      reason: string;
      needed?: string;
      priorBelief?: CognitionPriorBeliefMeta;
      envPolicy?: CognitionEnvPolicy;
      anomalies?: readonly CognitionAnomaly[];
      stoppingSignal?: CognitionStoppingSignal;
    }
  | { kind: 'categorical'; expected: 'correct' | 'incorrect'; basis: RetentionObservation['submission'] }
  | {
      kind: 'probabilistic';
      expected?: 'correct' | 'incorrect';
      asOfAt?: string;
      crossingAt?: string;
      stabilityDays?: number;
      probability: number;
      interval: readonly [number, number];
      uncertainty: number;
      effectiveEvidence: number;
      masteryProb?: number;
      difficulty?: number;
      intervalDays?: readonly number[];
      evidenceRefs?: readonly { ref: string; rev: number }[];
      envPolicy?: CognitionEnvPolicy;
      controlState?: CognitionControlState;
      anomalies?: readonly CognitionAnomaly[];
      stoppingSignal?: CognitionStoppingSignal;
      bucket: { kcId: string; representation: string; context: string; method: string };
      basis: RetentionObservation['submission'] | null;
    };

export type RetentionMethod = {
  id: string;
  version: string;
  predict(input: RetentionInput): RetentionEstimate;
};

// A method whose derive runs in the out-of-process Python worker. The host
// resolves `engine` and never lets this declaration pretend to be in-process.
export type PythonRetentionMethod = {
  id: string;
  version: string;
  engine: 'python';
  deriver: string;
};

const pythonRetentionMethods: PythonRetentionMethod[] = [
  { id: 'cognition', version: '6.1', engine: 'python', deriver: 'learner/cognition@6.1' },
  { id: 'cognition', version: '6', engine: 'python', deriver: 'learner/cognition@6' },
];
export const defaultRetentionMethod = 'cognition@6.1';

export function readPythonRetentionMethod(ref: string) {
  return pythonRetentionMethods.find(method => method.id + '@' + method.version === ref);
}

export function readAnyRetentionMethod(ref: string): RetentionMethod | PythonRetentionMethod | undefined {
  return readPythonRetentionMethod(ref);
}

export function evaluateRetention(method: RetentionMethod | PythonRetentionMethod, input: RetentionInput,
  estimate?: RetentionEstimate) {
  const resolved = 'predict' in method ? method.predict(input) : estimate;
  if (!resolved) throw new Error('A Python retention forecast requires the worker result');
  return { method: { id: method.id, version: method.version }, estimate: resolved, input };
}

/** A shadow caller can run evaluateRetention on this same frozen input. It has no write capability. */
export type RetentionForecast = ReturnType<typeof evaluateRetention>;

export function reconcileRetention(forecast: RetentionForecast, observation: RetentionObservation) {
  let status: 'contaminated' | 'awaiting-independent' | 'observed' | 'matched' | 'missed';
  if (BigInt(observation.admittedAt) <= BigInt(forecast.input.observedThrough) ||
      Date.parse(observation.submittedAt) < Date.parse(forecast.input.window.scheduledAt ?? forecast.input.window.requestedAt) ||
      Date.parse(observation.submittedAt) > Date.parse(forecast.input.window.through) ||
      forecast.input.observations.some(prior => prior.submission.id === observation.submission.id) ||
      forecast.input.canonicalEvidence?.events.some(event =>
        eventRefCandidates(event).some(candidate =>
          candidate.id === observation.submission.id &&
          (candidate.itemId === null || candidate.itemId === forecast.input.target.itemId))) ||
      !comparableObservation(forecast.input, observation)) status = 'awaiting-independent';
  else if (observation.exposure.kind === 'exposed') status = 'contaminated';
  else if (observation.exposure.kind === 'unknown' || observation.result === 'unknown') status = 'awaiting-independent';
  else if (forecast.estimate.kind === 'unknown') status = 'observed';
  else {
    const expected = forecast.estimate.kind === 'categorical' ? forecast.estimate.expected
      : forecast.estimate.probability >= 0.5 ? 'correct' : 'incorrect';
    status = expected === observation.result ? 'matched' : 'missed';
  }
  return { status, observation };
}

const novelty = { 'same-item': 'same', variant: 'isomorphic', 'fresh-context': 'transfer' } as const;
const axes = ['kcId', 'representation', 'context', 'method'] as const;

export function comparableObservation(input: RetentionInput, observation: RetentionObservation) {
  return (observation.novelty ?? 'same-item') === input.target.condition &&
    axes.every(key => input.target.dimensions?.[key] === observation.dimensions?.[key]);
}

export function retentionBucketId(input: RetentionInput) {
  // Unclassified legacy questions remain local to one frozen item revision.
  const { paper, itemId } = input.target;
  return 'frozen-item/' + paper.id + '/' + paper.rev + '/' + itemId;
}

export function retentionSlice(input: RetentionInput, methodVersion = defaultRetentionMethod): CanonicalEvidenceSliceV1 {
  const isV6 = methodVersion === 'cognition@6' || methodVersion === 'cognition@6.1';
  if (input.canonicalEvidence) {
    const slice = input.canonicalEvidence;
    const cutoff = Date.parse(slice.as_of_at);
    if (slice.clock_watermark !== input.observedThrough || cutoff !== Date.parse(input.window.requestedAt) ||
        slice.events.some(e => !(Date.parse(e.occurred_at) <= cutoff)))
      throw new Error('Canonical evidence does not match the frozen forecast cutoff');
    if (input.target.dimensions?.kcId || input.target.condition !== 'same-item') return slice;
    // Activity has already matched these frozen submissions to this exact paper
    // revision and item. Scope only their same-item events to the forecast;
    // the canonical slice persisted in input keeps the real knowledge links.
    const localBucket = retentionBucketId(input);
    const scoped = new Map<string, RetentionObservation>();
    for (const observation of input.observations) {
      if (comparableObservation(input, observation) && BigInt(observation.admittedAt) <= BigInt(input.observedThrough) &&
          Date.parse(observation.submittedAt) <= Date.parse(slice.as_of_at)) {
        scoped.set(observation.submission.id + '/' + observation.submission.rev, observation);
      }
    }
    if (!scoped.size) return slice;
    // A whole-paper submission can have several scored items at the same revision.
    // Without an item anchor the correct row cannot be recovered from that reference.
    const eventIdentity = (event: EvidenceEventV1) => {
      const parsed = parseEventRefKey(event.ref);
      const factRef = (event as { readonly fact_ref?: { readonly id?: string; readonly rev?: number } }).fact_ref;
      const explicitItem = (event as { readonly item_id?: string }).item_id;
      const baseId = factRef && typeof factRef.id === 'string' ? factRef.id : parsed.baseId;
      const rev = factRef && typeof factRef.rev === 'number' ? factRef.rev : event.rev;
      const itemId = typeof explicitItem === 'string' && explicitItem.length > 0 ? explicitItem : parsed.itemId;
      return { baseKey: baseId + '/' + rev, itemId };
    };
    const counts = new Map<string, number>();
    const itemCounts = new Map<string, number>();
    for (const event of slice.events) {
      if (event.item_novelty !== 'same') continue;
      const { baseKey, itemId } = eventIdentity(event);
      counts.set(baseKey, (counts.get(baseKey) ?? 0) + 1);
      if (itemId !== null) {
        const itemKey = baseKey + '#' + itemId;
        itemCounts.set(itemKey, (itemCounts.get(itemKey) ?? 0) + 1);
      }
    }
    return { ...slice, events: slice.events.map(event => {
      if ('exam_pacing' in event || event.exam_pacing_item) return event;
      const { baseKey, itemId } = eventIdentity(event);
      const observation = scoped.get(baseKey);
      const uniqueRow = itemId !== null
        ? itemId === input.target.itemId && itemCounts.get(baseKey + '#' + itemId) === 1
        : counts.get(baseKey) === 1;
      if (!uniqueRow || !observation || event.item_novelty !== 'same' ||
          event.outcome !== observation.result || Date.parse(event.occurred_at) !== Date.parse(observation.submittedAt)) return event;
      const linkedKcs = eventAttributedKcIds(event);
      if (event.concept_ids.includes(localBucket) && (linkedKcs === null || linkedKcs.includes(localBucket))) return event;
      const { exposure } = observation;
      if (exposure.kind === 'unknown' || (exposure.kind === 'independent') !== (event.help_level === 'independent') ||
          (exposure.kind === 'exposed' && exposure.level !== undefined && exposure.level !== event.help_level)) return event;
      const nextConcepts = event.concept_ids.includes(localBucket) ? event.concept_ids : [...event.concept_ids, localBucket];
      const realConcepts = [...new Set(event.concept_ids.filter(id => id !== localBucket))];
      if (linkedKcs === null && realConcepts.length === 0) return { ...event, concept_ids: nextConcepts };
      if (linkedKcs !== null && linkedKcs.includes(localBucket)) return { ...event, concept_ids: nextConcepts };
      const localCriterion = {
        criterion_id: `retention_local:${localBucket}`,
        input_refs: [],
        earned: null,
        maximum: 1,
        outcome: event.outcome,
        ...(event.score_norm !== undefined ? { score_norm: event.score_norm } : {}),
        ...(event.error_stage !== undefined ? { error_stage: event.error_stage } : {}),
        kc_links: [{ kc_id: localBucket, weight: 1, role: 'target' as const, source: 'question_fallback' as const }],
        evaluator: { id: 'retention-local-bucket', version: '1' },
      };
      if (linkedKcs !== null) {
        // cognition@6 / @6.1 iron rule: when an event already carries explicit criterion
        // kc_links (including zero-weight or cyclic multi-KC criteria), never append
        // a weight-1 local fallback criterion that would promote it to observed.
        if (isV6) return event;
        const existingCriteria = (event as { readonly criteria?: readonly Record<string, unknown>[] }).criteria ?? [];
        return { ...event, concept_ids: nextConcepts, criteria: [...existingCriteria, localCriterion] };
      }
      // cognition@6 / @6.1 iron rule: never synthesize question_fallback kc_links for
      // unmapped multi-KC events so they stay in prior_belief / unlocalized.
      if (isV6 && realConcepts.length > 1) return event;
      // Keep whole-item weight 1 for the local retention bucket while preserving
      // the original real-KC split denominator without counting localBucket.
      const share = 1 / realConcepts.length;
      const realFallback = {
        criterion_id: 'question_fallback',
        input_refs: [],
        earned: null,
        maximum: 1,
        outcome: event.outcome,
        ...(event.score_norm !== undefined ? { score_norm: event.score_norm } : {}),
        ...(event.error_stage !== undefined ? { error_stage: event.error_stage } : {}),
        kc_links: realConcepts.map(kc_id => ({ kc_id, weight: share, role: 'target' as const, source: 'question_fallback' as const })),
        evaluator: { id: 'question-fallback', version: '1' },
      };
      return { ...event, concept_ids: nextConcepts, criteria: [realFallback, localCriterion] };
    }) };
  }
  const events = input.observations.flatMap<EvidenceEventV1>(observation => {
    const { exposure, dimensions = {} } = observation;
    const help = exposure.kind === 'independent' ? 'independent' : exposure.kind === 'exposed' ? exposure.level : undefined;
    if (!help || BigInt(observation.admittedAt) > BigInt(input.observedThrough) ||
        Date.parse(observation.submittedAt) > Date.parse(input.window.requestedAt)) return [];
    const { kcId, ...otherAxes } = dimensions;
    const itemNovelty = novelty[observation.novelty ?? 'same-item'];
    const concept = kcId ?? (itemNovelty === 'same' ? retentionBucketId(input) : undefined);
    return [{
      ref: observation.submission.id, rev: observation.submission.rev, occurred_at: observation.submittedAt,
      concept_ids: concept ? [concept] : [], item_novelty: itemNovelty,
      ...otherAxes, help_level: help, outcome: observation.result, claim_ids: [],
      ...(observation.scoreNorm === undefined ? {} : { score_norm: observation.scoreNorm }),
      ...(observation.effectiveDurationMs === undefined ? {} : { effective_duration_ms: observation.effectiveDurationMs }),
      ...(observation.confidence === undefined ? {} : { confidence: observation.confidence }),
      ...(observation.errorStage === undefined ? {} : { error_stage: observation.errorStage }),
    }];
  });
  return {
    clock_watermark: input.observedThrough, as_of_at: input.window.requestedAt,
    events, constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [],
  };
}

// Structural projection of fields used by this slot. The executor validates the
// full wire schema before presenting a result to this pure adapter.
type CognitionRow = {
  state: 'known' | 'unknown'; concept_id: string; item_novelty: string;
  representation: string | null; context: string | null; method: string | null;
  uncertainty: { kind: 'interval'; low: number; high: number } | { kind: 'unknown'; reason: string; needed: string };
  evidence_refs: readonly { ref: string; rev: number }[];
  mastery_prob?: number; difficulty?: number; interval_days?: readonly number[];
  r_now?: number; crossing_at?: string; stability_days?: number; effective_evidence?: number;
};

export type CognitionBeliefSummary = {
  readonly kc_id: string;
  readonly state: 'observed' | 'prior_belief' | 'unknown';
  readonly reason?: string;
  readonly needed?: readonly string[];
  readonly prior_reason?: string;
  readonly probability?: number;
  readonly r_now?: number;
  readonly interval?: readonly [number, number];
  readonly basis_refs?: readonly { readonly id: string; readonly rev: number }[];
  readonly env_policy?: CognitionEnvPolicy;
  readonly control_state?: CognitionControlState;
};

export type CognitionOutput = {
  method_version: string;
  state_vector: readonly CognitionRow[];
  beliefs_v2?: readonly CognitionBeliefSummary[];
  anomalies?: readonly CognitionAnomaly[];
  ranked_probes?: readonly CognitionRankedProbe[];
  stopping_signal?: CognitionStoppingSignal;
  stu_mu?: number;
  prior_bundle?: {
    readonly version: string;
    readonly status: 'verified_file' | 'builtin_safe' | 'fallback_builtin_safe';
    readonly content_hash?: string;
    readonly fallback_reason?: string;
  };
};

function targetBucket(input: RetentionInput) {
  const { kcId = retentionBucketId(input), representation, context, method } = input.target.dimensions ?? {};
  return { kcId, representation, context, method, itemNovelty: novelty[input.target.condition] };
}

function bucketEvidence(input: RetentionInput, slice: CanonicalEvidenceSliceV1) {
  const { kcId, representation, context, method, itemNovelty } = targetBucket(input);
  const omissions = (slice.omissions ?? []) as readonly SliceOmission[];
  const attributedToKc = (event: EvidenceEventV1) => {
    const linked = eventAttributedKcIds(event);
    return linked === null ? event.concept_ids.includes(kcId) : linked.includes(kcId);
  };
  return slice.events.filter(event => !eventIsOmitted(event, omissions) && attributedToKc(event) && event.item_novelty === itemNovelty &&
    event.representation === representation && event.context === context && event.method === method);
}

export function independentRetentionEvidence(input: RetentionInput) {
  const { kcId } = targetBucket(input);
  return bucketEvidence(input, retentionSlice(input))
    .filter(event => event.help_level === 'independent' && eventHasScoredKcOutcome(event, kcId));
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
  if (beliefV2 && beliefV2.state !== 'observed') {
    const reason = beliefV2.state === 'prior_belief'
      ? `prior-belief-only:${beliefV2.prior_reason ?? 'graph'}`
      : (beliefV2.reason ?? 'missing-independent-scored-evidence');
    const needed = beliefV2.state === 'unknown'
      ? (beliefV2.needed?.[0] ?? 'independent-scored-attempt-in-target-dimension')
      : 'independent-scored-attempt-in-target-dimension';
    return evaluateRetention(method, input, {
      kind: 'unknown', reason, needed,
      ...(beliefV2.state === 'prior_belief'
        ? {
            priorBelief: {
              priorReason: beliefV2.prior_reason ?? 'graph',
              ...(beliefV2.probability !== undefined ? { probability: beliefV2.probability } : {}),
              ...(beliefV2.interval ? { interval: beliefV2.interval } : {}),
              ...(beliefV2.basis_refs ? { basisRefs: beliefV2.basis_refs } : {}),
            },
          }
        : {}),
      ...sharedMeta,
    });
  }
  const row = output.state_vector.find(r => r.concept_id === kcId && r.item_novelty === itemNovelty &&
    r.representation === (representation ?? null) && r.context === (context ?? null) && r.method === (strategy ?? null));
  if (!row || row.state === 'unknown') return evaluateRetention(method, input, { kind: 'unknown',
    reason: row?.uncertainty.kind === 'unknown' ? row.uncertainty.reason : 'missing-independent-scored-evidence',
    needed: 'independent-scored-attempt-in-target-dimension', ...sharedMeta });
  if (row.uncertainty.kind !== 'interval' || row.r_now === undefined || row.effective_evidence === undefined)
    throw new Error('Incomplete known retention output');
  const slice = retentionSlice(input, output.method_version);
  const eventsByRef = new Map<string, EvidenceEventV1[]>();
  for (const event of bucketEvidence(input, slice)) {
    const key = event.ref + '/' + event.rev;
    const list = eventsByRef.get(key);
    if (list) list.push(event);
    else eventsByRef.set(key, [event]);
  }
  const matched = row.evidence_refs.map(ref => eventsByRef.get(ref.ref + '/' + ref.rev));
  if (matched.some(list => !list?.length)) throw new Error('Retention output referenced evidence outside the frozen target');
  const source = matched.flatMap(list => list ?? [])
    .findLast(event => event.help_level === 'independent' && eventHasScoredKcOutcome(event, kcId));
  if (!source) throw new Error('Missing independent basis for known forecast');
  const sourceFactId = (source as { readonly fact_ref?: { readonly id?: string } }).fact_ref?.id ?? parseEventRefKey(source.ref).baseId;
  const basis = input.observations.find(item =>
    (item.submission.id === source.ref || item.submission.id === sourceFactId) && item.submission.rev === source.rev);
  return evaluateRetention(method, input, {
    kind: 'probabilistic', probability: row.r_now, expected: row.r_now >= 0.5 ? 'correct' : 'incorrect',
    interval: [row.uncertainty.low, row.uncertainty.high], uncertainty: 1 / (1 + row.effective_evidence),
    effectiveEvidence: row.effective_evidence, basis: basis?.submission ?? null,
    evidenceRefs: row.evidence_refs,
    ...(row.mastery_prob !== undefined ? { masteryProb: row.mastery_prob } : {}),
    ...(row.interval_days ? { intervalDays: row.interval_days } : {}),
    ...(row.difficulty !== undefined ? { difficulty: row.difficulty } : {}),
    asOfAt: input.window.scheduledAt ?? slice.as_of_at,
    ...(row.stability_days === undefined ? {} : { stabilityDays: row.stability_days }),
    ...(row.crossing_at ? { crossingAt: row.crossing_at } : {}),
    ...(beliefV2?.control_state ? { controlState: beliefV2.control_state } : {}),
    ...sharedMeta,
    bucket: { kcId, representation: representation ?? 'unscoped', context: context ?? 'unscoped', method: strategy ?? 'unscoped' },
  });
}

export async function evaluateFrozenRetention(method: RetentionMethod | PythonRetentionMethod, input: RetentionInput,
  derive: (slice: ReturnType<typeof retentionSlice>, version: string) => Promise<CognitionOutput>) {
  const cutoff = Date.parse(input.window.requestedAt);
  if (!Number.isFinite(cutoff) || input.observations.some(observation =>
    BigInt(observation.admittedAt) > BigInt(input.observedThrough) || !(Date.parse(observation.submittedAt) <= cutoff)))
    throw new Error('Retention observation exceeds the frozen forecast cutoff');
  if ('predict' in method) return evaluateRetention(method, input);
  const version = method.id + '@' + method.version;
  const slice = retentionSlice(input, version);
  // A scheduled posttest projects the same evidence forward. Its evidence cutoff
  // and snapshot watermark remain frozen in input.canonicalEvidence.
  const scheduledAt = input.window.scheduledAt;
  if (scheduledAt && !(Date.parse(scheduledAt) >= Date.parse(slice.as_of_at)))
    throw new Error('Retention projection predates the frozen forecast cutoff');
  const projected = scheduledAt ? { ...slice, as_of_at: scheduledAt } : slice;
  const projectedExt = projected as { schema_version?: string; concept_graph?: unknown; authorization?: unknown };
  const wireSlice = (version === 'cognition@6' || version === 'cognition@6.1') && projectedExt.schema_version !== 'v2'
    ? {
        ...adaptV1SliceToV2(projected, (projectedExt.authorization as Parameters<typeof adaptV1SliceToV2>[1]) ?? { purpose: ['cognition'], recipient_id: 'retention-shadow', inputs: [] }),
        ...(projectedExt.concept_graph ? { concept_graph: projectedExt.concept_graph } : {}),
      }
    : projected;
  const result = await derive(wireSlice as ReturnType<typeof retentionSlice>, version);
  if (result.method_version !== version) throw new Error('Retention worker returned a different method');
  return freezeCognition(input, result);
}
