import type { BusWitness, CanonicalEvidenceSliceV1, CanonicalEvidenceSliceV2, EvidenceEventV1, EvidenceEventV2, LearnerId, Tick } from '@mangekyo/kernel';
import { buildCanonicalEvidenceSliceV2, eventAttributionStatus } from './evidence-slice-v2.ts';
import { isAttemptEvidenceType } from './memory-evidence.ts';
import {
  eventAttributedKcIds, eventHasPositiveKcLink, eventHasScoredKcOutcome, eventIsOmitted, eventKcIsWeak,
  omissionMatchesEvent, parseEventRefKey, type SliceOmission,
} from '../evidence-refs.ts';
import {
  defaultRetentionMethod, readPythonRetentionMethod, type CognitionControlState, type CognitionEnvPolicy,
  type CognitionOutput, type CognitionPriorBeliefMeta, type PythonRetentionMethod,
} from './retention.ts';
import {
  buildFallbackCriterion, classifyMasteryState, compareId, DECIMAL_TICK_RE, deriveCanonicalOrigin,
  extractEventCoordinates, extractPriorBeliefMeta, indexBeliefsByKc, MASTERY_CROSSING_PROBABILITY,
  type CanonicalDerivationOrigin,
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
  readonly href: string; readonly recordedAt: Tick; readonly expiresAt?: string;
  readonly basis: readonly BusWitness[];
  readonly priorStable?: { readonly conceptIds: readonly string[]; readonly basis: readonly [BusWitness, ...BusWitness[]] };
};
export type TextbookMasteryEvidenceBatch = {
  readonly slice: CanonicalEvidenceSliceV1 | CanonicalEvidenceSliceV2;
  readonly anchors: readonly TextbookMasteryEvidenceAnchor[];
  readonly completeConceptIds?: readonly string[];
};
export type TextbookMasteryEvaluator = {
  readonly methodVersion?: string;
  derive(scope: TextbookMasteryScope, method: PythonRetentionMethod, slice: CanonicalEvidenceSliceV1, witnesses: readonly BusWitness[]): Promise<CognitionOutput | null>;
  reopen(scope: TextbookMasteryScope, witnesses: readonly BusWitness[]): Promise<readonly BusWitness[]>;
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
  readonly retrievability: number; readonly crossingAt?: string; readonly attempts: readonly Attempt[];
  readonly envPolicy?: CognitionEnvPolicy; readonly controlState?: CognitionControlState;
  readonly priorBelief?: CognitionPriorBeliefMeta;
};

type ScoredEvent = Exclude<EvidenceEventV1, { readonly help_level: 'unknown' }>;
type Attempt = { readonly event: ScoredEvent; readonly anchor: TextbookMasteryEvidenceAnchor };
type Bucket = { readonly dimensions: string; readonly novelty: EvidenceEventV1['item_novelty']; readonly contextKey: string; readonly attempts: Map<string, Attempt> };
type ConceptBuckets = Map<string, Bucket>;
type VerifiedBucketRow = { readonly bucket: Bucket; readonly row: CognitionOutput['state_vector'][number] };

const NOVELTY_RANK: Readonly<Record<EvidenceEventV1['item_novelty'], number>> = { same: 0, isomorphic: 1, transfer: 2 };
const witnessKey = (ref: BusWitness) => JSON.stringify([ref.learner, ref.id, ref.rev, ref.accessEpoch, ref.mode, ref.type]);
const eventKey = (id: string, rev: number) => JSON.stringify([id, rev]);
const contextKey = (rep?: string | null, ctx?: string | null, method?: string | null) => JSON.stringify([rep ?? null, ctx ?? null, method ?? null]);
const bucketKey = (novelty: string, rep?: string | null, ctx?: string | null, method?: string | null) => JSON.stringify([novelty, rep ?? null, ctx ?? null, method ?? null]);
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

