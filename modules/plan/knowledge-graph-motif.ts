import type { KnowledgeEdgeKind, KnowledgeMotifBridge } from '@mangekyo/module-content/views/knowledge-edge';
import { clamp, DAY_MS, roundTo } from './validation.ts';

export type KnowledgeHubKind = 'concept' | 'archetype' | 'method';
export type KnowledgeHubFilter = 'all' | KnowledgeHubKind;
export type StrategicTriageTier = 'core' | 'focus' | 'capped' | 'parked';
export type GraphMasteryStatus = 'steady' | 'fading' | 'fragile' | 'unknown';
export type KnowledgeHubCounts = { readonly all: number; readonly concept: number; readonly archetype: number; readonly method: number };
export type ExamDecayNodeInput = {
  readonly id: string; readonly title: string; readonly entityKind?: KnowledgeHubKind;
  readonly status: GraphMasteryStatus; readonly retrievability: number | null;
  readonly stabilityDays?: number | null; readonly crossingAt?: string | null; readonly strategicState?: StrategicTriageTier;
};
export type ExamDecayNodeProjection = {
  readonly id: string; readonly title: string; readonly entityKind: KnowledgeHubKind;
  readonly currentRetrievability: number | null; readonly projectedRetrievability: number | null;
  readonly projectedStatus: GraphMasteryStatus; readonly crossingAt: string | null;
  readonly willCrossBeforeTarget: boolean; readonly daysUntilCrossing: number | null;
  readonly suppressedByCalmShield: boolean; readonly suppressedByStrategicBlank: boolean;
};
export type ExamDecayTimelineProjection = {
  readonly methodVersion: 'plan/exam-decay-timeline@1';
  readonly asOfIso: string; readonly targetDateIso: string; readonly daysToTarget: number; readonly hoursToTarget: number;
  readonly calmShieldActive: boolean; readonly calmShieldNotice: string | null;
  readonly alertTone: 'calm' | 'watch' | 'attention'; readonly crossingBeforeTargetCount: number;
  readonly nodes: readonly ExamDecayNodeProjection[];
};
export type MotifGraphNodeInput = {
  readonly id: string; readonly title: string; readonly entityKind?: KnowledgeHubKind;
  readonly discipline?: string; readonly notesCount?: number; readonly independentCount?: number;
  readonly questionsCount?: number; readonly hasLearnerEvidence?: boolean; readonly evidenceSummary?: string;
};
export type MotifGraphEdgeInput = {
  readonly id: string; readonly kind: KnowledgeEdgeKind | (string & {}); readonly fromId: string; readonly toId: string;
  readonly scope?: string; readonly motifBridge?: Partial<KnowledgeMotifBridge> | null; readonly verified?: boolean;
};
export type CrossDomainMotifMember = {
  readonly nodeId: string; readonly title: string; readonly entityKind: KnowledgeHubKind;
  readonly discipline: string; readonly evidenceSummary: string;
};
export type CrossDomainMotifCard = {
  readonly motifKey: string; readonly sharedSkeleton: string; readonly analogyBreakdown: string;
  readonly disciplines: readonly [string, string, ...string[]];
  readonly edgeIds: readonly string[]; readonly members: readonly CrossDomainMotifMember[];
  readonly readOnly: true; readonly generatedVariantCount: 0; readonly requiresTimedQuiz: false;
};
export type RejectedMotifReason =
  | 'missing_endpoint' | 'missing_bridge' | 'missing_shared_skeleton'
  | 'missing_analogy_breakdown' | 'insufficient_grounded_disciplines';
export type CrossDomainMotifProjection = {
  readonly methodVersion: 'plan/cross-domain-motif@1';
  readonly readOnly: true; readonly preseededCatalogCount: 0;
  readonly motifs: readonly CrossDomainMotifCard[];
  readonly rejected: readonly { readonly edgeId: string; readonly reason: RejectedMotifReason }[];
};
export type StrategicTriageEntry = {
  readonly scopeId: string; readonly tier: StrategicTriageTier;
  readonly capBoundary?: string; readonly revisitCondition?: string;
};
export type StrategicBlankAnnotated<T> = T & {
  readonly strategicState: StrategicTriageTier; readonly visualRole: 'active' | 'strategic_blank';
  readonly dimmed: boolean; readonly suppressRedAlert: boolean; readonly strategicLabel: string | null;
  readonly capBoundary?: string; readonly revisitCondition?: string;
};

const HOUR_MS = 3_600_000;
const parseIsoMs = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Unlock primary graph hub filtering across concept, archetype, and method hubs. */
export function projectKnowledgeGraphHubs<T extends { readonly entityKind?: KnowledgeHubKind }>(
  nodes: readonly T[], filter: KnowledgeHubFilter = 'all',
): { readonly nodes: readonly T[]; readonly counts: KnowledgeHubCounts } {
  const counts = { all: nodes.length, concept: 0, archetype: 0, method: 0 };
  for (const node of nodes) counts[node.entityKind ?? 'concept'] += 1;
  return { nodes: filter === 'all' ? [...nodes] : nodes.filter(n => (n.entityKind ?? 'concept') === filter), counts };
}

