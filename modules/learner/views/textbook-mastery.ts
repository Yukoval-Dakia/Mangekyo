import type {
  BusWitness, CanonicalEvidenceSliceV1, CanonicalEvidenceSliceV2, CriterionObservationV2, EvidenceEventV1, FactId,
  LearnerId, Tick,
} from '@mangekyo/kernel';
import type { EvidenceEventV2 } from '@mangekyo/kernel';
import { buildCanonicalEvidenceSliceV2, trimConceptGraphNodes } from './evidence-slice-v2.ts';
import { cognitiveRebuttalType, type CognitiveRebuttalRecord } from './cognitive-rebuttal-values.ts';
import { busWitnessKey as witnessKey, isAttemptEvidenceType } from './memory-evidence.ts';
import {
  eventAttributedKcIds, eventHasPositiveKcLink, eventHasScoredKcOutcome, eventIsOmitted, eventKcIsWeak, eventKcOutcome,
  omissionMatchesEvent, type SliceOmission,
} from './evidence-refs.ts';
import {
  projectBatchConceptMastery, type ConceptAttemptEvidence, type ConceptForecastSignal,
} from './knowledge-mastery.ts';
import {
  readParameterFitStatus, type CognitionBeliefSummary, type CognitionControlState, type CognitionEnvPolicy,
  type CognitionOutput, type CognitionPriorBeliefMeta, type ParameterFitStatus,
} from './retention.ts';
import {
  buildFallbackCriterion, classifyMasteryState, compareId, DAY_MS, DECIMAL_TICK_RE, deriveCanonicalOrigin,
  extractEventCoordinates, extractPriorBeliefMeta, indexBeliefsByKc, MASTERY_CROSSING_PROBABILITY,
  type CanonicalDerivationOrigin, wideMasteryInterval,
} from './mastery.ts';

export { deriveCanonicalOrigin, type CanonicalDerivationOrigin } from './mastery.ts';

export type TextbookMasteryScope = {
  readonly learner: LearnerId; readonly purpose: string; readonly recipientId: string;
  readonly asOf: string; readonly clockWatermark: Tick;
};
export type TextbookMasteryBlock = {
  readonly blockId: string; readonly page: BusWitness; readonly basis?: readonly BusWitness[];
  readonly concepts: readonly { readonly conceptId: string; readonly edge: BusWitness; readonly basis: readonly BusWitness[] }[];
};
export type TextbookMasteryRequest = TextbookMasteryScope & { readonly blocks: readonly TextbookMasteryBlock[] };
export type TextbookMasteryEvidenceAnchor = {
  readonly submission: BusWitness; readonly question: BusWitness; readonly itemId: string;
  readonly promptGroup?: number;
  readonly href: string; readonly recordedAt: Tick; readonly expiresAt?: string;
  readonly basis: readonly BusWitness[];
  readonly priorStable?: { readonly conceptIds: readonly string[]; readonly basis: readonly [BusWitness, ...BusWitness[]] };
};
export type TextbookMasteryEvidenceBatch = {
  readonly slice: CanonicalEvidenceSliceV1 | CanonicalEvidenceSliceV2;
  readonly anchors: readonly TextbookMasteryEvidenceAnchor[];
  readonly completeConceptIds?: readonly string[];
  readonly rebuttals?: readonly (CognitiveRebuttalRecord & { readonly witness: BusWitness })[];
  readonly auxiliaryEvidence?: readonly {
    readonly event: EvidenceEventV2; readonly witnesses: readonly BusWitness[];
  }[];
};
export type TextbookMasteryEvaluation =
  | { readonly kind: 'value'; readonly output: CognitionOutput }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'revoked' };
export type TextbookMasteryEvaluator = {
  readonly methodVersion: string;
  evaluate(
    slice: CanonicalEvidenceSliceV2, witnesses: readonly BusWitness[],
  ): Promise<TextbookMasteryEvaluation | CognitionOutput | null>;
  reopen(witnesses: readonly BusWitness[]): Promise<readonly BusWitness[]>;
};
export type TextbookMasteryFallback = {
  readonly forecasts?: readonly ConceptForecastSignal[];
  readonly activeMisconceptionConceptIds?: ReadonlySet<string>;
};
export type TextbookMasteryAnchor = {
  readonly kind: 'recent-error' | 'prior-stable'; readonly submissionId: string; readonly submissionRev: number;
  readonly itemId: string; readonly occurredAt: string; readonly href: string;
};
export type TextbookMasteryConcept = { readonly conceptId: string } & (
  | { readonly state: 'unknown'; readonly reason: 'no-independent-evidence' | 'unavailable' }
  | {
      readonly state: 'steady' | 'decaying' | 'fragile'; readonly anchor?: TextbookMasteryAnchor;
      readonly envPolicy?: CognitionEnvPolicy; readonly crossingAt?: string;
      readonly retrievability?: number; readonly canonicalOrigin?: CanonicalDerivationOrigin;
      readonly masteryInterval?: readonly [number, number];
    }
);
export type TextbookMasteryView = {
  readonly asOf: string;
  readonly blocks: readonly {
    readonly page: Pick<BusWitness, 'id' | 'rev' | 'accessEpoch'>; readonly blockId: string;
    readonly concepts: readonly TextbookMasteryConcept[];
  }[];
};
export type VerifiedConceptMasteryDetail = {
  readonly beliefState?: CognitionBeliefSummary['state'];
  readonly retrievability: number | null; readonly crossingAt?: string; readonly attempts: readonly Attempt[];
  readonly envPolicy?: CognitionEnvPolicy; readonly controlState?: CognitionControlState;
  readonly priorBelief?: CognitionPriorBeliefMeta;
  readonly masteryProbability?: number;
  readonly masteryInterval?: readonly [number, number];
  readonly stabilityDays?: number;
  readonly fitStatus?: ParameterFitStatus;
  readonly masteryCrossingAt?: string;
  readonly interferenceKind?: 'retrieval' | 'encoding';
  readonly crammingRisk?: boolean;
};