function evidenceBuckets(batch: TextbookMasteryEvidenceBatch, scope: TextbookMasteryScope, concepts: ReadonlySet<string>) {
  const { slice } = batch;
  const cutoff = Date.parse(scope.asOf);
  if (slice.as_of_at !== scope.asOf || slice.clock_watermark !== scope.clockWatermark ||
      !Number.isFinite(cutoff) || !DECIMAL_TICK_RE.test(scope.clockWatermark)) return null;

  const omissions = (slice.omissions ?? []) as readonly SliceOmission[];
  const anchorsByKey = new Map<string, TextbookMasteryEvidenceAnchor[] | null>();
  for (const anchor of batch.anchors) {
    const key = eventKey(anchor.submission.id, anchor.submission.rev);
    if (!validAnchor(anchor, scope, cutoff)) { anchorsByKey.set(key, null); continue; }
    const held = anchorsByKey.get(key);
    if (held === null) continue;
    anchorsByKey.set(key, held?.some(p => p.itemId === anchor.itemId) ? null : [...(held ?? []), anchor]);
  }

  const eventCoords = new Map<EvidenceEventV1, ReturnType<typeof extractEventCoordinates>>();
  const eventsByKey = new Map<string, EvidenceEventV1[]>();
  for (const event of slice.events) {
    const coords = extractEventCoordinates(event as EvidenceEventV1 & { fact_ref?: { id?: unknown; rev?: unknown }; item_id?: unknown });
    eventCoords.set(event, coords);
    const key = eventKey(coords.baseId, coords.rev);
    eventsByKey.set(key, [...(eventsByKey.get(key) ?? []), event]);
  }

  const pairing = new Map<EvidenceEventV1, TextbookMasteryEvidenceAnchor | null>();
  for (const [key, list] of eventsByKey) {
    const anchors = anchorsByKey.get(key);
    if (!anchors) { for (const e of list) pairing.set(e, null); continue; }
    const byItem = new Map(anchors.map(a => [a.itemId, a]));
    if (list.some(e => eventCoords.get(e)!.itemId !== null)) {
      for (const e of list) pairing.set(e, byItem.get(eventCoords.get(e)!.itemId ?? '') ?? null);
    } else if (list.length === anchors.length) {
      list.forEach((e, i) => pairing.set(e, anchors[i] ?? null));
    } else {
      for (const e of list) pairing.set(e, null);
    }
  }

  const buckets = new Map<string, ConceptBuckets | null>();
  const unassignedOmission = omissions.some(om =>
    !slice.events.some(event => (eventAttributedKcIds(event) ?? event.concept_ids).length > 0 && omissionMatchesEvent(event, om)));
  const complete = batch.completeConceptIds && new Set(batch.completeConceptIds);
  for (const concept of concepts) if (complete ? !complete.has(concept) : unassignedOmission) buckets.set(concept, null);

  const sortedEvents = [...slice.events].sort((a, b) =>
    (Date.parse(a.occurred_at) - Date.parse(b.occurred_at)) || compareId(a.ref, b.ref) || compareId(JSON.stringify(a), JSON.stringify(b)));

  const conceptRefs = new Map<string, Map<string, string>>();
  for (const event of sortedEvents) {
    if (!(Date.parse(event.occurred_at) <= cutoff)) continue;
    const attributed = eventAttributedKcIds(event) ?? event.concept_ids;
    if (eventIsOmitted(event, omissions)) {
      for (const concept of attributed) if (concepts.has(concept)) buckets.set(concept, null);
      continue;
    }
    if (event.help_level !== 'independent' || event.exam_pacing || event.exam_pacing_item) continue;
    const anchor = pairing.get(event) ?? null;
    const coords = eventCoords.get(event)!;
    const compositeKey = coords.itemId !== null || (anchorsByKey.get(eventKey(coords.baseId, coords.rev))?.length ?? 0) > 1;
    const calcEvent: ScoredEvent = anchor && compositeKey ? { ...event, ref: JSON.stringify([anchor.submission.id, anchor.itemId]) } : event;
    const dimension = bucketKey(calcEvent.item_novelty, calcEvent.representation, calcEvent.context, calcEvent.method);
    const ctxKey = contextKey(calcEvent.representation, calcEvent.context, calcEvent.method);

    for (const concept of attributed) {
      if (!concepts.has(concept) || !eventHasPositiveKcLink(event, concept)) continue;
      if (!eventHasScoredKcOutcome(event, concept) || !anchor) { buckets.set(concept, null); continue; }
      let byDimension = buckets.get(concept);
      if (byDimension === null) continue;
      if (!byDimension) { byDimension = new Map(); buckets.set(concept, byDimension); }
      let refs = conceptRefs.get(concept);
      if (!refs) { refs = new Map(); conceptRefs.set(concept, refs); }
      const priorDim = refs.get(calcEvent.ref);
      if (priorDim !== undefined && priorDim !== dimension) { buckets.set(concept, null); continue; }
      let bucket = byDimension.get(dimension);
      if (!bucket) { bucket = { dimensions: dimension, novelty: calcEvent.item_novelty, contextKey: ctxKey, attempts: new Map() }; byDimension.set(dimension, bucket); }
      const prior = bucket.attempts.get(calcEvent.ref);
      if (prior && JSON.stringify(prior.event) !== JSON.stringify(calcEvent)) { buckets.set(concept, null); continue; }
      refs.set(calcEvent.ref, dimension);
      bucket.attempts.set(calcEvent.ref, { event: calcEvent, anchor });
    }
  }
  return buckets;
}

