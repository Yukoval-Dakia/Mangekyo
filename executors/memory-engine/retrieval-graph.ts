import type { Point, RetrievalTransaction, Witness } from './types.ts';

const kinds = ['prereq_of', 'addresses_pitfall', 'contrasts_with', 'targets_concept', 'variant_of', 'supports', 'supersedes'] as const;
const MAX_NODES = 12;
const MAX_EDGES = 24;
export const PPR_DEFAULT_DAMPING = 0.85;
export const PPR_DEFAULT_STEPS = 15;

export type GraphEdge = { id: string; from: string; to: string; kind: string };
export type GraphNode = { id: string; concept: boolean; label?: string; witnesses: readonly Witness[] };

export type GraphPorts = {
  readonly openNode: (id: string) => Promise<GraphNode | undefined>;
  readonly openEdge: (id: string) => Promise<readonly Witness[] | undefined>;
  readonly cognitiveWeights?: ReadonlyMap<string, number>;
};

const EDGE_WEIGHTS: Readonly<Record<string, number>> = {
  prereq_of: 1.4,
  addresses_pitfall: 1.35,
  contrasts_with: 1.15,
  targets_concept: 1.1,
  variant_of: 1.0,
  supports: 0.95,
  supersedes: 0.85,
};

export type PprResult = {
  readonly scores: ReadonlyMap<string, number>;
  readonly steps: number;
  readonly damping: number;
  readonly massSum: number;
  readonly maxRowSumError: number;
};

/**
 * Strictly row-stochastic Personalized PageRank (alpha=0.85, 15 power steps).
 * Every non-dangling row sums to exactly 1.0; dangling rows teleport mass back to
 * the personalized reset distribution v (weighted by optional cognition@6.1 fragility).
 */
export function computeRowStochasticPpr(
  nodeIds: readonly string[],
  edges: readonly Pick<GraphEdge, 'from' | 'to' | 'kind'>[],
  anchors: readonly string[],
  options?: {
    readonly damping?: number;
    readonly steps?: number;
    readonly cognitiveWeights?: ReadonlyMap<string, number>;
  },
): PprResult {
  const uniqueNodes = [...new Set(nodeIds)];
  const n = uniqueNodes.length;
  const damping = Math.max(0.05, Math.min(0.99, options?.damping ?? PPR_DEFAULT_DAMPING));
  const steps = Math.max(1, Math.min(64, Math.round(options?.steps ?? PPR_DEFAULT_STEPS)));
  if (n === 0) return { scores: new Map(), steps, damping, massSum: 0, maxRowSumError: 0 };

  const idxOf = new Map<string, number>(uniqueNodes.map((id, i) => [id, i]));
  const adj: Array<Map<number, number>> = Array.from({ length: n }, () => new Map<number, number>());

  const addWeight = (u: number, v: number, w: number) => {
    if (u === v || !Number.isFinite(w) || w <= 0) return;
    adj[u]!.set(v, (adj[u]!.get(v) ?? 0) + w);
  };

  for (const edge of edges) {
    const u = idxOf.get(edge.from);
    const v = idxOf.get(edge.to);
    if (u === undefined || v === undefined) continue;
    const w = EDGE_WEIGHTS[edge.kind] ?? 1.0;
    addWeight(u, v, w);
    addWeight(v, u, w * 0.65);
  }

  // Row-normalize transitions: every non-dangling row sums strictly to 1.
  const rows: Array<Array<{ to: number; p: number }>> = new Array(n);
  const dangling: boolean[] = new Array(n).fill(false);
  let maxRowSumError = 0;
  for (let i = 0; i < n; i += 1) {
    let rowSum = 0;
    for (const w of adj[i]!.values()) rowSum += w;
    if (rowSum <= 0) {
      dangling[i] = true;
      rows[i] = [];
      continue;
    }
    const normalized: Array<{ to: number; p: number }> = [];
    let checkSum = 0;
    for (const [to, w] of adj[i]!.entries()) {
      const p = w / rowSum;
      normalized.push({ to, p });
      checkSum += p;
    }
    maxRowSumError = Math.max(maxRowSumError, Math.abs(1 - checkSum));
    rows[i] = normalized;
  }

  // Personalized reset vector v over anchors (fallback: uniform over all nodes) weighted by cognitive fragility.
  const reset = new Float64Array(n);
  const validAnchors = anchors.map(id => idxOf.get(id)).filter((i): i is number => i !== undefined);
  const seeds = validAnchors.length ? [...new Set(validAnchors)] : uniqueNodes.map((_, i) => i);
  let resetTotal = 0;
  for (const idx of seeds) {
    const id = uniqueNodes[idx]!;
    const rawWeight = options?.cognitiveWeights?.get(id);
    const weight = typeof rawWeight === 'number' && Number.isFinite(rawWeight) && rawWeight > 0 ? rawWeight : 1;
    reset[idx] = weight;
    resetTotal += weight;
  }
  for (let i = 0; i < n; i += 1) reset[i] = resetTotal > 0 ? reset[i]! / resetTotal : 1 / n;

  // Power iteration: r_{t+1} = (1 - alpha) * v + alpha * (r_t * P + danglingMass * v)
  let rank = Float64Array.from(reset);
  for (let step = 0; step < steps; step += 1) {
    const next = new Float64Array(n);
    let danglingMass = 0;
    for (let i = 0; i < n; i += 1) {
      const ri = rank[i]!;
      if (dangling[i]) {
        danglingMass += ri;
        continue;
      }
      for (const { to, p } of rows[i]!) {
        next[to] = next[to]! + damping * ri * p;
      }
    }
    const teleportScale = (1 - damping) + damping * danglingMass;
    let total = 0;
    for (let i = 0; i < n; i += 1) {
      const val = next[i]! + teleportScale * reset[i]!;
      next[i] = Number.isFinite(val) ? val : 0;
      total += next[i]!;
    }
    if (total > 0) {
      for (let i = 0; i < n; i += 1) next[i] = next[i]! / total;
    }
    rank = next;
  }

  let massSum = 0;
  const scores = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    const val = rank[i]!;
    massSum += val;
    scores.set(uniqueNodes[i]!, val);
  }
  return { scores, steps, damping, massSum, maxRowSumError };
}