type ScoredEvent = Exclude<EvidenceEventV1, { readonly help_level: 'unknown' }>;
type Attempt = { readonly event: ScoredEvent; readonly anchor: TextbookMasteryEvidenceAnchor };
type Bucket = { readonly novelty: EvidenceEventV1['item_novelty']; readonly contextKey: string; readonly attempts: Map<string, Attempt> };
type ConceptBuckets = Map<string, Bucket>;
type AssistedDimensions = Map<string, Map<string, Set<string>>>;
type VerifiedBucketRow = { readonly bucket: Bucket; readonly row: CognitionOutput['state_vector'][number] };

const NOVELTY_RANK: Readonly<Record<EvidenceEventV1['item_novelty'], number>> = { same: 0, isomorphic: 1, transfer: 2 };
const eventKey = (id: string, rev: number) => JSON.stringify([id, rev]);
const contextKey = (rep?: string | null, ctx?: string | null, method?: string | null) =>
  JSON.stringify([rep ?? null, ctx ?? null, method ?? null]);
const bucketKey = (novelty: string, rep?: string | null, ctx?: string | null, method?: string | null) =>
  JSON.stringify([novelty, rep ?? null, ctx ?? null, method ?? null]);
const blockWitnesses = (block: TextbookMasteryBlock) => [block.page, ...(block.basis ?? [])];
const edgeWitnesses = (link: TextbookMasteryBlock['concepts'][number]) => [link.edge, ...link.basis];
const attemptWitnesses = ({ anchor }: Attempt) => [anchor.submission, anchor.question, ...anchor.basis];
const uniqueWitnesses = (refs: Iterable<BusWitness>) => [...new Map(Array.from(refs, ref => [witnessKey(ref), ref])).values()];

export function isLocalMasteryWitness(ref: BusWitness, scope: TextbookMasteryScope) {
  return (ref.mode === 'following' || ref.mode === 'pinned') &&
    DECIMAL_TICK_RE.test(ref.accessEpoch) && DECIMAL_TICK_RE.test(scope.clockWatermark) &&
    ref.learner === scope.learner && BigInt(ref.accessEpoch) <= BigInt(scope.clockWatermark);
}

function validAnchor(anchor: TextbookMasteryEvidenceAnchor, scope: TextbookMasteryScope, cutoff: number) {
  const { submission, question, basis, recordedAt, expiresAt, itemId, href } = anchor;
  return isAttemptEvidenceType(submission.type) && itemId.trim().length > 0 && /^\/(?!\/)[^\\\s]*$/u.test(href) &&
    DECIMAL_TICK_RE.test(recordedAt) && BigInt(recordedAt) <= BigInt(scope.clockWatermark) &&
    (expiresAt === undefined || cutoff < Date.parse(expiresAt)) &&
    [submission, question, ...basis].every(ref => isLocalMasteryWitness(ref, scope));
}

function witnessedIndependentCheck(
  event: EvidenceEventV2, witnesses: readonly BusWitness[], scope: TextbookMasteryScope, cutoff: number,
) {
  if (event.concept_ids.length !== 1 || event.exam_pacing || event.exam_pacing_item ||
      !(Date.parse(event.occurred_at) <= cutoff) || !witnesses.length || !witnesses.every(ref => isLocalMasteryWitness(ref, scope))) {
    return null;
  }
  if (event.context === 'memory_discrimination' && event.item_novelty === 'same') {
    const check = witnesses.find(w => w.type === 'learner.vocabEncounter' && w.id === event.ref && w.rev === event.rev);
    const turn = witnesses.find(w => w.type === 'activity.workbookAttempt');
    const paper = witnesses.find(w => w.type === 'activity.workbookPaper');
    return check && turn && paper && witnesses.some(w => w.id === event.concept_ids[0])
      ? { check, turn, href: `/papers/${paper.id}?attempt=${turn.id}` } : null;
  }
  if (event.method !== 'interactive_check') return null;
  const check = witnesses.find(w => w.type === 'activity.interactiveCheck' && w.id === event.ref && w.rev === event.rev);
  const turn = witnesses.find(w => w.type === 'activity.studyTurn');
  return check && turn ? { check, turn, href: '/companion' } : null;
}

function pairIndependentAttempts(batch: TextbookMasteryEvidenceBatch, scope: TextbookMasteryScope, cutoff: number) {
  const anchorsByKey = Map.groupBy(batch.anchors, ({ submission }) => eventKey(submission.id, submission.rev));
  const eventsByKey = Map.groupBy(
    batch.slice.events.map(event => ({ event, ...extractEventCoordinates(event) })),
    ({ baseId, rev }) => eventKey(baseId, rev),
  );
  const pairing = new Map<EvidenceEventV1, Attempt>();
  for (const [key, list] of eventsByKey) {
    const anchors = anchorsByKey.get(key);
    if (!anchors?.every(a => validAnchor(a, scope, cutoff))) continue;
    const byItem = new Map(anchors.map(a => [a.itemId, a]));
    if (byItem.size !== anchors.length) continue;
    // 一旦有题项坐标就只按题项对齐。旧版无坐标的整组必须等长才能按位置对齐。
    const explicit = list.some(e => e.itemId !== null);
    if (!explicit && list.length !== anchors.length) continue;
    list.forEach(({ event, itemId }, index) => {
      const anchor = explicit ? byItem.get(itemId ?? '') : anchors[index];
      if (!anchor || event.help_level !== 'independent') return;
      const ref = explicit || anchors.length > 1 ? JSON.stringify([anchor.submission.id, anchor.itemId]) : event.ref;
      pairing.set(event, { anchor, event: ref === event.ref ? event : { ...event, ref } });
    });
  }
  return pairing;
}