/** Pure-math exam-day decay preview aligned with cognition@6.1 `crossing_at` and pre-exam 48h calm shield. */
export function projectExamDayDecay(
  nodes: readonly ExamDecayNodeInput[], targetDateIso: string, asOfIso: string,
  options?: { readonly calmShieldActive?: boolean; readonly threshold?: number },
): ExamDecayTimelineProjection {
  const asOfMs = parseIsoMs(asOfIso) ?? 0;
  const targetMs = parseIsoMs(targetDateIso) ?? asOfMs;
  const hoursToTarget = roundTo(Math.max(0, (targetMs - asOfMs) / HOUR_MS), 2);
  const daysToTarget = roundTo(hoursToTarget / 24, 2);
  const threshold = clamp(options?.threshold ?? 0.7, 0.2, 0.95);
  const calmShieldActive = options?.calmShieldActive === true || hoursToTarget <= 48;

  let crossingBeforeTargetCount = 0;
  const projectedNodes: ExamDecayNodeProjection[] = nodes.map(node => {
    const entityKind = node.entityKind ?? 'concept';
    const strategicBlank = node.strategicState === 'capped' || node.strategicState === 'parked';
    const crossingMs = parseIsoMs(node.crossingAt);
    const daysUntilCrossing = crossingMs === null ? null : roundTo((crossingMs - asOfMs) / DAY_MS, 2);
    const base = {
      id: node.id, title: node.title, entityKind, crossingAt: node.crossingAt ?? null, daysUntilCrossing,
      suppressedByCalmShield: calmShieldActive, suppressedByStrategicBlank: strategicBlank,
    };
    if (node.status === 'unknown' || node.retrievability === null || !Number.isFinite(node.retrievability)) {
      return { ...base, currentRetrievability: null, projectedRetrievability: null, projectedStatus: 'unknown', willCrossBeforeTarget: false };
    }
    const rNow = clamp(node.retrievability, 0, 1);
    let stabilityDays = node.stabilityDays !== undefined && node.stabilityDays !== null && node.stabilityDays > 0 ? node.stabilityDays : null;
    if (stabilityDays === null && crossingMs !== null && rNow > threshold) {
      const deltaDays = (crossingMs - asOfMs) / DAY_MS;
      const denom = -Math.log(threshold / rNow);
      if (deltaDays > 0 && denom > 0) stabilityDays = deltaDays / denom;
    }
    const projected = stabilityDays === null ? null
      : daysToTarget === 0 ? roundTo(rNow, 4)
        : roundTo(clamp(rNow * Math.exp(-daysToTarget / Math.max(0.25, stabilityDays)), 0, 1), 4);
    const projectedStatus: GraphMasteryStatus = projected === null ? 'unknown' : projected >= 0.8 ? 'steady' : projected >= 0.55 ? 'fading' : 'fragile';
    const willCrossBeforeTarget = projected !== null && (crossingMs !== null ? crossingMs <= targetMs : projected < threshold);
    if (willCrossBeforeTarget && !strategicBlank) crossingBeforeTargetCount += 1;
    return { ...base, currentRetrievability: roundTo(rNow, 4), projectedRetrievability: projected, projectedStatus, willCrossBeforeTarget };
  });

  return {
    methodVersion: 'plan/exam-decay-timeline@1', asOfIso, targetDateIso, daysToTarget, hoursToTarget, calmShieldActive,
    calmShieldNotice: calmShieldActive ? '考前 48 小时冷静护盾已开启：仅作安静参考，不再触发红色告警。' : null,
    alertTone: calmShieldActive || crossingBeforeTargetCount === 0 ? 'calm' : crossingBeforeTargetCount <= 3 ? 'watch' : 'attention',
    crossingBeforeTargetCount, nodes: projectedNodes,
  };
}

function summarizeNodeEvidence(node: MotifGraphNodeInput): string {
  if (node.evidenceSummary?.trim()) return node.evidenceSummary.trim();
  const parts = [
    (node.notesCount ?? 0) > 0 ? `${node.notesCount} 篇本人笔记` : '',
    (node.independentCount ?? 0) > 0 ? `${node.independentCount} 次独立作答` : '',
    (node.questionsCount ?? 0) > 0 ? `${node.questionsCount} 道原卷题` : '',
  ].filter(Boolean);
  return parts.join(' · ') || '已确认本人理解记录';
}

