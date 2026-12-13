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
    node.questions.length > 0 && `${node.questions.length} 道关联题`,
    node.textbooks.length > 0 && `${node.textbooks.length} 份活教材`,
  ].filter(Boolean);
  return [
    `围绕知识点「${node.title}」上一节 10 分钟微课`,
    hintMap[node.mastery.status],
    details.length > 0 && `结合${details.join('、')}展开`,
  ].filter(Boolean).join('，').slice(0, 280);
}

export type TreeEntry = { node: KnowledgeGraphNode; children: TreeEntry[] };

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
  const dependents = new Map<string, KnowledgeGraphNode[]>();
  const hasUpstream = new Set<string>();
  for (const { from, to, kind } of [...edges, ...pending]) {
    const child = byId.get(to);
    if (!child || !byId.has(from) || !HIERARCHY_KINDS.has(kind)) continue;
    const list = dependents.get(from) ?? [];
    list.push(child);
    dependents.set(from, list);
    hasUpstream.add(to);
  }

  const placed = new Set<string>();
  const expand = (node: KnowledgeGraphNode, depth: number): TreeEntry => {
    placed.add(node.id);
    const children: TreeEntry[] = [];
    if (depth < MAX_TREE_DEPTH) {
      for (const child of dependents.get(node.id) ?? []) {
        if (!placed.has(child.id)) children.push(expand(child, depth + 1));
      }
    }
    return { node, children };
  };

  const roots: TreeEntry[] = [];
  for (const node of [...sortByMasteryThenTitle(nodes.filter(n => !hasUpstream.has(n.id))), ...sortByMasteryThenTitle(nodes)]) {
    if (!placed.has(node.id)) roots.push(expand(node, 0));
  }
  return roots;
}

export type RelatedRef = { node: KnowledgeGraphNode; pending: boolean };
const CONFUSABLE = new Set(['contrasts_with', 'confusable', 'contradicts']);

export function relatedEdges(
  nodeId: string,
  nodes: readonly KnowledgeGraphNode[],
  edges: readonly KnowledgeGraphEdge[],
  pending: readonly KnowledgeGraphPendingProposal[],
) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const groups: Record<string, RelatedRef[]> = { 前置基础: [], 进阶延伸: [], 易混对比: [], 相关概念: [] };
  const seen = new Set<string>();
  for (const edge of [...edges, ...pending]) {
    const { from, to, kind } = edge;
    if (to !== nodeId && from !== nodeId) continue;
    const node = byId.get(to === nodeId ? from : to);
    if (!node || node.id === nodeId) continue;
    const label = CONFUSABLE.has(kind) ? '易混对比'
      : !HIERARCHY_KINDS.has(kind) ? '相关概念'
      : to === nodeId ? '前置基础' : '进阶延伸';
    const key = label + node.id;
    if (seen.has(key)) continue;
    seen.add(key);
    groups[label]!.push({ node, pending: 'summary' in edge });
  }
  return groups;
}