function evidenceBuckets(batch: TextbookMasteryEvidenceBatch, scope: TextbookMasteryScope, concepts: ReadonlySet<string>) {
  const { slice } = batch;
  const cutoff = Date.parse(scope.asOf);
  if (slice.as_of_at !== scope.asOf || slice.clock_watermark !== scope.clockWatermark ||
      !Number.isFinite(cutoff) || !DECIMAL_TICK_RE.test(scope.clockWatermark)) return null;

  const omissions = (slice.omissions ?? []) as readonly SliceOmission[];
  const pairing = pairIndependentAttempts(batch, scope, cutoff);
  const buckets = new Map<string, ConceptBuckets | null>();
  const unassignedOmission = omissions.some(om =>
    !slice.events.some(event => (eventAttributedKcIds(event) ?? event.concept_ids).length > 0 && omissionMatchesEvent(event, om)));
  const complete = batch.completeConceptIds && new Set(batch.completeConceptIds);
  for (const concept of concepts) if (complete ? !complete.has(concept) : unassignedOmission) buckets.set(concept, null);

  const sortedEvents = [...slice.events].sort((a, b) =>
    (Date.parse(a.occurred_at) - Date.parse(b.occurred_at)) || compareId(a.ref, b.ref) || compareId(JSON.stringify(a), JSON.stringify(b)));

  const seen = new Map<string, Attempt>();
  function insertAttempt(concept: string, attempt: Attempt): ConceptBuckets | null {
    const held = buckets.get(concept);
    if (held === null) return null;
    const { event } = attempt;
    const key = JSON.stringify([concept, event.ref]);
    const prior = seen.get(key);
    const dimension = bucketKey(event.item_novelty, event.representation, event.context, event.method);
    const byDimension = held ?? new Map<string, Bucket>();
    const bucket = byDimension.get(dimension) ?? {
      novelty: event.item_novelty, attempts: new Map<string, Attempt>(),
      contextKey: contextKey(event.representation, event.context, event.method),
    };
    if (prior && (!bucket.attempts.has(event.ref) || JSON.stringify(prior.event) !== JSON.stringify(event))) return null;
    seen.set(key, attempt);
    bucket.attempts.set(event.ref, attempt);
    return byDimension.set(dimension, bucket);
  }
  function addAttempt(concept: string, source: EvidenceEventV1): ConceptBuckets | null {
    const attempt = pairing.get(source);
    return eventHasScoredKcOutcome(source, concept) && attempt ? insertAttempt(concept, attempt) : null;
  }
  for (const event of sortedEvents) {
    if (!(Date.parse(event.occurred_at) <= cutoff)) continue;
    const attributed = (eventAttributedKcIds(event) ?? event.concept_ids).filter(concept => concepts.has(concept));
    if (eventIsOmitted(event, omissions)) {
      for (const concept of attributed) buckets.set(concept, null);
      continue;
    }
    if (event.help_level !== 'independent' || event.exam_pacing || event.exam_pacing_item) continue;
    for (const concept of attributed) {
      if (eventHasPositiveKcLink(event, concept)) buckets.set(concept, addAttempt(concept, event));
    }
  }
  const sortedAux = [...(batch.auxiliaryEvidence ?? [])].sort((a, b) =>
    (Date.parse(a.event.occurred_at) - Date.parse(b.event.occurred_at)) || compareId(a.event.ref, b.event.ref));
  for (const { event, witnesses } of sortedAux) {
    if (event.help_level !== 'independent') continue;
    const witnessed = witnessedIndependentCheck(event, witnesses, scope, cutoff);
    const concept = event.concept_ids[0];
    if (!witnessed || !concept || !concepts.has(concept) ||
        !eventHasPositiveKcLink(event, concept) || !eventHasScoredKcOutcome(event, concept)) continue;
    const attributed = eventAttributedKcIds(event);
    if (attributed && !attributed.includes(concept)) continue;
    const basis = witnesses.filter(w => w !== witnessed.check && w !== witnessed.turn);
    buckets.set(concept, insertAttempt(concept, {
      event,
      anchor: {
        submission: witnessed.check, question: witnessed.turn, basis,
        itemId: witnessed.check.id, href: witnessed.href, recordedAt: witnessed.check.accessEpoch,
      },
    }));
  }
  return buckets;
}

