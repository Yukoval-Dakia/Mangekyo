import {
  projectCrossDomainMotifs, type CrossDomainMotifCard, type MotifGraphEdgeInput, type MotifGraphNodeInput,
} from './knowledge-graph-motif.ts';

type MotifNode = MotifGraphNodeInput & { chapters?: readonly { id: string; title: string }[] };

function domainPair(from: MotifNode, to: MotifNode) {
  if (from.discipline && to.discipline && from.discipline !== to.discipline) return [from, to];
  // 同学科时只认两端各自独有、已授权的教材章节。同页不同段不算跨章。
  const distinct = (node: MotifNode, other: MotifNode) =>
    node.chapters?.find(chapter => !other.chapters?.some(item => item.id === chapter.id));
  const left = distinct(from, to);
  const right = distinct(to, from);
  if (!left || !right) return [];
  return [{ ...from, discipline: left.title }, { ...to, discipline: right.title }];
}

// 星图可合并同骨架的多条边，共创只对其中一对端点成立。
export function groundedMotifPairs(nodes: readonly MotifNode[], edges: readonly MotifGraphEdgeInput[]) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  return edges.flatMap(edge => {
    if (edge.kind !== 'shares_motif') return [];
    const from = byId.get(edge.fromId);
    const to = byId.get(edge.toId);
    if (!from || !to) return [];
    const projection = projectCrossDomainMotifs(domainPair(from, to), [edge]);
    return projection.preseededCatalogCount === 0 ? projection.motifs : [];
  });
}

export function selectMotifBreakdownPrompt(
  pairs: readonly CrossDomainMotifCard[], conceptId: string, shownToday: number,
) {
  if (shownToday !== 0) return null;
  const card = pairs.find(pair => pair.members.some(member => member.nodeId === conceptId));
  if (!card || card.edgeIds.length !== 1 || card.members.length !== 2) return null;
  return buildMotifBreakdownPrompt(card);
}

export function buildMotifBreakdownPrompt(card: CrossDomainMotifCard) {
  const pair = card.members.map(m => `[${m.discipline.slice(0, 80)}] ${m.title.slice(0, 80)}`).join(' ↔ ');
  const title = '拆类比边界';
  const prompt = [
    `请用 boundary-probe 方式和我对照「${pair}」。不打分，不出选择题。`,
    `共享骨架：${card.sharedSkeleton}`,
    `失效参考：${card.analogyBreakdown}`,
    '如果我还没举出反例，只追问一个条件，不剧透。若反例不成立，指出断点，追问缺的一角。',
    '只有我本轮亲自提出了有效反例，先解释失效条件、补全遗漏，再在末尾另起一行写「反例成立」（含括号）。',
  ].map(line => line.replace(/\s+/g, ' ')).join('\n');
  return {
    edgeId: card.edgeIds[0]!, title, prompt,
    skeletonLine: `${pair} 共享骨架：${card.sharedSkeleton}`,
    inviteLine: '换个什么条件，类比就失效了？想试试的话，举个反例，或请同伴一起拆边界。',
  };
}
