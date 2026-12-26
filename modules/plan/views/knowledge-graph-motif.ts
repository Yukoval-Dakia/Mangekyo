import type { KnowledgeEdgeKind, KnowledgeMotifBridge } from '@mangekyo/module-content/views/knowledge-edge';
import { classifyMasteryState, MASTERY_CROSSING_PROBABILITY, toConceptMasteryStatus } from '@mangekyo/module-learner/views/mastery';
import { DAY_MS, isValidIsoDay, localDay, roundTo } from './validation.ts';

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
  readonly willCrossBeforeTarget: boolean | null; readonly daysUntilCrossing: number | null;
  readonly suppressedByCalmShield: boolean; readonly suppressedByStrategicBlank: boolean;
};
export type ExamDecayTimelineProjection = {
  readonly methodVersion: 'plan/exam-decay-timeline@2';
  readonly asOfIso: string; readonly targetDateIso: string; readonly daysToTarget: number; readonly hoursToTarget: number;
  readonly calmShieldActive: boolean; readonly calmShieldNotice: string | null;
  readonly alertTone: 'calm' | 'watch' | 'attention'; readonly crossingBeforeTargetCount: number | null; readonly unknownCount: number;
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

/** 日期规则仅约定本地日，按该日结束预览，不推定开考时刻。 */
export function decayTarget(asOf: string, timeZone: string, examDay?: string, manual?: string | null) {
  const now = Date.parse(asOf);
  const day = localDay(asOf, timeZone)!;
  const source = manual ? 'manual' : examDay ? 'exam' : 'default';
  const date = manual || examDay;
  let ms = now + 14 * DAY_MS;
  if (date && isValidIsoDay(date)) {
    if (date < day) return;
    const utc = Date.parse(date);
    const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short' });
    let lo = utc - DAY_MS, hi = utc + 2 * DAY_MS;
    while (hi - lo > 1) {
      const mid = Math.floor((hi + lo) / 2);
      if (formatter.format(mid) <= date) lo = mid;
      else hi = mid;
    }
    if (formatter.format(lo) !== date) return;
    ms = lo;
  } else if (date) {
    if (!manual || !/(?:Z|[+-]\d\d:\d\d)$/.test(date)) return;
    ms = Date.parse(date);
    if (!Number.isFinite(ms) || ms < now) return;
  }
  const targetDateIso = new Date(ms).toISOString();
  return { source, targetDateIso, targetDay: localDay(targetDateIso, timeZone)! } as const;
}

/** Only a witnessed crossing answers the future threshold question. It does not determine a curve. */
export function projectExamDayDecay(
  nodes: readonly ExamDecayNodeInput[], targetDateIso: string, asOfIso: string,
  options?: { readonly calmShieldActive?: boolean; readonly examTarget?: boolean },
): ExamDecayTimelineProjection {
  const asOfMs = parseIsoMs(asOfIso), targetMs = parseIsoMs(targetDateIso);
  const valid = asOfMs !== null && targetMs !== null && targetMs >= asOfMs;
  const hoursToTarget = valid ? roundTo((targetMs - asOfMs) / HOUR_MS, 2) : 0;
  const daysToTarget = roundTo(hoursToTarget / 24, 2);
  const calmShieldActive = options?.calmShieldActive === true ||
    (options?.examTarget !== false && valid && targetMs - asOfMs <= 2 * DAY_MS);

  const projectedNodes = nodes.map((node): ExamDecayNodeProjection => {
    const { id, title, entityKind = 'concept', retrievability: r } = node;
    const known = node.status !== 'unknown' && r !== null && Number.isFinite(r) && r >= 0 && r <= 1;
    const current = valid && targetMs === asOfMs && known;
    const witness = parseIsoMs(node.crossingAt);
    const crossing = !valid || !known ? null : r <= MASTERY_CROSSING_PROBABILITY ? asOfMs
      : witness !== null && witness >= asOfMs ? witness : null;
    const willCrossBeforeTarget = crossing !== null && targetMs !== null ? crossing <= targetMs : current ? false : null;
    const projectedStatus = !current ? 'unknown' : node.status === 'fading' ? 'fading' : toConceptMasteryStatus(classifyMasteryState({
      isWeak: node.status === 'fragile', retrievability: r, nowMs: asOfMs, crossingAt: node.crossingAt ?? undefined,
    }));
    return {
      id, title, entityKind, currentRetrievability: known ? r : null, projectedRetrievability: current ? r : null,
      projectedStatus, willCrossBeforeTarget, crossingAt: crossing === null ? null : new Date(crossing).toISOString(),
      daysUntilCrossing: crossing === null || asOfMs === null ? null : roundTo((crossing - asOfMs) / DAY_MS, 2),
      suppressedByCalmShield: calmShieldActive,
      suppressedByStrategicBlank: node.strategicState === 'capped' || node.strategicState === 'parked',
    };
  });
  const active = projectedNodes.filter(node => !node.suppressedByStrategicBlank);
  const unknownCount = active.filter(node => node.willCrossBeforeTarget === null).length;
  const count = active.filter(node => node.willCrossBeforeTarget).length;
  return {
    methodVersion: 'plan/exam-decay-timeline@2', asOfIso, targetDateIso, daysToTarget, hoursToTarget, calmShieldActive,
    calmShieldNotice: calmShieldActive ? '考前 48 小时冷静护盾已开启，仅作安静参考。' : null,
    alertTone: calmShieldActive || count === 0 ? 'calm' : count <= 3 ? 'watch' : 'attention',
    crossingBeforeTargetCount: unknownCount < active.length ? count : null, unknownCount, nodes: projectedNodes,
  };
}

function summarizeNodeEvidence(node: MotifGraphNodeInput): string {
  if (node.evidenceSummary?.trim()) return node.evidenceSummary.trim();
  const parts = [
    (node.notesCount ?? 0) > 0 ? `${node.notesCount} 篇本人笔记` : '',
    (node.independentCount ?? 0) > 0 ? `可核验 ${node.independentCount} 次独立作答` : '',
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
      const hasEvidence = node.hasLearnerEvidence ?? ((node.notesCount ?? 0) + (node.independentCount ?? 0) > 0);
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
