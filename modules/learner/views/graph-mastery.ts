import type { BusWitness, CanonicalEvidenceSliceV2, FactId, Revision } from '@mangekyo/kernel';
import type { KnowledgeGraphEdge } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { evidenceTime } from './memory-evidence.ts';
import type { CognitionBeliefSummary, ParameterFitStatus } from './retention.ts';
import { trimConceptGraphNodes } from './evidence-slice-v2.ts';
import {
  isLocalMasteryWitness, readConceptMastery,
  type TextbookMasteryEvaluator, type TextbookMasteryEvidenceBatch, type TextbookMasteryFallback, type TextbookMasteryScope,
} from './textbook-mastery.ts';
import {
  cognitionEdgeWeight, DECIMAL_TICK_RE, masteryCrossing, num, projectInterference, toGraphMasteryStatus, type GraphMasteryStatus,
} from './mastery.ts';

export function graphMasteryConceptGraph(
  conceptIds: readonly string[], edges: readonly KnowledgeGraphEdge[],
  retainConceptIds?: Iterable<string>,
): NonNullable<CanonicalEvidenceSliceV2['concept_graph']> {
  const kept = new Set(conceptIds);
  const nodes = conceptIds.map(kc_id => ({ kc_id, kli_profile: 'procedural_fluency' as const }));
  // cognition@6.1 对混淆与对比关系使用同一双轨计算，v2 线协议统一为 confuses_with。
  const mapped = edges.flatMap(({ id, rev, kind, fromId, toId, weight, confidence, verified }) => {
    if (kind !== 'confusable' && kind !== 'contrasts_with') return [];
    if (fromId === toId || !kept.has(fromId) || !kept.has(toId)) return [];
    return [{
      from_kc_id: fromId, to_kc_id: toId, kind: 'confuses_with' as const,
      weight: cognitionEdgeWeight(num(weight) ?? confidence), verified, ref: { id, rev },
    }];
  });
  if (retainConceptIds === undefined) return { nodes, edges: mapped };
  const retain = new Set<string>();
  for (const id of retainConceptIds) if (kept.has(id)) retain.add(id);
  for (const { fromId, toId } of edges) {
    if (fromId !== toId && kept.has(fromId) && kept.has(toId)) {
      retain.add(fromId);
      retain.add(toId);
    }
  }
  return trimConceptGraphNodes({ nodes, edges: mapped }, retain);
}

export type GraphConceptNodeInput = {
  readonly conceptId: string;
  readonly witness?: BusWitness;
  readonly basis?: readonly BusWitness[];
  readonly proof?: readonly BusWitness[];
};

export type GraphConceptMasteryRequest = TextbookMasteryScope & {
  readonly concepts: readonly GraphConceptNodeInput[];
  readonly fallback?: TextbookMasteryFallback;
};
export type GraphConceptMasteryEvaluator = TextbookMasteryEvaluator;

export type GraphConceptEvidenceRef = {
  readonly id: FactId;
  readonly rev: Revision;
  readonly type?: string;
  readonly occurredAt: string;
  readonly itemId: string;
  readonly href: string;
};

export type GraphConceptMasteryNode = {
  readonly conceptId: string;
  readonly status: GraphMasteryStatus;
  readonly retrievability: number | null;
  readonly stabilityDays?: number;
  readonly crammingRisk?: boolean;
  readonly beliefState?: CognitionBeliefSummary['state'];
  readonly interferenceKind?: 'retrieval' | 'encoding';
  readonly fitStatus?: ParameterFitStatus;
  readonly masteryInterval?: readonly [number, number];
  readonly masteryProbability?: number;
  readonly masteryCrossingAt?: string;
  readonly independentAttempts: number;
  readonly lastEvidenceAt: string | null;
  readonly recentEvidenceRefs: readonly GraphConceptEvidenceRef[];
  readonly reason?: 'no-independent-evidence' | 'unavailable';
};

export type GraphConceptMasteryView = {
  readonly asOf: string;
  readonly concepts: readonly GraphConceptMasteryNode[];
  readonly basis?: readonly BusWitness[];
  readonly derivationUnavailable?: boolean;
};

const emptyNode = (conceptId: string): GraphConceptMasteryNode => ({
  conceptId, status: 'unknown', retrievability: null, independentAttempts: 0, lastEvidenceAt: null, recentEvidenceRefs: [],
});