const EDGE_ORDER: Readonly<Record<string, number>> = { prereq_of: 0, addresses_pitfall: 1, contrasts_with: 2 };
const MAX_ADJ_CACHE_ENTRIES = 16;

type AdjacencyCacheEntry = {
  readonly key: string;
  readonly adj: ReadonlyMap<string, readonly GraphEdge[]>;
};

const adjacencyCache = new Map<string, AdjacencyCacheEntry>();

function buildAdjacencyMap(rows: readonly GraphEdge[]): Map<string, GraphEdge[]> {
  const adj = new Map<string, GraphEdge[]>();
  const add = (node: string, edge: GraphEdge) => {
    if (!node) return;
    const list = adj.get(node);
    if (list) list.push(edge);
    else adj.set(node, [edge]);
  };
  for (const edge of rows) {
    if (!edge.from || !edge.to) continue;
    add(edge.from, edge);
    if (edge.to !== edge.from) add(edge.to, edge);
  }
  for (const list of adj.values()) {
    list.sort((a, b) => (EDGE_ORDER[a.kind] ?? 3) - (EDGE_ORDER[b.kind] ?? 3) || a.id.localeCompare(b.id));
  }
  return adj;
}

function lookupFromAdjacency(adj: ReadonlyMap<string, readonly GraphEdge[]>, roots: readonly string[], limit: number): GraphEdge[] {
  const seen = new Set<string>();
  const out: GraphEdge[] = [];
  for (const root of roots) {
    const incident = adj.get(root);
    if (!incident) continue;
    for (const edge of incident) {
      if (seen.has(edge.id)) continue;
      seen.add(edge.id);
      out.push(edge);
    }
  }
  out.sort((a, b) => (EDGE_ORDER[a.kind] ?? 3) - (EDGE_ORDER[b.kind] ?? 3) || a.id.localeCompare(b.id));
  return out.slice(0, limit);
}