function verifiedRows(result: CognitionOutput | null, version: string, buckets: ReadonlyMap<string, ConceptBuckets | null>) {
  const matched = new Map<string, Map<string, VerifiedBucketRow> | null>();
  if (result?.method_version !== version) return new Map<string, readonly VerifiedBucketRow[]>();
  for (const row of result.state_vector) {
    const byDimension = buckets.get(row.concept_id);
    if (!byDimension) continue;
    const held = matched.get(row.concept_id);
    if (held === null) continue;
    const dimensions = bucketKey(row.item_novelty, row.representation, row.context, row.method);
    const bucket = byDimension.get(dimensions);
    const refs = new Map(row.evidence_refs.map(ref => [ref.ref, ref.rev]));
    const ok = Boolean(bucket) && row.state === 'known' && row.uncertainty.kind === 'interval' &&
      row.evidence_refs.length === bucket!.attempts.size && refs.size === bucket!.attempts.size &&
      [...bucket!.attempts].every(([ref, { event }]) => refs.get(ref) === event.rev);
    if (!ok || held?.has(dimensions)) { matched.set(row.concept_id, null); continue; }
    const next = held ?? new Map<string, VerifiedBucketRow>();
    next.set(dimensions, { bucket: bucket!, row });
    matched.set(row.concept_id, next);
  }
  const verified = new Map<string, readonly VerifiedBucketRow[]>();
  for (const [concept, byDimension] of buckets) {
    const rows = byDimension?.size ? matched.get(concept) : undefined;
    if (rows && byDimension && rows.size === byDimension.size) verified.set(concept, [...rows.values()]);
  }
  return verified;
}

function newer(attempt: Attempt, latest: Attempt | undefined, conceptId: string) {
  if (!latest) return true;
  const elapsed = Date.parse(attempt.event.occurred_at) - Date.parse(latest.event.occurred_at);
  if (elapsed !== 0) return elapsed > 0;
  const tickDiff = BigInt(attempt.anchor.recordedAt) - BigInt(latest.anchor.recordedAt);
  if (tickDiff !== 0n) return tickDiff > 0n;
  const aWeak = eventKcIsWeak(attempt.event, conceptId, MASTERY_CROSSING_PROBABILITY);
  const lWeak = eventKcIsWeak(latest.event, conceptId, MASTERY_CROSSING_PROBABILITY);
  return aWeak !== lWeak ? aWeak : attempt.anchor.itemId.localeCompare(latest.anchor.itemId) > 0;
}

function selectEffectiveBucket(conceptId: string, entries: readonly VerifiedBucketRow[], latest: Attempt, latestBucket: Bucket): VerifiedBucketRow {
  if (entries.length === 1) return entries[0]!;
  if (eventKcIsWeak(latest.event, conceptId, MASTERY_CROSSING_PROBABILITY)) {
    return entries.find(e => e.bucket.dimensions === latestBucket.dimensions) ?? entries[0]!;
  }
  const byContext = new Map<string, VerifiedBucketRow>();
  for (const entry of entries) {
    const held = byContext.get(entry.bucket.contextKey);
    if (!held || NOVELTY_RANK[entry.bucket.novelty] > NOVELTY_RANK[held.bucket.novelty]) byContext.set(entry.bucket.contextKey, entry);
  }
  return [...byContext.values()].reduce((weakest, entry) => ((entry.row.r_now ?? 1) < (weakest.row.r_now ?? 1) ? entry : weakest));
}

