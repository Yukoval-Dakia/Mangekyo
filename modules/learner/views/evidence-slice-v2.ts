import type {
  CanonicalEvidenceSliceV1, CanonicalEvidenceSliceV2, ConceptGraphEdgeV2, ConceptGraphNodeV2,
  CriterionKcLinkV2, CriterionObservationV2, EvidenceCandidateV2, EvidenceEventV1, EvidenceEventV2,
  EvidenceFactRefV2,
} from '@mangekyo/kernel';
import {
  cognitiveRebuttalSignal, type CognitiveRebuttal, type CognitiveRebuttalRecord,
} from './cognitive-rebuttal-values.ts';
import { eventAttributedKcIds, eventSourceKey, parseEventRefKey, type SliceOmission } from './evidence-refs.ts';
import { compareId, ERROR_STAGE_ORDER, num } from './mastery.ts';

export { eventAttributedKcIds, eventKcOutcome, eventKcPartialScore, type SliceOmission } from './evidence-refs.ts';
export {
  cognitiveRebuttalSignal, cognitiveRebuttalType, type CognitiveRebuttal, type CognitiveRebuttalKind, type CognitiveRebuttalRecord,
} from './cognitive-rebuttal-values.ts';

export type EvidenceSliceAuthorizationV2 = CanonicalEvidenceSliceV2['authorization'];
export type FormalReleaseCriterionLike = {
  readonly criterionId: string;
  readonly maximum: number | null;
  readonly inputs: readonly { readonly slotId: string; readonly path: string }[];
  readonly evaluator: { readonly id: string; readonly version: string };
  readonly kcLinks?: readonly { readonly kcId: string; readonly weight: number; readonly role: CriterionKcLinkV2['role']; readonly source: CriterionKcLinkV2['source'] }[];
  readonly interaction?: CriterionObservationV2['interaction'];
};
export type FormalCriterionOutcomeLike = Pick<FormalReleaseCriterionLike, 'criterionId' | 'kcLinks' | 'interaction'> &
  Partial<Pick<FormalReleaseCriterionLike, 'maximum' | 'evaluator' | 'inputs'>> & {
    readonly ungradable?: boolean;
    readonly state?: string; readonly outcome?: string; readonly earned?: number | null; readonly errorStage?: string;
  };
export type FormalItemAssessmentProjection = {
  readonly criteria: readonly CriterionObservationV2[];
  readonly outcome: 'correct' | 'incorrect' | 'partial' | 'unknown';
  readonly scoreNorm: number | null;
  readonly errorStage?: NonNullable<CriterionObservationV2['error_stage']>;
};
export type CanonicalEvidenceSliceV2Input = Omit<CanonicalEvidenceSliceV2, 'schema_version'> & {
  readonly rebuttals?: readonly CognitiveRebuttalRecord[];
};

const hasScoreLoss = (outcome: CriterionObservationV2['outcome']) => outcome === 'incorrect' || outcome === 'partial';
const scoredResult = (earned: number, maximum: number) => ({
  outcome: earned >= maximum ? 'correct' : earned > 0 ? 'partial' : 'incorrect',
  scoreNorm: Math.min(1, Math.max(0, earned / maximum)),
  earned: Math.min(maximum, Math.max(0, earned)), maximum,
} as const);

function projectCriterion(entry: FormalCriterionOutcomeLike, release?: FormalReleaseCriterionLike) {
  const maximum = num(release ? release.maximum : entry.maximum);
  const earned = num(entry.earned);
  const state = entry.state ?? entry.outcome;
  const score = state === 'scored' && maximum !== null && maximum > 0 && earned !== null ? scoredResult(earned, maximum) : undefined;
  const outcome = score?.outcome ?? (state === 'correct' || state === 'incorrect' ? state : 'unknown');
  const interaction = release?.interaction ?? entry.interaction;
  const stage = hasScoreLoss(outcome) && ERROR_STAGE_ORDER.find(s => s === entry.errorStage);
  const criterion: CriterionObservationV2 = {
    criterion_id: entry.criterionId,
    input_refs: (release?.inputs ?? entry.inputs ?? []).map(i => ({ slot_id: i.slotId, path: i.path })),
    earned, maximum, outcome,
    ...(score && { score_norm: score.scoreNorm }),
    ...((interaction === 'conjunctive' || interaction === 'compensatory') && { interaction }),
    kc_links: (release?.kcLinks ?? entry.kcLinks ?? [])
      .filter(l => l.kcId && Number.isFinite(l.weight) && l.weight >= 0 && l.weight <= 1)
      .map(l => ({ kc_id: l.kcId, weight: l.weight, role: l.role, source: l.source }))
      .sort((a, b) => compareId(a.kc_id, b.kc_id)),
    evaluator: release?.evaluator ?? entry.evaluator ?? { id: 'workbook-formal-assessment', version: '1' },
    ...(stage && { error_stage: stage }),
  };
  return { criterion, score, state };
}