/** Project read-only Cross-Domain Motif Constellation (H8). */
export function projectCrossDomainMotifs(
  nodes: readonly MotifGraphNodeInput[], edges: readonly MotifGraphEdgeInput[],
): CrossDomainMotifProjection {
  const nodeById = new Map(nodes.map(node => [node.id, node]));
  const rejected: { readonly edgeId: string; readonly reason: RejectedMotifReason }[] = [];
  const groups = new Map<string, {
    sharedSkeleton: string; analogyBreakdown: string;
    disciplines: Set<string>; edgeIds: Set<string>; members: Map<string, CrossDomainMotifMember>;
  }>();

  for (const edge of edges) {
    if (edge.kind !== 'shares_motif') continue;
    const fromNode = nodeById.get(edge.fromId);
    const toNode = nodeById.get(edge.toId);
    const bridge = edge.motifBridge;
    const sharedSkeleton = typeof bridge?.sharedSkeleton === 'string' ? bridge.sharedSkeleton.trim() : '';
    const analogyBreakdown = typeof bridge?.analogyBreakdown === 'string' ? bridge.analogyBreakdown.trim() : '';
    const failReason: RejectedMotifReason | null = !fromNode || !toNode ? 'missing_endpoint'
      : !bridge ? 'missing_bridge'
      : !sharedSkeleton ? 'missing_shared_skeleton'
      : !analogyBreakdown ? 'missing_analogy_breakdown' : null;
    if (failReason) {
      rejected.push({ edgeId: edge.id, reason: failReason });
      continue;
    }
    const bridgeDisciplines = new Set((bridge!.disciplines ?? []).map(d => d.trim()).filter(Boolean));
    const groundedDisciplines = new Set<string>();
    const groundedMembers: CrossDomainMotifMember[] = [];
    for (const node of [fromNode!, toNode!]) {
      const discipline = node.discipline?.trim() ?? '';
      const hasEvidence = node.hasLearnerEvidence ?? ((node.notesCount ?? 0) + (node.independentCount ?? 0) + (node.questionsCount ?? 0) > 0);
      if (!discipline || !hasEvidence) continue;
      groundedDisciplines.add(discipline);
      groundedMembers.push({
        nodeId: node.id, title: node.title, entityKind: node.entityKind ?? 'archetype',
        discipline, evidenceSummary: summarizeNodeEvidence(node),
      });
    }
    if (bridgeDisciplines.size < 2 || groundedDisciplines.size < 2) {
      rejected.push({ edgeId: edge.id, reason: 'insufficient_grounded_disciplines' });
      continue;
    }
    const key = `${sharedSkeleton}\0${analogyBreakdown}`;
    const group = groups.get(key) ?? { sharedSkeleton, analogyBreakdown, disciplines: new Set(), edgeIds: new Set(), members: new Map() };
    groups.set(key, group);
    group.edgeIds.add(edge.id);
    for (const d of groundedDisciplines) group.disciplines.add(d);
    for (const m of groundedMembers) group.members.set(m.nodeId, m);
  }

  const motifs: CrossDomainMotifCard[] = [...groups.values()]
    .map((group, idx) => ({
      motifKey: `motif-${idx + 1}-${[...group.edgeIds].sort()[0] ?? 'edge'}`,
      sharedSkeleton: group.sharedSkeleton,
      analogyBreakdown: group.analogyBreakdown,
      disciplines: [...group.disciplines].sort((a, b) => a.localeCompare(b)) as [string, string, ...string[]],
      edgeIds: [...group.edgeIds].sort(),
      members: [...group.members.values()].sort((a, b) => a.discipline.localeCompare(b.discipline) || a.nodeId.localeCompare(b.nodeId)),
      readOnly: true as const, generatedVariantCount: 0 as const, requiresTimedQuiz: false as const,
    }))
    .sort((a, b) => b.disciplines.length - a.disciplines.length || a.sharedSkeleton.localeCompare(b.sharedSkeleton));

  return { methodVersion: 'plan/cross-domain-motif@1', readOnly: true, preseededCatalogCount: 0, motifs, rejected };
}

/** Quietly fade capped/parked strategic nodes from MAN-19 triage into calm 「战略留白」 without red anxiety. */
export function applyStrategicBlankDimming<T extends { readonly id: string; readonly scopeId?: string }>(
  nodes: readonly T[], triageEntries: readonly StrategicTriageEntry[],
): readonly StrategicBlankAnnotated<T>[] {
  const byScope = new Map(triageEntries.filter(e => e.scopeId.trim()).map(e => [e.scopeId.trim(), e]));
  return nodes.map(node => {
    const matched = byScope.get(node.id) ?? (node.scopeId ? byScope.get(node.scopeId) : undefined);
    const tier: StrategicTriageTier = matched?.tier ?? 'core';
    const isBlank = tier === 'capped' || tier === 'parked';
    return {
      ...node,
      strategicState: tier,
      visualRole: isBlank ? 'strategic_blank' : 'active',
      dimmed: isBlank,
      suppressRedAlert: isBlank,
      strategicLabel: isBlank ? '战略留白' : null,
      ...(matched?.capBoundary !== undefined ? { capBoundary: matched.capBoundary } : {}),
      ...(matched?.revisitCondition !== undefined ? { revisitCondition: matched.revisitCondition } : {}),
    };
  });
}