function projectConcept(conceptId: string, entries: readonly VerifiedBucketRow[], scope: TextbookMasteryScope, allowed: (ref: BusWitness) => boolean) {
  const now = Date.parse(scope.asOf);
  if (entries.some(({ row }) => row.state !== 'known' || row.r_now === undefined || !(row.r_now >= 0 && row.r_now <= 1) ||
      (row.crossing_at !== undefined && !(Date.parse(row.crossing_at) >= now)))) return null;
  let latest: Attempt | undefined;
  let latestBucket: Bucket | undefined;
  const allAttempts: Attempt[] = [];
  const latestByQuestion = new Map<string, Attempt>();
  for (const { bucket } of entries) {
    for (const attempt of bucket.attempts.values()) {
      allAttempts.push(attempt);
      if (newer(attempt, latest, conceptId)) { latest = attempt; latestBucket = bucket; }
      const q = attempt.anchor.question;
      const qKey = q.type === 'activity.workbookPaper' || q.type === 'activity.retentionPaper' ? `${q.id}#${attempt.anchor.itemId}` : q.id;
      if (newer(attempt, latestByQuestion.get(qKey), conceptId)) latestByQuestion.set(qKey, attempt);
    }
  }
  if (!latest || !latestBucket) return null;
  const { row } = selectEffectiveBucket(conceptId, entries, latest, latestBucket);
  let error: Attempt | undefined;
  let stable: Attempt | undefined;
  for (const attempt of latestByQuestion.values()) {
    if (eventKcIsWeak(attempt.event, conceptId, MASTERY_CROSSING_PROBABILITY)) {
      if (newer(attempt, error, conceptId)) error = attempt;
      continue;
    }
    const { priorStable, question, submission } = attempt.anchor;
    if (!priorStable?.conceptIds.includes(conceptId) || !newer(attempt, stable, conceptId)) continue;
    const { basis } = priorStable;
    if (basis.some(r => witnessKey(r) === witnessKey(question)) && basis.some(r => witnessKey(r) === witnessKey(submission)) &&
        basis.some(r => r.id === conceptId) && basis.some(r => r.type === 'activity.retentionPosttest') &&
        new Set(basis.filter(r => isAttemptEvidenceType(r.type)).map(r => r.id)).size >= 2 &&
        basis.every(r => isLocalMasteryWitness(r, scope) && allowed(r))) stable = attempt;
  }

  const state = classifyMasteryState({ isWeak: eventKcIsWeak(latest.event, conceptId, MASTERY_CROSSING_PROBABILITY), retrievability: row.r_now!, crossingAt: row.crossing_at, nowMs: now });
  const selected = state === 'fragile' ? error : stable ?? error;
  const concept: TextbookMasteryConcept = selected
    ? {
        conceptId, state,
        anchor: {
          kind: eventKcIsWeak(selected.event, conceptId, MASTERY_CROSSING_PROBABILITY) ? 'recent-error' : 'prior-stable',
          submissionId: selected.anchor.submission.id, submissionRev: selected.anchor.submission.rev,
          occurredAt: selected.event.occurred_at, itemId: selected.anchor.itemId, href: selected.anchor.href,
        },
      }
    : { conceptId, state };
  return { concept, detail: { retrievability: row.r_now!, ...(row.crossing_at ? { crossingAt: row.crossing_at } : {}), attempts: allAttempts } };
}