/** Project formal-assessment criterion outcomes paired with frozen release criteria into canonical V2 observations. */
export function formalItemCriteriaV2(
  outcomes: readonly FormalCriterionOutcomeLike[],
  releaseCriteria?: readonly FormalReleaseCriterionLike[],
): FormalItemAssessmentProjection {
  const byId = new Map<string, FormalReleaseCriterionLike>();
  const missing = new Set<string>();
  for (const release of releaseCriteria ?? []) {
    byId.set(release.criterionId, release);
    if ((release.maximum ?? 0) > 0) missing.add(release.criterionId);
  }
  const useScores = !byId.size || missing.size > 0;
  const criteria: CriterionObservationV2[] = [];
  const stages = new Set<NonNullable<CriterionObservationV2['error_stage']>>();
  let totalEarned = 0;
  let totalMaximum = 0;
  const unscored = new Set<CriterionObservationV2['outcome']>();
  for (const entry of outcomes) {
    if (!entry.criterionId) continue;
    if (entry.ungradable || entry.state === 'ungradable' || entry.outcome === 'ungradable') {
      if (entry.state === 'scored' || entry.outcome === 'scored' || entry.earned != null) {
        throw new Error(`ungradable 维度 ${entry.criterionId} 禁止携带分数进入 cognition@6.1 掌握度折算。`);
      }
      continue;
    }
    const { criterion, score, state } = projectCriterion(entry, byId.get(entry.criterionId));
    criteria.push(criterion);
    if (criterion.error_stage) stages.add(criterion.error_stage);
    if (score) {
      totalEarned += score.earned;
      totalMaximum += score.maximum;
      missing.delete(entry.criterionId);
    } else if (state !== 'qualitative') unscored.add(criterion.outcome);
  }
  if (missing.size || unscored.has('unknown')) return { criteria, outcome: 'unknown', scoreNorm: null };
  const fallback = unscored.has('incorrect') ? 'incorrect' : unscored.has('correct') ? 'correct' : 'unknown';
  const { outcome, scoreNorm } = useScores && totalMaximum > 0
    ? scoredResult(totalEarned, totalMaximum) : { outcome: fallback, scoreNorm: null } as const;
  const errorStage = hasScoreLoss(outcome) && stages.size === 1 ? [...stages][0] : undefined;
  return { criteria, outcome, scoreNorm, ...(errorStage ? { errorStage } : {}) };
}

const eventFactRef = (event: { readonly ref: string; readonly rev: number; readonly fact_ref?: EvidenceFactRefV2 }): EvidenceFactRefV2 =>
  event.fact_ref ?? { id: parseEventRefKey(event.ref).baseId, rev: event.rev };

export function eventAttributionStatus(event: {
  readonly concept_ids: readonly string[];
  readonly criteria?: readonly CriterionObservationV2[];
}): EvidenceEventV2['attribution_status'] {
  if (eventAttributedKcIds(event) !== null) return 'criterion';
  return event.concept_ids.length === 1 ? 'single_kc_fallback' : event.concept_ids.length > 1 ? 'question_fallback' : 'unknown';
}

function compareEventTime(left: EvidenceEventV2, right: EvidenceEventV2): number {
  const lt = Date.parse(left.occurred_at);
  const rt = Date.parse(right.occurred_at);
  if (Number.isFinite(lt) && Number.isFinite(rt) && lt !== rt) return lt - rt;
  return compareId(left.occurred_at, right.occurred_at) || compareId(eventSourceKey(left), eventSourceKey(right)) ||
    compareId(left.ref, right.ref) || compareId(JSON.stringify(left), JSON.stringify(right));
}

type SliceEvent = EvidenceEventV1 & Partial<Pick<
  EvidenceEventV2, 'fact_ref' | 'attribution_status' | 'criteria' | 'item_id' | 'item_model'