function verifiedRows(
  result: CognitionOutput | null,
  version: string,
  buckets: ReadonlyMap<string, ConceptBuckets | null>,
  assistedDimensions: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>,
) {
  const verified = new Map<string, readonly VerifiedBucketRow[]>();
  if (result?.method_version !== version) return verified;
  const byConcept = Map.groupBy(result.state_vector, row => row.concept_id);
  for (const [concept, byDimension] of buckets) {
    const rows = byConcept.get(concept);
    if (!byDimension || !rows) continue;
    const matched = new Map<Bucket, VerifiedBucketRow>();
    const matchedAssisted = new Set<string>();
    let invalid = false;
    for (const row of rows) {
      const dimension = bucketKey(row.item_novelty, row.representation, row.context, row.method);
      const bucket = byDimension.get(dimension);
      if (bucket) {
        const refs = new Map(row.evidence_refs.map(ref => [ref.ref, ref.rev]));
        if (row.state !== 'known' || row.uncertainty.kind !== 'interval' ||
            row.evidence_refs.length !== bucket.attempts.size || refs.size !== bucket.attempts.size ||
            ![...bucket.attempts].every(([ref, { event }]) => refs.get(ref) === event.rev) || matched.has(bucket)) {
          invalid = true;
          break;
        }
        matched.set(bucket, { bucket, row });
        continue;
      }
      const assistedRefs = assistedDimensions.get(concept)?.get(dimension);
      const rowRefKeys = new Set(row.evidence_refs.map(ref => eventKey(ref.ref, ref.rev)));
      if (!assistedRefs || row.state !== 'unknown' || row.uncertainty.kind !== 'unknown' ||
          row.uncertainty.reason !== 'missing-independent-scored-evidence' ||
          row.evidence_refs.length !== rowRefKeys.size || rowRefKeys.size !== assistedRefs.size ||
          ![...assistedRefs].every(key => rowRefKeys.has(key)) || matchedAssisted.has(dimension)) {
        invalid = true;
        break;
      }
      matchedAssisted.add(dimension);
    }
    if (!invalid && matched.size === byDimension.size && matched.size + matchedAssisted.size === rows.length) {
      verified.set(concept, [...matched.values()]);
    }
  }
  return verified;
}

function compareAttempts(attempt: Attempt, latest: Attempt, conceptId: string) {
  const elapsed = Date.parse(attempt.event.occurred_at) - Date.parse(latest.event.occurred_at);
  if (elapsed !== 0) return elapsed;
  const tickDiff = BigInt(attempt.anchor.recordedAt) - BigInt(latest.anchor.recordedAt);
  if (tickDiff !== 0n) return tickDiff > 0n ? 1 : -1;
  const aWeak = eventKcIsWeak(attempt.event, conceptId, MASTERY_CROSSING_PROBABILITY);
  const lWeak = eventKcIsWeak(latest.event, conceptId, MASTERY_CROSSING_PROBABILITY);
  return Number(aWeak) - Number(lWeak) || attempt.anchor.itemId.localeCompare(latest.anchor.itemId) ||
    compareId(attempt.event.ref, latest.event.ref);
}

function questionKey({ anchor: { question, itemId } }: Attempt) {
  return question.type === 'activity.workbookPaper' || question.type === 'activity.retentionPaper'
    ? JSON.stringify([question.id, itemId]) : question.id;
}

function reviewEvidence(
  conceptId: string, attempts: readonly Attempt[], claims: ReadonlyMap<string, readonly string[]>,
) {
  const recent = attempts.toSorted((a, b) => compareAttempts(b, a, conceptId)).slice(0, 8);
  const weak = ({ event }: Attempt) => {
    const signals = claims.get(eventKey(event.ref, event.rev)) ?? event.claim_ids;
    return eventKcIsWeak(event, conceptId, MASTERY_CROSSING_PROBABILITY) ||
      event.method === 'reference_peek' || signals.includes('signal:reference_peek') ||
      (event.confidence !== undefined && event.confidence <= 0.35) ||
      signals.some(signal => {
        if (!signal.startsWith('rebuttal:lucky_guess:')) return false;
        const target = signal.split(':').slice(3).join(':');
        return !target || target === conceptId;
      });
  };
  const [last, previous] = recent;
  if (!last || weak(last)) return { weak: true, confirmed: false };
  const latestRecorded = attempts.reduce((latest, row) => {
    const delta = BigInt(row.anchor.recordedAt) - BigInt(latest.anchor.recordedAt);
    return delta > 0n || (delta === 0n && compareAttempts(row, latest, conceptId) > 0) ? row : latest;
  }, last);
  if (weak(latestRecorded)) return { weak: true, confirmed: false };
  // Only consecutive attempts can witness delayed recall. Two weak results in eight still indicate instability.
  const key = questionKey(last);
  const confirmed = latestRecorded === last && !!previous && !weak(previous) &&
    BigInt(last.anchor.recordedAt) >= BigInt(previous.anchor.recordedAt) &&
    Date.parse(last.event.occurred_at) - Date.parse(previous.event.occurred_at) >= DAY_MS &&
    attempts.every(prior => prior === last || (key !== questionKey(prior) &&
      (last.anchor.promptGroup === undefined || last.anchor.promptGroup !== prior.anchor.promptGroup))) &&
    recent.filter(weak).length < 2;
  return { weak: false, confirmed };
}

function selectEffectiveBucket(entries: readonly VerifiedBucketRow[], latest: VerifiedBucketRow, weak: boolean) {
  if (entries.length === 1 || weak) return latest;
  const byContext = new Map<string, VerifiedBucketRow>();
  for (const entry of entries) {
    const held = byContext.get(entry.bucket.contextKey);
    if (!held || NOVELTY_RANK[entry.bucket.novelty] > NOVELTY_RANK[held.bucket.novelty]) byContext.set(entry.bucket.contextKey, entry);
  }
  return [...byContext.values()].reduce((weakest, entry) => ((entry.row.r_now ?? 1) < (weakest.row.r_now ?? 1) ? entry : weakest));
}

