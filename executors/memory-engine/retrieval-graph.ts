import type { Point, RetrievalTransaction, Witness } from './types.ts';

const kinds = ['prereq_of', 'addresses_pitfall', 'contrasts_with', 'targets_concept', 'variant_of', 'supports', 'supersedes'] as const;
const MAX_NODES = 12;
const MAX_EDGES = 24;
export type GraphEdge = { id: string; from: string; to: string; kind: string };
export type GraphNode = { id: string; concept: boolean; label?: string; witnesses: readonly Witness[] };

export type GraphPorts = {
  readonly openNode: (id: string) => Promise<GraphNode | undefined>;
  readonly openEdge: (id: string) => Promise<readonly Witness[] | undefined>;
};

async function edges(tx: RetrievalTransaction, roots: readonly string[], limit: number) {
  return (await tx.query<GraphEdge>(
    `SELECT f.id, r.data #>> '{from,sourceUse,id}' AS "from", r.data #>> '{to,sourceUse,id}' AS "to", r.data->>'kind' AS kind
      FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.type='content.knowledgeEdge' AND f.retracted_rev IS NULL
        AND f.purpose && ARRAY['teaching','all'] AND r.purpose && ARRAY['teaching','all'] AND r.kind='value'
        AND r.data->>'kind'=ANY($2::text[])
        AND (r.data#>>'{from,sourceUse,id}'=ANY($3::text[]) OR r.data#>>'{to,sourceUse,id}'=ANY($3::text[]))
        AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)
      ORDER BY CASE r.data->>'kind' WHEN 'prereq_of' THEN 0 WHEN 'contrasts_with' THEN 1 ELSE 2 END, f.id LIMIT $4`,
    [tx.learner, kinds, roots, limit],
  )).rows;
}

const summaries: Readonly<Record<string, (from: string, to: string, moved: string) => string>> = {
  prereq_of: from => `${from}是前置概念`,
  addresses_pitfall: (from, to) => `用${from}核对易错点「${to}」`,
  contrasts_with: (_from, _to, moved) => `可对照${moved}辨析`,
  targets_concept: (_from, to) => `当前对象涉及${to}`,
  variant_of: (_from, _to, moved) => `可用变式「${moved}」验证迁移`,
  supports: (_from, _to, moved) => `可结合${moved}核对`,
  supersedes: (_from, to) => `已更新的相关概念：${to}`,
};

export async function recallGraph(tx: RetrievalTransaction, anchors: readonly string[], ports: GraphPorts) {
  const nodes = new Map<string, { node: GraphNode; witnesses: readonly Witness[] }>();
  const usedEdges = new Set<string>();
  const clues: { id: string; point: Point; witnesses: readonly Witness[]; concepts: readonly string[] }[] = [];
  for (const id of anchors.slice(0, MAX_NODES)) {
    const node = await ports.openNode(id);
    if (node) nodes.set(node.id, { node, witnesses: node.witnesses });
  }
  let frontier = [...nodes.keys()];
  let considered = 0;
  for (let hop = 0; hop < 2 && frontier.length && nodes.size < MAX_NODES && considered < MAX_EDGES; hop++) {
    const candidates = await edges(tx, frontier, MAX_EDGES - considered);
    considered += candidates.length;
    const prior = new Set(frontier);
    frontier = [];
    for (const edge of candidates) {
      if (usedEdges.has(edge.id) || nodes.size >= MAX_NODES) continue;
      const source = prior.has(edge.from) ? edge.from : edge.to, target = edge.from === source ? edge.to : edge.from;
      if (nodes.has(target)) continue;
      const edgeBasis = await ports.openEdge(edge.id), node = edgeBasis && await ports.openNode(target);
      if (!edgeBasis?.length || !node) continue;
      const path = nodes.get(source)!;
      const witnesses = [...new Map([...path.witnesses, ...node.witnesses, ...edgeBasis].map(ref => [`${ref.id}:${ref.rev}:${ref.epoch}`, ref])).values()];
      nodes.set(target, { node, witnesses });
      usedEdges.add(edge.id);
      frontier.push(target);
      const fromLabel = (edge.from === target ? node : path.node).label ?? '当前对象';
      const toLabel = (edge.to === target ? node : path.node).label ?? '当前对象';
      const text = summaries[edge.kind]!(fromLabel, toLabel, node.label ?? '当前对象');
      if (!node.label || [...text].length > 60 || (edge.kind === 'targets_concept' && edge.to !== target)) continue;
      const concepts = [node, path.node].filter(item => item.concept).map(item => item.id);
      clues.push({ id: edge.id, witnesses, concepts, point: {
        lane: 'soft', topic: 'confusion', text, state: 'context', why: '有原始依据的知识关系。',
        sourceRefs: [path.node, node].map(({ witnesses: [ref] }) => ({ id: ref!.id, rev: ref!.rev })), priority: hop, truncated: false,
      } });
    }
  }
  return { clues, graph: { nodeCount: nodes.size, edgeCount: usedEdges.size, capped: considered >= MAX_EDGES || nodes.size >= MAX_NODES },
    nodeIds: [...nodes.keys()] };
}
