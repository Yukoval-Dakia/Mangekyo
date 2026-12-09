import type {
  CanonicalEvidenceSliceV1, CanonicalEvidenceSliceV2, ConceptGraphEdgeV2, ConceptGraphNodeV2,
  CriterionKcLinkV2, CriterionObservationV2, EvidenceCandidateV2, EvidenceEventV1, EvidenceEventV2,
  EvidenceFactRefV2,
} from '@mangekyo/kernel';
import {
  cognitiveRebuttal, cognitiveRebuttalType, type CognitiveRebuttal, type CognitiveRebuttalKind, type CognitiveRebuttalRecord,
} from '../cognitive-rebuttal-values.ts';
import { eventAttributedKcIds, eventSourceKey, parseEventRefKey, type SliceOmission } from '../evidence-refs.ts';
import { compareId, ERROR_STAGE_ORDER } from './mastery.ts';

export { eventAttributedKcIds, eventKcOutcome, eventKcPartialScore, type SliceOmission } from '../evidence-refs.ts';
export {
  cognitiveRebuttal, cognitiveRebuttalType, type CognitiveRebuttal, type CognitiveRebuttalKind, type CognitiveRebuttalRecord,
} from '../cognitive-rebuttal-values.ts';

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
    readonly state?: string; readonly outcome?: string; readonly earned?: number | null; readonly errorStage?: string;
    /** 主观/审美/立意维度（保持 unknown）。硬阻断：此类条目永不被投影进 cognition@6.1 掌握度折算。 */
    readonly ungradable?: boolean;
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

const VALID_ERROR_STAGES = new Set<string>(ERROR_STAGE_ORDER);