function conceptHistory(
  conceptId: string, entries: readonly VerifiedBucketRow[], scope: TextbookMasteryScope,
  allowed: (ref: BusWitness) => boolean, claims: ReadonlyMap<string, readonly string[]>,
  belief?: CognitionBeliefSummary,
) {
  const now = Date.parse(scope.asOf);
  if (entries.some(({ row }) => row.r_now === undefined || !(row.r_now >= 0 && row.r_now <= 1) ||
      (row.crossing_at !== undefined && !(Date.parse(row.crossing_at) >= now)))) return null;
  let latest: { attempt: Attempt; entry: VerifiedBucketRow } | undefined;
  const allAttempts: Attempt[] = [];
  const latestByQuestion = new Map<string, Attempt>();
  const newer = (a: Attempt, b?: Attempt) => !b || compareAttempts(a, b, conceptId) > 0;
  for (const entry of entries) {
    for (const attempt of entry.bucket.attempts.values()) {
      if (!attemptWitnesses(attempt).every(allowed)) return null;
      allAttempts.push(attempt);
      if (newer(attempt, latest?.attempt)) latest = { attempt, entry };
      const qKey = questionKey(attempt);
      if (newer(attempt, latestByQuestion.get(qKey))) latestByQuestion.set(qKey, attempt);
    }
  }
  if (!latest) return null;
  const review = reviewEvidence(conceptId, allAttempts, claims);
  const isWeak = review.weak || Boolean(belief?.control_state && (
    belief.control_state.cramming_risk || !review.confirmed ||
    (belief.probability ?? 0) < MASTERY_CROSSING_PROBABILITY
  ));
  const { row } = selectEffectiveBucket(entries, latest.entry, isWeak);
  // Either the effective axis or the aggregate concept can rule out a steady label.
  const axisInterval = row.uncertainty.kind === 'interval' ? [row.uncertainty.low, row.uncertainty.high] as const : undefined;
  const useAxis = wideMasteryInterval(axisInterval) || !belief?.interval;
  const interval = useAxis ? axisInterval : belief.interval;
  const probability = useAxis ? row.mastery_prob : belief.probability;
  const classified = classifyMasteryState({
    isWeak, retrievability: Math.min(row.r_now!, belief?.r_now ?? 1), interval, crossingAt: row.crossing_at, nowMs: now,
  });
  const state = classified === 'steady' && !review.confirmed ? 'fragile' : classified;

  function selectAnchor(): TextbookMasteryAnchor | undefined {
    let error: Attempt | undefined;
    let stable: Attempt | undefined;
    for (const attempt of latestByQuestion.values()) {
      if (eventKcIsWeak(attempt.event, conceptId, MASTERY_CROSSING_PROBABILITY)) {
        if (newer(attempt, error)) error = attempt;
        continue;
      }
      const { priorStable, question, submission } = attempt.anchor;
      if (!priorStable?.conceptIds.includes(conceptId) || !newer(attempt, stable)) continue;
      const { basis } = priorStable;
      if (basis.some(r => witnessKey(r) === witnessKey(question)) && basis.some(r => witnessKey(r) === witnessKey(submission)) &&
          basis.some(r => r.id === conceptId) && basis.some(r => r.type === 'activity.retentionPosttest') &&
          new Set(basis.filter(r => isAttemptEvidenceType(r.type)).map(r => r.id)).size >= 2 &&
          basis.every(r => isLocalMasteryWitness(r, scope) && allowed(r))) stable = attempt;
    }
    const selected = state === 'fragile' ? error : stable ?? error;
    if (!selected) return;
    const { submission, itemId, href } = selected.anchor;
    return {
      kind: selected === error ? 'recent-error' : 'prior-stable',
      submissionId: submission.id, submissionRev: submission.rev, occurredAt: selected.event.occurred_at, itemId, href,
    };
  }
  return { conceptId, state, anchor: selectAnchor(), row, interval, probability, attempts: allAttempts };
}

type Projection = { concept: TextbookMasteryConcept; detail: VerifiedConceptMasteryDetail };
function projectConcept(history: NonNullable<ReturnType<typeof conceptHistory>>, belief?: CognitionBeliefSummary): Projection {
  const { conceptId, state, anchor, row, attempts, interval, probability } = history;
  const crossingAt = belief?.control_state?.crossing_at ?? row.crossing_at;
  const canonicalOrigin = deriveCanonicalOrigin(belief?.env_policy);
  const priorBelief = extractPriorBeliefMeta(belief);
  const policy = belief?.env_policy ? { envPolicy: belief.env_policy } : {};
  const crossing = crossingAt ? { crossingAt } : {};
  const uncertainty = interval ? { masteryInterval: interval } : {};
  const fitStatus = readParameterFitStatus(belief?.parameter_fit?.fit_status);
  return {
    concept: {
      conceptId, state, ...(anchor ? { anchor } : {}), ...policy, ...crossing, ...uncertainty,
      ...(belief ? { retrievability: belief.r_now ?? row.r_now! } : {}),
      ...(canonicalOrigin ? { canonicalOrigin } : {}),
    },
    detail: {
      retrievability: row.r_now!, attempts, ...crossing, ...policy, ...uncertainty,
      ...(belief ? { beliefState: belief.state } : {}),
      ...(probability !== undefined ? { masteryProbability: probability } : {}),
      ...(row.stability_days !== undefined ? { stabilityDays: row.stability_days } : {}),
      ...(fitStatus ? { fitStatus } : {}),
      ...(belief?.state === 'observed' && belief.control_state ? { controlState: belief.control_state } : {}),
      ...(priorBelief ? { priorBelief } : {}),
    },
  };
}