>>;
const normalizeEvent = (event: SliceEvent): EvidenceEventV2 => ({
  ...event,
  fact_ref: eventFactRef(event),
  attribution_status: event.attribution_status ?? eventAttributionStatus(event),
});


const eventTargetsConcept = (event: Pick<EvidenceEventV2, 'concept_ids' | 'criteria'>, conceptId: string) =>
  event.concept_ids.includes(conceptId) || Boolean(event.criteria?.some(c => c.kc_links.some(l => l.kc_id === conceptId)));
const eventConceptCount = (event: EvidenceEventV2) => {
  const ids = new Set(event.concept_ids);
  for (const criterion of event.criteria ?? []) for (const link of criterion.kc_links) ids.add(link.kc_id);
  return ids.size;
};
function targetMatchesEvent(event: Pick<EvidenceEventV2, 'ref' | 'rev' | 'fact_ref' | 'item_id'>, targetId: string): boolean {
  if (event.ref === targetId || eventFactRef(event).id === targetId) return true;
  const hash = targetId.indexOf('#');
  if (hash <= 0) return false;
  const [submissionId, targetItemId] = [targetId.slice(0, hash), targetId.slice(hash + 1)];
  if (eventFactRef(event).id !== submissionId) return false;
  return event.item_id === targetItemId || event.ref === JSON.stringify([submissionId, targetItemId]);
}
type RebuttalEvent = Pick<EvidenceEventV2, 'ref' | 'rev' | 'fact_ref' | 'item_id' | 'concept_ids' | 'criteria' |
  'help_level' | 'occurred_at'> & { readonly outcome: EvidenceEventV2['outcome'] | 'partial' };

export function rebuttalTargets(events: readonly RebuttalEvent[], data: CognitiveRebuttal): number[] {
  const { kind, targetSubmissionId: targetId, conceptId, declaredAt } = data;
  if (kind !== 'lucky_guess' && kind !== 'execution_slip') return [];
  const outcomes = [kind === 'lucky_guess' ? 'correct' : 'incorrect', 'partial'];
  const candidates = events.flatMap((event, index) => {
    if (event.help_level !== 'independent' || !outcomes.includes(event.outcome)) return [];
    if (targetId && !targetMatchesEvent(event, targetId)) return [];
    return [index];
  });
  const matches = candidates.filter(i => eventTargetsConcept(events[i]!, conceptId));
  if (targetId) return matches;
  if (!matches.length) return [];
  const at = Date.parse(declaredAt);
  return [matches.findLast(i => !Number.isFinite(at) || Date.parse(events[i]!.occurred_at) <= at) ?? matches.at(-1)!];
}

/** Deterministically project structured learner cognitive rebuttals into CanonicalEvidenceSliceV2 events without mutating scores. */
export function projectCognitiveRebuttalsIntoEvents(
  events: readonly EvidenceEventV2[],
  rebuttals: readonly CognitiveRebuttalRecord[],
  asOfAt?: string,
): EvidenceEventV2[] {
  if (!rebuttals.length) return [...events];
  const asOfMs = asOfAt ? Date.parse(asOfAt) : Number.NaN;
  const out: EvidenceEventV2[] = [...events];
  const sorted = [...rebuttals]
    .filter(r => !Number.isFinite(asOfMs) || Date.parse(r.data.declaredAt) <= asOfMs)
    .sort((a, b) => Date.parse(a.data.declaredAt) - Date.parse(b.data.declaredAt) || compareId(a.id, b.id));
  for (const r of sorted) {
    const { kind, conceptId, declaredAt } = r.data;
    const signal = cognitiveRebuttalSignal(kind, r.id);
    const targets = rebuttalTargets(out, r.data);
    if (!targets.length) out.push({
      ref: r.id, rev: r.rev, fact_ref: { id: r.id, rev: r.rev }, occurred_at: declaredAt,
      concept_ids: [conceptId], item_novelty: 'same', help_level: 'independent', outcome: 'unknown',
      claim_ids: [signal], attribution_status: 'single_kc_fallback',
    });
    for (const index of targets) {
      const event = out[index]!;
      const scopedSignal = eventConceptCount(event) > 1 ? cognitiveRebuttalSignal(kind, r.id, conceptId) : signal;
      if (event.help_level !== 'independent' || event.claim_ids.includes(scopedSignal)) continue;
      out[index] = { ...event, claim_ids: [...event.claim_ids, scopedSignal] };
    }
  }
  return out;
}

