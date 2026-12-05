import type {
  KnowledgeGraphEdge,
  KnowledgeGraphNode,
  KnowledgeGraphPendingProposal,
  MasteryFilter,
  MasteryStatus,
} from './types.ts';

const ZH_COLLATOR = new Intl.Collator('zh-Hans-CN');

export const masteryOrder: Record<MasteryStatus, number> = {
  fragile: 0,
  fading: 1,
  unknown: 2,
  steady: 3,
};

export function masteryLabel(status: MasteryStatus): string {
  switch (status) {
    case 'steady': return '已稳';
    case 'fading': return '待固';
    case 'fragile': return '薄弱';
    case 'unknown': return '尚待核对';
  }
}

export function masteryHint(status: MasteryStatus): string {
  switch (status) {
    case 'steady': return '已有稳定独立作答记录';
    case 'fading': return '曾独立做到，近期保持待巩固';
    case 'fragile': return '当前证据显示掌握薄弱';
    case 'unknown': return '尚无足够独立证据';
  }
}

export function edgeKindLabel(kind: string): string {
  switch (kind) {
    case 'prereq_of': case 'prerequisite': return '前置';
    case 'successor': return '后继';
    case 'part_of': return '包含';
    case 'contrasts_with': case 'confusable': return '易混';
    case 'targets_concept': return '指向';
    case 'variant_of': return '变式';
    case 'derived_from': return '派生';
    case 'explains': return '解释';
    case 'addresses_pitfall': return '针对易错';
    case 'supersedes': return '取代';
    case 'transfer': return '迁移';
    case 'maps_to_chapter': return '章节映射';
    case 'instance_of': return '实例';
    case 'references': return '引用';
    case 'supports': return '支持';
    case 'contradicts': return '冲突';
    case 'related_to': return '相关';
    default: return '关联';
  }
}

export function matchesFilter(node: KnowledgeGraphNode, filter: MasteryFilter): boolean {
  switch (filter) {
    case 'all': return true;
    case 'steady': return node.mastery.status === 'steady';
    case 'needs-work': return node.mastery.status === 'fading' || node.mastery.status === 'fragile';
    case 'unknown': return node.mastery.status === 'unknown';
  }
}

export function masterySummary(node: KnowledgeGraphNode): string {
  const {status, independentCount} = node.mastery;
  if (status === 'unknown') return '尚待核对 · 尚未独立验证';
  const base = masteryLabel(status);
  return independentCount > 0 ? `${base} · 独立作答 ${independentCount} 次` : `${base} · 尚无独立作答`;
}

export function basisDescription(refs: readonly unknown[]): string {
  const count = refs.length;
  if (count === 0) return '暂无依据记录';
  return `依据 ${count} 条`;
}

const HIERARCHY_KINDS = new Set(['prereq_of', 'prerequisite', 'successor', 'part_of', 'maps_to_chapter']);

export type TreeEntry = {
  node: KnowledgeGraphNode;
  edgeKind?: string;
  pending: boolean;
  summary?: string;
  children: TreeEntry[];
};

const MAX_TREE_DEPTH = 8;

function sortByMasteryThenTitle(list: readonly KnowledgeGraphNode[]): KnowledgeGraphNode[] {
  return [...list].sort((a, b) =>
    masteryOrder[a.mastery.status] - masteryOrder[b.mastery.status] ||
    ZH_COLLATOR.compare(a.title, b.title),
  );
}

// Forest layout: roots are concepts with no prerequisites; children are the
// concepts that directly depend on them (deeper = more advanced). Each node is
// placed exactly once, under its first prerequisite in deterministic order, so
// the outline is a true partition of the graph.
export function buildTreeForest(
  nodes: readonly KnowledgeGraphNode[],
  edges: readonly KnowledgeGraphEdge[],
  pending: readonly KnowledgeGraphPendingProposal[],
): TreeEntry[] {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const dependents = new Map<string, {childId: string; edgeKind: string; pending: boolean; summary?: string}[]>();
  const hasUpstream = new Set<string>();

  const link = (parentId: string, childId: string, edgeKind: string, pendingFlag: boolean, summary?: string) => {
    if (!byId.has(parentId) || !byId.has(childId)) return;
    const list = dependents.get(parentId) ?? [];
    list.push({childId, edgeKind, pending: pendingFlag, ...(summary !== undefined ? {summary} : {})});
    dependents.set(parentId, list);
    hasUpstream.add(childId);
  };

  for (const edge of edges) {
    if (!HIERARCHY_KINDS.has(edge.kind)) continue;
    const from = edge.kind === 'successor' ? edge.to : edge.from;
    const to = edge.kind === 'successor' ? edge.from : edge.to;
    link(from, to, edge.kind, false);
  }

  for (const proposal of pending) {
    if (!HIERARCHY_KINDS.has(proposal.kind)) continue;
    link(proposal.from, proposal.to, proposal.kind, true, proposal.summary);
  }

  const placed = new Set<string>();

  const expand = (node: KnowledgeGraphNode, depth: number): TreeEntry => {
    placed.add(node.id);
    if (depth >= MAX_TREE_DEPTH) return {node, pending: false, children: []};
    const children: TreeEntry[] = [];
    const direct = dependents.get(node.id) ?? [];
    const verified = direct.filter(d => !d.pending);
    const proposed = direct.filter(d => d.pending);
    for (const dep of [...verified, ...proposed]) {
      if (placed.has(dep.childId)) continue;
      const child = byId.get(dep.childId);
      if (!child) continue;
      const entry = expand(child, depth + 1);
      entry.edgeKind = dep.edgeKind;
      entry.pending = dep.pending;
      if (dep.summary !== undefined) entry.summary = dep.summary;
      children.push(entry);
    }
    return {node, pending: false, children};
  };

  const roots: TreeEntry[] = [];
  const rootNodes = sortByMasteryThenTitle(nodes.filter(node => !hasUpstream.has(node.id)));
  for (const node of rootNodes) {
    if (!placed.has(node.id)) roots.push(expand(node, 0));
  }
  // Cycle safety net: anything still unplaced sits in a dependency loop.
  for (const node of sortByMasteryThenTitle(nodes)) {
    if (!placed.has(node.id)) roots.push(expand(node, 0));
  }

  return roots;
}

export type RelatedRef = {id: string; title: string; kind: string; pending: boolean; summary?: string};

export function relatedEdges(
  nodeId: string,
  nodes: readonly KnowledgeGraphNode[],
  edges: readonly KnowledgeGraphEdge[],
  pending: readonly KnowledgeGraphPendingProposal[],
): {upstream: RelatedRef[]; downstream: RelatedRef[]} {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const titleOf = (id: string) => byId.get(id)?.title ?? id;
  const upstream: RelatedRef[] = [];
  const downstream: RelatedRef[] = [];

  for (const edge of edges) {
    if (edge.to === nodeId) upstream.push({id: edge.from, title: titleOf(edge.from), kind: edge.kind, pending: false});
    if (edge.from === nodeId) downstream.push({id: edge.to, title: titleOf(edge.to), kind: edge.kind, pending: false});
  }
  for (const proposal of pending) {
    if (proposal.to === nodeId) upstream.push({id: proposal.from, title: titleOf(proposal.from), kind: proposal.kind, pending: true, summary: proposal.summary});
    if (proposal.from === nodeId) downstream.push({id: proposal.to, title: titleOf(proposal.to), kind: proposal.kind, pending: true, summary: proposal.summary});
  }
  return {upstream, downstream};
}