function calculationEvidence(scope: TextbookMasteryScope, buckets: ReadonlyMap<string, ConceptBuckets | null>,
  batch: TextbookMasteryEvidenceBatch | null, concepts: ReadonlySet<string>) {
  const eventConcepts = new Map<ScoredEvent, string[]>();
  const usedWitnesses: BusWitness[] = [];
  const stabilityWitnesses: BusWitness[] = [];
  const auxiliaryWitnesses: BusWitness[] = [];
  for (const [concept, byDimension] of buckets) {
    byDimension?.forEach(({ attempts }) => {
      for (const attempt of attempts.values()) {
        const selected = eventConcepts.get(attempt.event);
        if (selected) selected.push(concept);
        else {
          eventConcepts.set(attempt.event, [concept]);
          usedWitnesses.push(...attemptWitnesses(attempt));
          stabilityWitnesses.push(...(attempt.anchor.priorStable?.basis.filter(ref => isLocalMasteryWitness(ref, scope)) ?? []));
        }
      }
    });
  }

  const events = [...eventConcepts];
  const assistedDimensions: AssistedDimensions = new Map();
  const trackAssisted = (ev: EvidenceEventV1, linked: readonly string[]) => {
    const dimension = bucketKey(ev.item_novelty, ev.representation, ev.context, ev.method);
    const refKey = eventKey(ev.ref, ev.rev);
    for (const concept of linked) {
      let byDimension = assistedDimensions.get(concept);
      if (!byDimension) assistedDimensions.set(concept, byDimension = new Map());
      let refs = byDimension.get(dimension);
      if (!refs) byDimension.set(dimension, refs = new Set());
      refs.add(refKey);
    }
  };
  const assistedOmissions = (batch?.slice.omissions ?? []) as readonly SliceOmission[];
  const cutoff = Date.parse(scope.asOf);
  for (const ev of batch?.slice.events ?? []) {
    if (ev.help_level === 'independent' || ev.help_level === 'unknown' || ev.exam_pacing || ev.exam_pacing_item ||
        !(Date.parse(ev.occurred_at) <= cutoff) || eventIsOmitted(ev, assistedOmissions)) continue;
    const linked = (eventAttributedKcIds(ev) ?? ev.concept_ids).filter(id => Boolean(buckets.get(id)?.size));
    if (linked.length) {
      events.push([ev, linked]);
      trackAssisted(ev, linked);
    }
  }

  for (const { event, witnesses } of batch?.auxiliaryEvidence ?? []) {
    if (event.help_level === 'independent' || event.help_level === 'unknown' || event.exam_pacing ||
        event.exam_pacing_item || !(Date.parse(event.occurred_at) <= cutoff) || !witnesses.length ||
        !witnesses.every(ref => isLocalMasteryWitness(ref, scope))) continue;
    const linked = event.concept_ids.filter(id => concepts.has(id));
    if (!linked.length) continue;
    events.push([event, linked]);
    trackAssisted(event, linked);
    auxiliaryWitnesses.push(...witnesses);
  }
  return {
    events, calculationWitnesses: uniqueWitnesses([...usedWitnesses, ...auxiliaryWitnesses]),
    stabilityWitnesses, auxiliaryWitnesses, assistedDimensions,
  };
}

function normalizeEvaluation(raw: TextbookMasteryEvaluation | CognitionOutput | null): TextbookMasteryEvaluation | null {
  if (raw === null) return null;
  if ('kind' in raw && (raw.kind === 'value' || raw.kind === 'failed' || raw.kind === 'revoked')) return raw;
  return { kind: 'value', output: raw };
}