/** Batch-decorates knowledge graph concept nodes with authorized read-time mastery. */
export async function projectGraphConceptMastery(
  request: GraphConceptMasteryRequest,
  evidence: TextbookMasteryEvidenceBatch | null,
  evaluator: GraphConceptMasteryEvaluator,
): Promise<GraphConceptMasteryView> {
  const { concepts: input, fallback, ...scope } = request;
  const nodes = new Map<string, BusWitness[]>();
  for (const node of input) {
    if (typeof node.conceptId !== 'string' || !node.conceptId.trim() || node.conceptId.includes('\0')) continue;
    const witnesses = [node.witness, ...(node.basis ?? []), ...(node.proof ?? [])].filter(Boolean) as BusWitness[];
    if (witnesses.length) nodes.set(node.conceptId, [...(nodes.get(node.conceptId) ?? []), ...witnesses]);
    else if (!nodes.has(node.conceptId)) nodes.set(node.conceptId, []);
  }
  const ids = [...nodes.keys()];
  const empty = { asOf: scope.asOf, concepts: ids.map(emptyNode) };
  if (!ids.length || !scope.purpose.trim() || !scope.recipientId.trim() ||
      !Number.isFinite(evidenceTime(scope.asOf)) || !DECIMAL_TICK_RE.test(scope.clockWatermark)) return empty;

  const localNodes = new Map([...nodes].map(([id, ws]) => [id, ws.every(ref => isLocalMasteryWitness(ref, scope)) ? ws : null] as const));
  const validIds = ids.filter(id => localNodes.get(id) !== null);
  if (!validIds.length) return empty;
  const read = await readConceptMastery(
    scope, new Set(validIds), validIds.flatMap(id => localNodes.get(id) ?? []), evidence, evaluator, fallback,
  );
  return {
    asOf: scope.asOf,
    ...(read.calculationWitnesses.length ? { basis: read.calculationWitnesses } : {}),
    ...(read.derivationUnavailable ? { derivationUnavailable: true } : {}),
    concepts: ids.map(conceptId => {
      const witnesses = localNodes.get(conceptId);
      if (!witnesses?.every(read.allowed)) return emptyNode(conceptId);
      const projection = read.concept(conceptId);
      const detail = read.detail(conceptId);
      if (!detail) return projection.state === 'unknown'
        ? { ...emptyNode(conceptId), reason: projection.reason } : emptyNode(conceptId);
      const crossingAt = masteryCrossing(detail.crossingAt, detail.controlState?.r_mrr) ?? detail.masteryCrossingAt;
      const attempts = [...detail.attempts].sort((a, b) =>
        evidenceTime(b.event.occurred_at) - evidenceTime(a.event.occurred_at) || a.event.ref.localeCompare(b.event.ref));
      return {
        conceptId,
        status: projection.state === 'unknown' ? 'unknown' : toGraphMasteryStatus(projection.state),
        retrievability: detail.retrievability,
        ...(detail.controlState?.cramming_risk === true || detail.crammingRisk === true ? { crammingRisk: true } : {}),
        ...(detail.beliefState ? { beliefState: detail.beliefState } : {}),
        ...(detail.interferenceKind ? { interferenceKind: detail.interferenceKind }
          : detail.beliefState === 'observed' ? projectInterference(detail.controlState) : {}),
        ...(detail.stabilityDays !== undefined ? { stabilityDays: detail.stabilityDays } : {}),
        ...(detail.fitStatus ? { fitStatus: detail.fitStatus } : {}),
        ...(detail.masteryInterval ? { masteryInterval: detail.masteryInterval } : {}),
        ...(detail.masteryProbability !== undefined ? { masteryProbability: detail.masteryProbability } : {}),
        ...(crossingAt ? { masteryCrossingAt: crossingAt } : {}),
        ...(projection.state === 'unknown' ? { reason: projection.reason } : {}),
        independentAttempts: attempts.length,
        lastEvidenceAt: attempts[0]?.event.occurred_at ?? null,
        recentEvidenceRefs: attempts.slice(0, 3).map(({ event, anchor }) => ({
          id: anchor.submission.id, rev: anchor.submission.rev,
          ...(anchor.submission.type ? { type: anchor.submission.type } : {}),
          occurredAt: event.occurred_at, itemId: anchor.itemId, href: anchor.href,
        })),
      };
    }),
  };
}
