import { relationLabel } from '../learning-labels.ts';
import type {
  KnowledgeGraphEdge, KnowledgeGraphNode, KnowledgeGraphPendingProposal, MasteryFilter, MasteryStatus,
} from './types.ts';

const ZH_COLLATOR = new Intl.Collator('zh-Hans-CN');
const HIERARCHY_KINDS = new Set(['prereq_of', 'prerequisite', 'successor', 'part_of', 'maps_to_chapter']);
const MAX_TREE_DEPTH = 8;

export const masteryOrder: Record<MasteryStatus, number> = { fragile: 0, fading: 1, unknown: 2, steady: 3 };
const MASTERY_LABELS: Record<MasteryStatus, string> = { steady: '已稳', fading: '待固', fragile: '薄弱', unknown: '尚待核对' };
const MASTERY_HINTS: Record<MasteryStatus, string> = {
  steady: '已有稳定独立作答记录',
  fading: '曾独立做到，近期保持待巩固',
  fragile: '当前证据显示掌握薄弱',
  unknown: '尚无足够独立证据',
};

export const masteryLabel = (status: MasteryStatus): string => MASTERY_LABELS[status];
export const masteryHint = (status: MasteryStatus): string => MASTERY_HINTS[status];
export const edgeKindLabel = (kind: string): string => relationLabel(kind) ?? '关联';
export const basisDescription = (refs: readonly unknown[]): string => (refs.length === 0 ? '暂无依据记录' : `依据 ${refs.length} 条`);

export function matchesFilter(node: KnowledgeGraphNode, filter: MasteryFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'needs-work') return node.mastery.status === 'fading' || node.mastery.status === 'fragile';
  return node.mastery.status === filter;
}

export function masterySummary(node: KnowledgeGraphNode): string {
  const { status, independentCount } = node.mastery;
  if (status === 'unknown') return '尚待核对 · 尚未独立验证';
  return `${MASTERY_LABELS[status]} · ${independentCount > 0 ? `独立作答 ${independentCount} 次` : '尚无独立作答'}`;
}

export function microLessonTopic(node: KnowledgeGraphNode): string {
  const hintMap: Partial<Record<MasteryStatus, string>> = {
    fragile: '该点尚薄弱，请先巩固再推进',
    fading: '已学内容待巩固，请安排复习',
    unknown: '掌握情况尚待核对，请先梳理要点',
  };
  const details = [
    node.counts.questions > 0 && `${node.counts.questions} 道关联题`,
    node.counts.textbooks > 0 && `${node.counts.textbooks} 个教材块`,
  ].filter(Boolean);
  return [
    `围绕知识点「${node.title}」上一节 10 分钟微课`,
    hintMap[node.mastery.status],
    details.length > 0 && `结合${details.join('、')}展开`,
  ].filter(Boolean).join('，').slice(0, 280);
}

export type TreeEntry = {
  node: KnowledgeGraphNode;
  edgeKind?: string;
  pending: boolean;
  summary?: string;
  children: TreeEntry[];
};

function sortByMasteryThenTitle(list: readonly KnowledgeGraphNode[]): KnowledgeGraphNode[] {
  return [...list].sort(
    (a, b) => masteryOrder[a.mastery.status] - masteryOrder[b.mastery.status] || ZH_COLLATOR.compare(a.title, b.title),
  );
}

export function buildTreeForest(
  nodes: readonly KnowledgeGraphNode[],
  edges: readonly KnowledgeGraphEdge[],
  pending: readonly KnowledgeGraphPendingProposal[],
): TreeEntry[] {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const dependents = new Map<string, { childId: string; edgeKind: string; pending: boolean; summary?: string }[]>();
  const hasUpstream = new Set<string>();

  const link = (parentId: string, childId: string, edgeKind: string, pendingFlag: boolean, summary?: string) => {
    if (!byId.has(parentId) || !byId.has(childId)) return;
    const list = dependents.get(parentId) ?? [];
    list.push({ childId, edgeKind, pending: pendingFlag, ...(summary !== undefined ? { summary } : {}) });
    dependents.set(parentId, list);
    hasUpstream.add(childId);
  };

  for (const edge of edges) {
    if (!HIERARCHY_KINDS.has(edge.kind)) continue;
    const [from, to] = edge.kind === 'successor' ? [edge.to, edge.from] : [edge.from, edge.to];
    link(from, to, edge.kind, false);
  }
  for (const proposal of pending) {
    if (HIERARCHY_KINDS.has(proposal.kind)) link(proposal.from, proposal.to, proposal.kind, true, proposal.summary);
  }

  const placed = new Set<string>();
  const expand = (node: KnowledgeGraphNode, depth: number): TreeEntry => {
    placed.add(node.id);
    if (depth >= MAX_TREE_DEPTH) return { node, pending: false, children: [] };
    const direct = dependents.get(node.id) ?? [];
    const children: TreeEntry[] = [];
    for (const dep of [...direct.filter(d => !d.pending), ...direct.filter(d => d.pending)]) {
      if (placed.has(dep.childId)) continue;
      const child = byId.get(dep.childId);
      if (!child) continue;
      const entry = expand(child, depth + 1);
      entry.edgeKind = dep.edgeKind;
      entry.pending = dep.pending;
      if (dep.summary !== undefined) entry.summary = dep.summary;
      children.push(entry);
    }
    return { node, pending: false, children };
  };

  const roots: TreeEntry[] = [];
  for (const node of [...sortByMasteryThenTitle(nodes.filter(n => !hasUpstream.has(n.id))), ...sortByMasteryThenTitle(nodes)]) {
    if (!placed.has(node.id)) roots.push(expand(node, 0));
  }
  return roots;
}

export type RelatedRef = { id: string; title: string; kind: string; pending: boolean; summary?: string };

export function relatedEdges(
  nodeId: string,
  nodes: readonly KnowledgeGraphNode[],
  edges: readonly KnowledgeGraphEdge[],
  pending: readonly KnowledgeGraphPendingProposal[],
): { upstream: RelatedRef[]; downstream: RelatedRef[] } {
  const titleOf = new Map(nodes.map(n => [n.id, n.title]));
  const upstream: RelatedRef[] = [];
  const downstream: RelatedRef[] = [];
  const push = (from: string, to: string, kind: string, isPending: boolean, summary?: string) => {
    const extra = summary !== undefined ? { summary } : {};
    if (to === nodeId) upstream.push({ id: from, title: titleOf.get(from) ?? from, kind, pending: isPending, ...extra });
    if (from === nodeId) downstream.push({ id: to, title: titleOf.get(to) ?? to, kind, pending: isPending, ...extra });
  };
  for (const edge of edges) push(edge.from, edge.to, edge.kind, false);
  for (const proposal of pending) push(proposal.from, proposal.to, proposal.kind, true, proposal.summary);
  return { upstream, downstream };
}