export async function readConceptMastery(
  scope: TextbookMasteryScope, conceptIds: ReadonlySet<string>,
  displayWitnesses: readonly BusWitness[],
  evidence: TextbookMasteryEvidenceBatch | null,
  evaluator: TextbookMasteryEvaluator,
  fallback?: TextbookMasteryFallback,
) {
  const batch = conceptIds.size ? evidence : null;
  const coveredBuckets = batch ? evidenceBuckets(batch, scope, conceptIds) : null;
  const buckets = coveredBuckets ?? new Map<string, ConceptBuckets | null>();
  const { events, calculationWitnesses: attemptBasis, stabilityWitnesses, auxiliaryWitnesses, assistedDimensions } =
    calculationEvidence(scope, buckets, batch, conceptIds);
  const rebuttals = batch?.rebuttals?.filter(({ id, rev, data, witness }) =>
    Boolean(buckets.get(data.conceptId)?.size) && witness.type === cognitiveRebuttalType && witness.mode === 'following' &&
    witness.id === id && witness.rev === rev && isLocalMasteryWitness(witness, scope)) ?? [];
  const calculationWitnesses = uniqueWitnesses([...attemptBasis, ...rebuttals.map(r => r.witness)]);
  const batchV2 = batch?.slice as Partial<CanonicalEvidenceSliceV2> | undefined;
  const projectedEvents: EvidenceEventV1[] = events.map(([event, concept_ids]) => {
    const originalCount = new Set(event.concept_ids).size;
    return eventAttributedKcIds(event) !== null || originalCount <= 1
      ? { ...event, concept_ids }
      : { ...event, concept_ids, criteria: [buildFallbackCriterion(event, concept_ids, 1 / originalCount)] };
  });
  const retained = new Set<string>();
  const addCriteriaConcepts = (criteria?: readonly CriterionObservationV2[]) => {
    for (const criterion of criteria ?? []) for (const link of criterion.kc_links) retained.add(link.kc_id);
  };
  for (const event of batch?.slice.events ?? []) {
    for (const id of event.concept_ids) retained.add(id);
    for (const id of eventAttributedKcIds(event) ?? []) retained.add(id);
    addCriteriaConcepts((event as { readonly criteria?: readonly CriterionObservationV2[] }).criteria);
  }
  for (const candidate of batchV2?.candidate_pool ?? []) {
    for (const id of candidate.concept_ids) retained.add(id);
    for (const link of candidate.criteria ?? []) retained.add(link.kc_id);
  }
  for (const [event, linked] of events) {
    for (const id of event.concept_ids) retained.add(id);
    for (const id of linked) retained.add(id);
    addCriteriaConcepts((event as { readonly criteria?: readonly CriterionObservationV2[] }).criteria);
  }
  for (const { data } of rebuttals) retained.add(data.conceptId);
  for (const { event } of batch?.auxiliaryEvidence ?? []) {
    for (const id of event.concept_ids) retained.add(id);
    for (const id of eventAttributedKcIds(event) ?? []) retained.add(id);
  }
  const conceptGraph = batchV2?.concept_graph ? trimConceptGraphNodes(batchV2.concept_graph, retained) : undefined;
  const wireSlice = buildCanonicalEvidenceSliceV2({
    as_of_at: scope.asOf, clock_watermark: scope.clockWatermark,
    authorization: batchV2?.authorization ?? { purpose: [scope.purpose], recipient_id: scope.recipientId, inputs: [] },
    ...(conceptGraph ? { concept_graph: conceptGraph } : {}),
    events: projectedEvents, rebuttals,
    constraints: batch?.slice.constraints ?? { budget_min: null, locks: [], deadlines: [] },
    candidate_pool: batch?.slice.candidate_pool ?? [],
  });
  const claims = new Map(wireSlice.events.map(event => [eventKey(event.ref, event.rev), event.claim_ids]));
  const evaluation = events.length ? normalizeEvaluation(await evaluator.evaluate(wireSlice, calculationWitnesses)) : null;
  const result = evaluation?.kind === 'value' ? evaluation.output : null;
  const derivationUnavailable = evaluation?.kind === 'failed';
  const beliefsByKc = indexBeliefsByKc(result);
  const forecastWitnesses = derivationUnavailable
    ? (fallback?.forecasts ?? []).flatMap(signal =>
      (signal.basisWitnesses ?? []).filter(witness => isLocalMasteryWitness(witness, scope)))
    : [];
  const witnesses = uniqueWitnesses([
    ...displayWitnesses, ...calculationWitnesses, ...stabilityWitnesses, ...forecastWitnesses,
  ]);
  const current = new Set((witnesses.length ? await evaluator.reopen(witnesses) : []).map(witnessKey));
  const allowed = (ref: BusWitness) => current.has(witnessKey(ref));
  const allowedRefKeys = new Set<string>();
  for (const ref of witnesses) if (allowed(ref)) allowedRefKeys.add(`${ref.id}:${ref.rev}:${ref.type ?? ''}`);
  const fallbackAuthorized = rebuttals.every(({ witness }) => allowed(witness)) &&
    auxiliaryWitnesses.every(allowed);

  const projections = new Map<string, Projection>();
  if (derivationUnavailable && !fallbackAuthorized) {
    // Rebuttal or auxiliary witnesses revoked: refuse fallback entirely instead of resurrecting evidence.
  } else if (derivationUnavailable) {
    const fallbackAttempts: ConceptAttemptEvidence[] = [];
    const attemptsByConcept = new Map<string, Attempt[]>();
    const incompleteConceptIds = new Set<string>();
    for (const [concept, byDimension] of buckets) {
      if (!byDimension) {
        incompleteConceptIds.add(concept);
        continue;
      }
      const attempts = [...byDimension.values()].flatMap(bucket => [...bucket.attempts.values()]);
      if (!attempts.length) continue;
      if (!attempts.every(attempt => attemptWitnesses(attempt).every(allowed))) {
        incompleteConceptIds.add(concept);
        continue;
      }
      attemptsByConcept.set(concept, attempts);
      for (const attempt of attempts) {
        const event = attempt.event as ScoredEvent & { readonly criteria?: readonly CriterionObservationV2[] };
        const criteria = Array.isArray(event.criteria) ? event.criteria : undefined;
        fallbackAttempts.push({
          conceptId: concept as FactId,
          submission: {
            id: attempt.anchor.submission.id, rev: attempt.anchor.submission.rev,
            type: attempt.anchor.submission.type ?? '',
          },
          questionId: attempt.anchor.question.id,
          itemId: attempt.anchor.itemId,
          occurredAt: attempt.event.occurred_at,
          recordedTick: attempt.anchor.recordedAt,
          outcome: eventKcOutcome(attempt.event, concept),
          ...(attempt.event.score_norm !== undefined ? { scoreNorm: attempt.event.score_norm } : {}),
          exposure: attempt.event.help_level === 'independent' ? 'independent' : 'exposed',
          ...(attempt.anchor.submission.type === 'activity.workbookCorrection' ? { evidenceKind: 'correction' as const } : {}),
          basisRefs: [attempt.anchor.submission, attempt.anchor.question, ...attempt.anchor.basis].map(ref => ({
            id: ref.id, rev: ref.rev, type: ref.type ?? '',
          })),
          ...(criteria ? { criteria } : {}),
        });
      }
    }
    const allowedForecasts = (fallback?.forecasts ?? []).filter(signal => {
      if (!DECIMAL_TICK_RE.test(signal.observedThrough)) return false;
      if (!(signal.basisWitnesses ?? []).every(witness =>
        isLocalMasteryWitness(witness, scope) && allowed(witness))) return false;
      const attempts = attemptsByConcept.get(signal.conceptId);
      if (!attempts?.length) return false;
      const coverage = attempts.reduce((max, attempt) => {
        const tick = BigInt(attempt.anchor.recordedAt);
        return tick > max ? tick : max;
      }, 0n);
      if (BigInt(signal.observedThrough) > coverage) return false;
      return signal.basisRefs.every(ref => allowedRefKeys.has(`${ref.id}:${ref.rev}:${ref.type}`));
    });
    const fallbackMastery = projectBatchConceptMastery({
      asOf: scope.asOf, conceptIds: [...conceptIds].map(id => id as FactId), attempts: fallbackAttempts, incompleteConceptIds,
      ...(allowedForecasts.length ? { forecasts: allowedForecasts } : {}),
      ...(fallback?.activeMisconceptionConceptIds
        ? { activeMisconceptionConceptIds: fallback.activeMisconceptionConceptIds } : {}),
    });
    for (const [concept, view] of fallbackMastery) {
      if (!conceptIds.has(concept)) continue;
      const attempts = attemptsByConcept.get(concept) ?? [];
      if (view.status === 'unknown' && !attempts.length) continue;
      const unconfirmed = view.status === 'steady' && !reviewEvidence(concept, attempts, claims).confirmed;
      const conceptProjection: TextbookMasteryConcept = view.status === 'unknown'
        ? { conceptId: concept, state: 'unknown',
            reason: view.reason === 'incomplete-coverage' ? 'unavailable' : 'no-independent-evidence' }
        : {
            conceptId: concept, state: unconfirmed ? 'fragile' : view.status === 'fading' ? 'decaying' : view.status,
            ...(view.retrievability !== null ? { retrievability: view.retrievability } : {}),
            ...(view.masteryCrossingAt ? { crossingAt: view.masteryCrossingAt } : {}),
            ...(view.masteryInterval ? { masteryInterval: view.masteryInterval } : {}),
          };
      const detail: VerifiedConceptMasteryDetail = {
        retrievability: view.retrievability, attempts,
        ...(view.beliefState ? { beliefState: view.beliefState } : {}),
        ...(view.masteryCrossingAt ? { crossingAt: view.masteryCrossingAt, masteryCrossingAt: view.masteryCrossingAt } : {}),
        ...(view.masteryInterval ? { masteryInterval: view.masteryInterval } : {}),
        ...(view.fitStatus ? { fitStatus: view.fitStatus } : {}),
        ...(view.stabilityDays !== undefined ? { stabilityDays: view.stabilityDays } : {}),
        ...(view.interferenceKind ? { interferenceKind: view.interferenceKind } : {}),
        ...(view.crammingRisk === true ? { crammingRisk: true } : {}),
      };
      projections.set(concept, { concept: conceptProjection, detail });
    }
  } else {
    const currentResult = rebuttals.every(({ witness }) => allowed(witness)) &&
      auxiliaryWitnesses.every(allowed) ? result : null;
    for (const [concept, entries] of verifiedRows(currentResult, evaluator.methodVersion, buckets, assistedDimensions)) {
      const belief = beliefsByKc.get(concept);
      const history = conceptHistory(concept, entries, scope, allowed, claims, belief);
      if (history) projections.set(concept, projectConcept(history, belief));
    }
  }

  return {
    allowed,
    calculationWitnesses,
    derivationUnavailable,
    detail: (conceptId: string): VerifiedConceptMasteryDetail | undefined => projections.get(conceptId)?.detail,
    concept: (conceptId: string): TextbookMasteryConcept => projections.get(conceptId)?.concept ?? {
      conceptId, state: 'unknown',
      reason: coveredBuckets && !coveredBuckets.has(conceptId) &&
        (!batch?.slice.omissions?.length || batch.completeConceptIds?.includes(conceptId))
        ? 'no-independent-evidence' : 'unavailable',
    },
  };
}