/** Drop evidence-free, edge-free orphan concept nodes while retaining every evidence node and edge component. */
export function trimConceptGraphNodes(
  graph: NonNullable<CanonicalEvidenceSliceV2['concept_graph']>,
  evidenceConceptIds: Iterable<string>,
): NonNullable<CanonicalEvidenceSliceV2['concept_graph']> {
  const known = new Set(graph.nodes.map(node => node.kc_id));
  const keep = new Set<string>();
  for (const id of evidenceConceptIds) if (known.has(id)) keep.add(id);
  const edges = graph.edges.filter(edge => known.has(edge.from_kc_id) && known.has(edge.to_kc_id));
  for (const edge of edges) {
    keep.add(edge.from_kc_id);
    keep.add(edge.to_kc_id);
  }
  return { nodes: graph.nodes.filter(node => keep.has(node.kc_id)), edges };
}

/** Assemble a deterministic CanonicalEvidenceSliceV2 with canonical ordering and deduplicated concept graph. */
export function buildCanonicalEvidenceSliceV2(
  input: Omit<CanonicalEvidenceSliceV2Input, 'events'> & { readonly events: readonly SliceEvent[] },
): CanonicalEvidenceSliceV2 {
  const baseEvents = input.events.map(normalizeEvent).sort(compareEventTime);
  const events = input.rebuttals?.length
    ? projectCognitiveRebuttalsIntoEvents(baseEvents, input.rebuttals, input.as_of_at).sort(compareEventTime)
    : baseEvents;
  let conceptGraph: CanonicalEvidenceSliceV2['concept_graph'];
  if (input.concept_graph) {
    const nodesById = new Map<string, ConceptGraphNodeV2>();
    for (const node of input.concept_graph.nodes) if (!nodesById.has(node.kc_id)) nodesById.set(node.kc_id, { ...node });
    const edgeKeys = new Set<string>();
    const edges: ConceptGraphEdgeV2[] = [];
    const sortedEdges = [...input.concept_graph.edges].sort((a, b) =>
      compareId(a.from_kc_id, b.from_kc_id) || compareId(a.to_kc_id, b.to_kc_id) || compareId(a.kind, b.kind));
    for (const edge of sortedEdges) {
      const key = JSON.stringify([edge.from_kc_id, edge.to_kc_id, edge.kind]);
      if (!edgeKeys.has(key)) { edgeKeys.add(key); edges.push(edge); }
    }
    conceptGraph = { nodes: [...nodesById.values()].sort((a, b) => compareId(a.kc_id, b.kc_id)), edges };
  }
  return {
    schema_version: 'v2',
    clock_watermark: input.clock_watermark,
    as_of_at: input.as_of_at,
    authorization: input.authorization,
    ...(conceptGraph ? { concept_graph: conceptGraph } : {}),
    events,
    ...(input.omissions?.length ? { omissions: input.omissions } : {}),
    constraints: input.constraints,
    candidate_pool: input.candidate_pool,
  };
}

/** Reduce a V2 slice to the V1-shaped payload. */
export function adaptV2SliceToV1(slice: CanonicalEvidenceSliceV2): CanonicalEvidenceSliceV1 {
  const omissions = slice.omissions as readonly SliceOmission[] | undefined;
  return {
    clock_watermark: slice.clock_watermark,
    as_of_at: slice.as_of_at,
    events: slice.events.map(({ attribution_status: _a, item_model: _m, ...rest }) => rest as unknown as EvidenceEventV1),
    ...(omissions?.length ? { omissions: omissions as unknown as NonNullable<CanonicalEvidenceSliceV1['omissions']> } : {}),
    constraints: slice.constraints,
    candidate_pool: slice.candidate_pool.map(({ item_model: _m, ...rest }: EvidenceCandidateV2) =>
      rest as unknown as CanonicalEvidenceSliceV1['candidate_pool'][number]),
  };
}

/** Lift a legacy V1 slice into V2 without inventing criteria. */
export function adaptV1SliceToV2(slice: CanonicalEvidenceSliceV1, authorization: EvidenceSliceAuthorizationV2): CanonicalEvidenceSliceV2 {
  return buildCanonicalEvidenceSliceV2({
    clock_watermark: slice.clock_watermark,
    as_of_at: slice.as_of_at,
    authorization,
    events: slice.events,
    ...(slice.omissions?.length ? { omissions: slice.omissions as readonly SliceOmission[] } : {}),
    constraints: slice.constraints,
    candidate_pool: slice.candidate_pool,
  });
}