type EdgeWatermark = {
  readonly schema_name: string;
  readonly edge_tick: string;
  readonly learner_clock: string;
  readonly tombstone_cnt: number;
  readonly in_write_tx: boolean;
};

async function readEdgeWatermark(tx: RetrievalTransaction): Promise<EdgeWatermark | null> {
  try {
    const { rows: [row] } = await tx.query<EdgeWatermark>(
      `SELECT
         current_schema() AS schema_name,
         COALESCE((SELECT MAX(changed_tick) FROM facts WHERE learner_id=$1 AND type='content.knowledgeEdge'), 0)::text AS edge_tick,
         COALESCE((SELECT clock FROM learners WHERE id=$1), 0)::text AS learner_clock,
         COALESCE((SELECT COUNT(*)::int FROM tombstones WHERE learner_id=$1 AND kind='fact'), 0) AS tombstone_cnt,
         (txid_current_if_assigned() IS NOT NULL) AS in_write_tx`,
      [tx.learner],
    );
    return row ?? null;
  } catch {
    return null;
  }
}

async function loadLearnerEdgeAdjacency(tx: RetrievalTransaction): Promise<Map<string, GraphEdge[]>> {
  const { rows } = await tx.query<GraphEdge>(
    `SELECT f.id, r.data #>> '{from,sourceUse,id}' AS "from", r.data #>> '{to,sourceUse,id}' AS "to", r.data->>'kind' AS kind
     FROM facts f
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     LEFT JOIN tombstones t ON t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id
     WHERE f.learner_id=$1 AND f.type='content.knowledgeEdge' AND f.retracted_rev IS NULL
       AND t.id IS NULL
       AND f.purpose && ARRAY['teaching','all'] AND r.purpose && ARRAY['teaching','all'] AND r.kind='value'
       AND r.data->>'kind'=ANY($2::text[])`,
    [tx.learner, kinds],
  );
  return buildAdjacencyMap(rows);
}

async function resolveAdjacencyIndex(tx: RetrievalTransaction): Promise<ReadonlyMap<string, readonly GraphEdge[]> | null> {
  const wm = await readEdgeWatermark(tx);
  if (!wm) return null;
  if (wm.edge_tick === '0') return new Map();
  if (wm.in_write_tx) return null;
  const cacheSlot = `${wm.schema_name}:${tx.learner}`;
  const versionKey = `${wm.edge_tick}:${wm.learner_clock}:${wm.tombstone_cnt}`;
  const cached = adjacencyCache.get(cacheSlot);
  if (cached && cached.key === versionKey) return cached.adj;
  const adj = await loadLearnerEdgeAdjacency(tx);
  if (adjacencyCache.size >= MAX_ADJ_CACHE_ENTRIES && !adjacencyCache.has(cacheSlot)) {
    const oldest = adjacencyCache.keys().next().value;
    if (oldest !== undefined) adjacencyCache.delete(oldest);
  }
  adjacencyCache.set(cacheSlot, { key: versionKey, adj });
  return adj;
}