export async function projectTextbookMastery(
  request: TextbookMasteryRequest,
  evidence: TextbookMasteryEvidenceBatch | null,
  evaluator: TextbookMasteryEvaluator,
): Promise<TextbookMasteryView> {
  const { blocks, ...scope } = request;
  const local = (ref: BusWitness) => isLocalMasteryWitness(ref, scope);
  const visibleBlocks = blocks.filter(b => blockWitnesses(b).every(local)).map(b => ({
    ...b, concepts: b.concepts.filter(l => l.basis.some(r => r.id === l.conceptId) && edgeWitnesses(l).every(local)),
  }));
  const conceptIds = new Set(visibleBlocks.flatMap(b => b.concepts.map(l => l.conceptId)));
  const display = visibleBlocks.flatMap(b => [...blockWitnesses(b), ...b.concepts.flatMap(edgeWitnesses)]);
  const { allowed, concept } = await readConceptMastery(scope, conceptIds, display, evidence, evaluator);
  return {
    asOf: scope.asOf,
    blocks: visibleBlocks.flatMap(block => {
      if (!blockWitnesses(block).every(allowed)) return [];
      const concepts = new Set(block.concepts.filter(l => edgeWitnesses(l).every(allowed)).map(l => l.conceptId));
      const { id, rev, accessEpoch } = block.page;
      return [{ page: { id, rev, accessEpoch }, blockId: block.blockId, concepts: [...concepts].map(concept) }];
    }),
  };
}