/** Project formal-assessment criterion outcomes paired with frozen release criteria into canonical V2 observations. */
export function formalItemCriteriaV2(
  outcomes: readonly FormalCriterionOutcomeLike[],
  releaseCriteria?: readonly FormalReleaseCriterionLike[],
): FormalItemAssessmentProjection {
  const byId = new Map((releaseCriteria ?? []).map(c => [c.criterionId, c]));
  const criteria: CriterionObservationV2[] = [];
  const scoredIds = new Set<string>();
  const stages = new Set<NonNullable<CriterionObservationV2['error_stage']>>();
  let totalEarned = 0;
  let totalMaximum = 0;
  let hasIncompleteOutcome = false;

  for (const entry of outcomes) {
    if (!entry.criterionId) continue;
    // 硬守卫：ungradable 维度永不进入掌握度折算——既不投影知识点归因也不计分；
    // 若数据声称对 ungradable 维度打了分（伪总分），直接拒绝整条投影。
    if (entry.ungradable === true) {
      const earnedValue = typeof entry.earned === 'number' && Number.isFinite(entry.earned) ? entry.earned : null;
      if ((entry.state ?? entry.outcome) === 'scored' || (earnedValue !== null && earnedValue !== 0)) {
        throw new Error(`ungradable 维度 ${entry.criterionId} 禁止携带分数进入 cognition@6.1 掌握度折算。`);
      }
      continue;
    }
    const rel = byId.get(entry.criterionId);
    const maxRaw = rel?.maximum ?? entry.maximum ?? null;
    const maximum = typeof maxRaw === 'number' && Number.isFinite(maxRaw) ? maxRaw : null;
    const earned = typeof entry.earned === 'number' && Number.isFinite(entry.earned) ? entry.earned : null;
    const state = entry.state ?? entry.outcome;
    let critOutcome: CriterionObservationV2['outcome'] = 'unknown';
    let scoreNorm: number | undefined;
    if (state === 'scored' && maximum !== null && maximum > 0 && earned !== null) {
      scoreNorm = Math.min(1, Math.max(0, earned / maximum));
      critOutcome = earned >= maximum ? 'correct' : earned > 0 ? 'partial' : 'incorrect';
      totalEarned += Math.min(maximum, Math.max(0, earned));
      totalMaximum += maximum;
      scoredIds.add(entry.criterionId);
    } else if (state === 'correct' || state === 'incorrect') {
      critOutcome = state;
    } else if (state !== 'qualitative') {
      hasIncompleteOutcome = true;
    }
    const kcLinks: CriterionKcLinkV2[] = (rel?.kcLinks ?? entry.kcLinks ?? [])
      .filter(l => l.kcId && Number.isFinite(l.weight) && l.weight >= 0 && l.weight <= 1)
      .map(l => ({ kc_id: l.kcId, weight: l.weight, role: l.role, source: l.source }))
      .sort((a, b) => compareId(a.kc_id, b.kc_id));
    const interaction = rel?.interaction ?? entry.interaction;
    const stage = (critOutcome === 'incorrect' || critOutcome === 'partial') && entry.errorStage && VALID_ERROR_STAGES.has(entry.errorStage)
      ? (entry.errorStage as NonNullable<CriterionObservationV2['error_stage']>) : undefined;
    if (stage) stages.add(stage);
    criteria.push({
      criterion_id: entry.criterionId,
      input_refs: (rel?.inputs ?? entry.inputs ?? []).map(i => ({ slot_id: i.slotId, path: i.path })),
      earned, maximum, outcome: critOutcome,
      ...(scoreNorm !== undefined ? { score_norm: scoreNorm } : {}),
      ...(interaction === 'conjunctive' || interaction === 'compensatory' ? { interaction } : {}),
      kc_links: kcLinks,
      evaluator: rel?.evaluator ?? entry.evaluator ?? { id: 'workbook-formal-assessment', version: '1' },
      ...(stage ? { error_stage: stage } : {}),
    });
  }

  const expectedScored = (releaseCriteria ?? []).filter(c => c.maximum !== null && c.maximum > 0);
  const allScoredComplete = !hasIncompleteOutcome && totalMaximum > 0 && (
    releaseCriteria?.length ? expectedScored.length > 0 && expectedScored.every(c => scoredIds.has(c.criterionId)) : scoredIds.size > 0
  );
  let outcome: FormalItemAssessmentProjection['outcome'] = 'unknown';
  let scoreNorm: number | null = null;
  if (allScoredComplete) {
    scoreNorm = Math.min(1, Math.max(0, totalEarned / totalMaximum));
    outcome = totalEarned >= totalMaximum ? 'correct' : totalEarned > 0 ? 'partial' : 'incorrect';
  } else if (!hasIncompleteOutcome && !expectedScored.length) {
    if (criteria.some(c => c.outcome === 'incorrect')) outcome = 'incorrect';
    else if (criteria.some(c => c.outcome === 'correct')) outcome = 'correct';
  }
  const errorStage = (outcome === 'incorrect' || outcome === 'partial') && stages.size === 1 ? [...stages][0] : undefined;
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

const normalizeEvent = (event: EvidenceEventV2): EvidenceEventV2 => ({
  ...event,
  fact_ref: eventFactRef(event),
  attribution_status: event.attribution_status ?? eventAttributionStatus(event),
});

export const cognitiveRebuttalSignal = (kind: CognitiveRebuttalKind, rebuttalId: string) => `rebuttal:${kind}:${rebuttalId}`;

const eventTargetsConcept = (event: EvidenceEventV2, conceptId: string) =>
  event.concept_ids.includes(conceptId) || Boolean(event.criteria?.some(c => c.kc_links.some(l => l.kc_id === conceptId)));
const eventMatchesSubmission = (event: EvidenceEventV2, targetId: string) =>
  event.ref === targetId || eventFactRef(event).id === targetId;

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
    const { kind, conceptId, targetSubmissionId: targetId, declaredAt } = r.data;
    const signal = cognitiveRebuttalSignal(kind, r.id);
    if (kind === 'lucky_guess' || kind === 'execution_slip') {
      const want = (o: string) =>
        kind === 'lucky_guess' ? o === 'correct' || o === 'partial' : o === 'incorrect' || o === 'partial';
      const indepIdx = out.flatMap((e, idx) => (e.help_level === 'independent' && want(e.outcome) ? [idx] : []));
      const bySub = targetId ? indepIdx.filter(i => eventMatchesSubmission(out[i]!, targetId)) : [];
      const byBoth = targetId ? bySub.filter(i => eventTargetsConcept(out[i]!, conceptId)) : [];
      const matched = targetId ? (byBoth.length ? byBoth : bySub) : indepIdx.filter(i => eventTargetsConcept(out[i]!, conceptId));
      if (matched.length) {
        const declMs = Date.parse(declaredAt);
        const pick = targetId
          ? matched
          : [matched.filter(i => !Number.isFinite(declMs) || Date.parse(out[i]!.occurred_at) <= declMs).at(-1) ?? matched.at(-1)!];
        for (const idx of pick) {
          const ev = out[idx]!;
          if (ev.help_level !== 'unknown' && !ev.claim_ids.includes(signal)) {
            out[idx] = { ...ev, claim_ids: [...ev.claim_ids, signal] };
          }
        }
        continue;
      }
    }
    out.push({
      ref: r.id, rev: r.rev, fact_ref: { id: r.id, rev: r.rev }, occurred_at: declaredAt,
      concept_ids: [conceptId], item_novelty: 'same', help_level: 'independent', outcome: 'unknown',
      claim_ids: [signal], attribution_status: 'single_kc_fallback',
    });
  }
  return out;
}

/** Assemble a deterministic CanonicalEvidenceSliceV2 with canonical ordering and deduplicated concept graph. */
export function buildCanonicalEvidenceSliceV2(input: CanonicalEvidenceSliceV2Input): CanonicalEvidenceSliceV2 {
  const baseEvents = input.events.map(normalizeEvent).sort(compareEventTime);
  const events = (
    input.rebuttals?.length
      ? projectCognitiveRebuttalsIntoEvents(baseEvents, input.rebuttals, input.as_of_at)
      : baseEvents
  ).sort(compareEventTime);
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
    events: slice.events.map(event => normalizeEvent(event as unknown as EvidenceEventV2)),
    ...(slice.omissions?.length ? { omissions: slice.omissions as readonly SliceOmission[] } : {}),
    constraints: slice.constraints,
    candidate_pool: slice.candidate_pool,
  });
}