async function fetchEdges(
  tx: RetrievalTransaction,
  roots: readonly string[],
  limit: number,
  adjIndex: ReadonlyMap<string, readonly GraphEdge[]> | null,
) {
  if (!roots.length || limit <= 0) return [];
  if (adjIndex) return lookupFromAdjacency(adjIndex, roots, limit);
  const { rows } = await tx.query<GraphEdge>(
    `SELECT f.id, r.data #>> '{from,sourceUse,id}' AS "from", r.data #>> '{to,sourceUse,id}' AS "to", r.data->>'kind' AS kind
      FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.type='content.knowledgeEdge' AND f.retracted_rev IS NULL
        AND f.purpose && ARRAY['teaching','all'] AND r.purpose && ARRAY['teaching','all'] AND r.kind='value'
        AND r.data->>'kind'=ANY($2::text[])
        AND (r.data#>>'{from,sourceUse,id}'=ANY($3::text[]) OR r.data#>>'{to,sourceUse,id}'=ANY($3::text[]))
        AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)
      LIMIT $4`,
    [tx.learner, kinds, roots, limit],
  );
  return [...rows].sort((a, b) => (EDGE_ORDER[a.kind] ?? 3) - (EDGE_ORDER[b.kind] ?? 3) || a.id.localeCompare(b.id));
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
  const usedEdges = new Map<string, GraphEdge>();
  const rawClues: { id: string; targetId: string; point: Point; witnesses: readonly Witness[]; concepts: readonly string[] }[] = [];

  for (const id of anchors.slice(0, MAX_NODES)) {
    const node = await ports.openNode(id);
    if (node) nodes.set(node.id, { node, witnesses: node.witnesses });
  }
  let frontier = [...nodes.keys()];
  const adjIndex = frontier.length ? await resolveAdjacencyIndex(tx) : null;
  let considered = 0;
  for (let hop = 0; hop < 2 && frontier.length && nodes.size < MAX_NODES && considered < MAX_EDGES; hop++) {
    const candidates = await fetchEdges(tx, frontier, MAX_EDGES - considered, adjIndex);
    considered += candidates.length;
    const prior = new Set(frontier);
    frontier = [];
    for (const edge of candidates) {
      if (usedEdges.has(edge.id)) continue;
      const source = prior.has(edge.from) ? edge.from : edge.to;
      const target = edge.from === source ? edge.to : edge.from;
      const isNewNode = !nodes.has(target);
      if (isNewNode && nodes.size >= MAX_NODES) continue;
      const edgeBasis = await ports.openEdge(edge.id);
      if (!edgeBasis?.length) continue;
      const targetEntry = isNewNode ? await ports.openNode(target) : nodes.get(target)?.node;
      if (!targetEntry) continue;
      const path = nodes.get(source)!;
      const witnesses = [...new Map([...path.witnesses, ...targetEntry.witnesses, ...edgeBasis].map(ref => [`${ref.id}:${ref.rev}:${ref.epoch}`, ref])).values()];
      if (isNewNode) {
        nodes.set(target, { node: targetEntry, witnesses });
        frontier.push(target);
      }
      usedEdges.set(edge.id, edge);
      const fromLabel = (edge.from === target ? targetEntry : path.node).label ?? '当前对象';
      const toLabel = (edge.to === target ? targetEntry : path.node).label ?? '当前对象';
      const text = summaries[edge.kind]!(fromLabel, toLabel, targetEntry.label ?? '当前对象');
      if (!isNewNode || !targetEntry.label || [...text].length > 60 || (edge.kind === 'targets_concept' && edge.to !== target)) continue;
      const concepts = [targetEntry, path.node].filter(item => item.concept).map(item => item.id);
      rawClues.push({
        id: edge.id,
        targetId: target,
        witnesses,
        concepts,
        point: {
          lane: 'soft', topic: 'confusion', text, state: 'context', why: '15 步认知 PPR 关联的知识关系。',
          sourceRefs: [path.node, targetEntry].map(({ witnesses: [ref] }) => ({ id: ref!.id, rev: ref!.rev })), priority: hop, truncated: false,
        },
      });
    }
  }

  const ppr = computeRowStochasticPpr(
    [...nodes.keys()],
    [...usedEdges.values()],
    anchors,
    { damping: PPR_DEFAULT_DAMPING, steps: PPR_DEFAULT_STEPS, ...(ports.cognitiveWeights ? { cognitiveWeights: ports.cognitiveWeights } : {}) },
  );

  const clues = rawClues
    .map(clue => ({
      id: clue.id,
      point: clue.point,
      witnesses: clue.witnesses,
      concepts: clue.concepts,
      pprScore: ppr.scores.get(clue.targetId) ?? 0,
    }))
    .sort((a, b) => b.pprScore - a.pprScore || a.id.localeCompare(b.id));

  const nodeIds = [...nodes.keys()].sort((a, b) => (ppr.scores.get(b) ?? 0) - (ppr.scores.get(a) ?? 0) || a.localeCompare(b));
  return {
    clues,
    ppr,
    graph: { nodeCount: nodes.size, edgeCount: usedEdges.size, capped: considered >= MAX_EDGES || nodes.size >= MAX_NODES },
    nodeIds,
  };
}