export async function readConceptMastery(
  scope: TextbookMasteryScope, conceptIds: ReadonlySet<string>,
  displayWitnesses: readonly BusWitness[],
  evidence: TextbookMasteryEvidenceBatch | null,
  evaluator: TextbookMasteryEvaluator,
) {
  const version = evaluator.methodVersion ?? defaultRetentionMethod;
  const method = readPythonRetentionMethod(version);
  const batch = method && conceptIds.size ? evidence : null;
  const coveredBuckets = batch ? evidenceBuckets(batch, scope, conceptIds) : null;
  const buckets = coveredBuckets ?? new Map<string, ConceptBuckets | null>();

  const eventConcepts = new Map<ScoredEvent, string[]>();
  const usedWitnesses: BusWitness[] = [];
  const stabilityWitnesses: BusWitness[] = [];
  for (const [concept, byDimension] of buckets) {
    if (!byDimension) continue;
    for (const bucket of byDimension.values()) {
      for (const attempt of bucket.attempts.values()) {
        const selected = eventConcepts.get(attempt.event);
        if (selected) selected.push(concept);
        else {
          eventConcepts.set(attempt.event, [concept]);
          usedWitnesses.push(...attemptWitnesses(attempt));
          stabilityWitnesses.push(...(attempt.anchor.priorStable?.basis.filter(ref => isLocalMasteryWitness(ref, scope)) ?? []));
        }
      }
    }
  }

  const events = [...eventConcepts].map(([event, concept_ids]) => {
    const originalCount = new Set(event.concept_ids).size;
    return eventAttributedKcIds(event) !== null || originalCount <= 1
      ? { ...event, concept_ids }
      : { ...event, concept_ids, criteria: [buildFallbackCriterion(event, concept_ids, 1 / originalCount)] };
  });
  const assistedOmissions = (batch?.slice.omissions ?? []) as readonly SliceOmission[];
  const assistedEvents: (ScoredEvent & { readonly criteria?: readonly Record<string, unknown>[] })[] = [];
  for (const ev of batch?.slice.events ?? []) {
    if (ev.help_level === 'independent' || ev.help_level === 'unknown' || ev.exam_pacing || ev.exam_pacing_item ||
        !(Date.parse(ev.occurred_at) <= Date.parse(scope.asOf)) || eventIsOmitted(ev, assistedOmissions)) continue;
    const linked = (eventAttributedKcIds(ev) ?? ev.concept_ids).filter(id => Boolean(buckets.get(id)?.size));
    if (!linked.length) continue;
    const origCount = new Set(ev.concept_ids).size;
    assistedEvents.push(eventAttributedKcIds(ev) !== null || origCount <= 1
      ? { ...ev, concept_ids: linked }
      : { ...ev, concept_ids: linked, criteria: [buildFallbackCriterion(ev, linked, 1 / origCount)] });
  }

  const calculationWitnesses = uniqueWitnesses(usedWitnesses);
  const batchV2 = batch?.slice as Partial<CanonicalEvidenceSliceV2> | undefined;
  const v2Events: EvidenceEventV2[] = [...events, ...assistedEvents].map(ev => {
    const ext = ev as ScoredEvent & Partial<Pick<EvidenceEventV2, 'fact_ref' | 'attribution_status' | 'criteria' | 'item_id' | 'item_model'>>;
    return {
      ...ev,
      fact_ref: ext.fact_ref ?? { id: parseEventRefKey(ev.ref).baseId, rev: ev.rev },
      attribution_status: ext.attribution_status ?? eventAttributionStatus({ concept_ids: ev.concept_ids, ...(ext.criteria ? { criteria: ext.criteria } : {}) }),
    } as EvidenceEventV2;
  });

  const wireSlice = buildCanonicalEvidenceSliceV2({
    as_of_at: scope.asOf, clock_watermark: scope.clockWatermark,
    authorization: batchV2?.authorization ?? { purpose: [scope.purpose], recipient_id: scope.recipientId, inputs: [] },
    ...(batchV2?.concept_graph ? { concept_graph: batchV2.concept_graph } : {}),
    events: v2Events, constraints: batch?.slice.constraints ?? { budget_min: null, locks: [], deadlines: [] },
    candidate_pool: batch?.slice.candidate_pool ?? [],
  });
  const result = batch && method && events.length
    ? await evaluator.derive(scope, method, wireSlice as unknown as CanonicalEvidenceSliceV1, calculationWitnesses) : null;
  const beliefsByKc = indexBeliefsByKc(result);
  const witnesses = uniqueWitnesses([...displayWitnesses, ...calculationWitnesses, ...stabilityWitnesses]);
  const current = new Set((witnesses.length ? await evaluator.reopen(scope, witnesses) : []).map(witnessKey));
  const allowed = (ref: BusWitness) => current.has(witnessKey(ref));

  const projections = new Map<string, TextbookMasteryConcept>();
  const details = new Map<string, VerifiedConceptMasteryDetail>();
  for (const [concept, entries] of verifiedRows(result, version, buckets)) {
    if (!entries.every(({ bucket }) => [...bucket.attempts.values()].every(a => attemptWitnesses(a).every(allowed)))) continue;
    const projected = projectConcept(concept, entries, scope, allowed);
    if (!projected) continue;
    const belief = beliefsByKc.get(concept);
    const crossingAt = belief?.control_state?.crossing_at ?? projected.detail.crossingAt;
    const retrievability = belief?.r_now ?? (belief ? projected.detail.retrievability : undefined);
    const canonicalOrigin = deriveCanonicalOrigin(belief?.env_policy);
    const priorBelief = extractPriorBeliefMeta(belief);
    projections.set(concept, {
      ...projected.concept,
      ...(belief?.env_policy ? { envPolicy: belief.env_policy } : {}),
      ...(crossingAt ? { crossingAt } : {}),
      ...(retrievability !== undefined ? { retrievability } : {}),
      ...(canonicalOrigin ? { canonicalOrigin } : {}),
    });
    details.set(concept, {
      ...projected.detail,
      ...(crossingAt ? { crossingAt } : {}),
      ...(belief?.env_policy ? { envPolicy: belief.env_policy } : {}),
      ...(belief?.control_state ? { controlState: belief.control_state } : {}),
      ...(priorBelief ? { priorBelief } : {}),
    });
  }

  return {
    allowed,
    detail: (conceptId: string): VerifiedConceptMasteryDetail | undefined => details.get(conceptId),
    concept: (conceptId: string): TextbookMasteryConcept => projections.get(conceptId) ?? {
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
