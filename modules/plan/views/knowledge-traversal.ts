import type { FactSnapshot } from '@mangekyo/kernel';

type Version = { readonly id: string; readonly rev: number };
type Reference = { readonly fact: Version };
type Node = { readonly sourceRef: Reference };
type EdgeValue = { readonly id: string; readonly from: Reference; readonly to: Reference };
export type Traversed<Value> = Value & { hop: number; traversal: 'forward' | 'reverse' };
export type OpenedGraphEdge<Source extends Node, Value extends EdgeValue, Witness> = {
  readonly value: Value;
  readonly from: Source;
  readonly to: Source;
  readonly opened: readonly Witness[];
};
export type GraphMatchDecision<Result> =
  | { readonly kind: 'accept'; readonly value: Result }
  | { readonly kind: 'prune' }
  | undefined;

type Frontier<Source, Value, Witness> = {
  readonly source: Source;
  readonly path: readonly { hit: Traversed<Value>; opened: readonly Witness[] }[];
};

const versionKey = ({ id, rev }: Version) => `${id}:${rev}`;
const graphLimit = 64;
const defaultMaxBytes = 32 * 1024;
const defaultMaxScanEdges = 1024;

export type GraphPaginationOptions<Value, Result> = Readonly<{
  skipEdges?: number;
  pageLimit?: number;
  maxBytes?: number;
  maxScanEdges?: number;
  estimateBytes?: (edge: Traversed<Value>, node?: Result) => number;
}>;

/** Walk only authorized edges and return the committed path proofs in order. */
export async function traverseKnowledgeGraph<
  Source extends Node,
  Value extends EdgeValue,
  Witness extends readonly [FactSnapshot, ...unknown[]],
  Result,
>(
  query: { hops: number; direction: 'inbound' | 'outbound' | 'both'; conceptsOnly?: boolean },
  concept: Source,
  root: FactSnapshot,
  nextEdges: (
    endpoints: readonly Source['sourceRef']['fact'][],
    seenEdges: ReadonlySet<string>,
  ) => AsyncIterable<OpenedGraphEdge<Source, Value, Witness>>,
  matchNode: (source: Source, fact: FactSnapshot, hop: number, edge?: Traversed<Value>) => GraphMatchDecision<Result>,
  pagination?: GraphPaginationOptions<Value, Result>,
) {
  const skipEdges = Math.max(0, Math.floor(pagination?.skipEdges ?? 0));
  const pageLimit = Math.max(1, Math.min(graphLimit, Math.floor(pagination?.pageLimit ?? graphLimit)));
  const maxBytes = pagination?.maxBytes !== undefined
    ? Math.max(512, Math.min(defaultMaxBytes, pagination.maxBytes)) : undefined;
  const maxScanEdges = Math.max(
    skipEdges + pageLimit + 1,
    Math.min(defaultMaxScanEdges, Math.floor(pagination?.maxScanEdges ?? defaultMaxScanEdges)),
  );
  const maxHops = Math.max(0, Math.min(3, Math.floor(query.hops)));
  const edges = new Map<string, Traversed<Value>>();
  const results: Result[] = [];
  const witnesses: Witness[] = [];
  const emittedNodes = new Set<string>();
  const conceptKey = versionKey(root.ref);
  const rootMatch = matchNode(concept, root, 0);
  if (rootMatch?.kind === 'accept') {
    emittedNodes.add(conceptKey);
    if (skipEdges === 0) results.push(rootMatch.value);
  }
  const visited = new Set([conceptKey]);
  const seenEdges = new Set<string>();
  const committedEdges = new Set<string>();
  let usedBytes = 0;
  let frontier = new Map<string, Frontier<Source, Value, Witness>>([[conceptKey, { source: concept, path: [] }]]);
  function witnessedStep(edge: OpenedGraphEdge<Source, Value, Witness>) {
    const forward = query.direction !== 'inbound' && frontier.get(versionKey(edge.value.from.fact));
    const origin = forward || (query.direction !== 'outbound' && frontier.get(versionKey(edge.value.to.fact)));
    if (!origin) return;
    const target = forward ? edge.to : edge.from;
    const { id, rev } = target.sourceRef.fact;
    if (query.conceptsOnly && id === root.ref.id) return;
    const fact = edge.opened.find(([item]) => item.ref.id === id && item.ref.rev === rev)?.[0];
    if (!fact) return;
    return { origin, target, fact, traversal: forward ? 'forward' : 'reverse' } as const;
  }
  const edgeBytes = (hit: Traversed<Value>, node?: Result) =>
    pagination?.estimateBytes
      ? pagination.estimateBytes(hit, node)
      : Buffer.byteLength(JSON.stringify(node ? [hit, node] : hit));
  function commitPath(
    path: Frontier<Source, Value, Witness>['path'], nodeKey: string, node?: Result,
  ): 'ok' | 'page_full' {
    const fresh = path.filter(({ hit }) => !committedEdges.has(hit.id));
    if (!fresh.length) {
      if (node !== undefined && !emittedNodes.has(nodeKey)) {
        emittedNodes.add(nodeKey);
        if (committedEdges.size >= skipEdges) results.push(node);
      }
      return 'ok';
    }
    const afterCommit = committedEdges.size + fresh.length;
    const pageAdditions = Math.max(0, afterCommit - Math.max(skipEdges, committedEdges.size));
    if (pageAdditions > 0 && edges.size + pageAdditions > pageLimit) return 'page_full';
    let addBytes = 0;
    if (maxBytes !== undefined && pageAdditions > 0) {
      for (const [idx, { hit }] of fresh.entries()) {
        if (committedEdges.size + idx < skipEdges) continue;
        addBytes += edgeBytes(hit, idx === fresh.length - 1 ? node : undefined);
      }
      if (edges.size > 0 && usedBytes + addBytes > maxBytes) return 'page_full';
    }
    for (const { hit, opened } of fresh) {
      const idx = committedEdges.size;
      committedEdges.add(hit.id);
      if (idx >= skipEdges) {
        edges.set(hit.id, hit);
        witnesses.push(...opened);
      }
    }
    usedBytes += addBytes;
    if (node !== undefined && !emittedNodes.has(nodeKey)) {
      emittedNodes.add(nodeKey);
      if (committedEdges.size > skipEdges) results.push(node);
    }
    return 'ok';
  }
  const output = (truncated: boolean, hitScanCap = false) => {
    const nextSkipEdges = truncated && !hitScanCap ? committedEdges.size : undefined;
    return {
      conceptRef: concept.sourceRef,
      results,
      edges: [...edges.values()].sort((left, right) => left.hop - right.hop),
      witnesses,
      truncated,
      incomplete: truncated,
      ...(nextSkipEdges !== undefined && nextSkipEdges > skipEdges ? { nextSkipEdges } : {}),
    };
  };
  for (let hop = 1; hop <= maxHops && frontier.size; hop++) {
    const endpoints = [...frontier.values()].map(record => record.source.sourceRef.fact);
    const next = new Map<string, Frontier<Source, Value, Witness>>();
    for await (const edge of nextEdges(endpoints, seenEdges)) {
      const id = edge.value.id;
      if (seenEdges.has(id)) continue;
      const step = witnessedStep(edge);
      if (!step) continue;
      if (seenEdges.size >= maxScanEdges) return output(true, true);
      if (pagination === undefined && seenEdges.size === graphLimit) return output(true);
      seenEdges.add(id);
      const { origin, target, fact, traversal } = step;
      const hit: Traversed<Value> = { ...edge.value, hop, traversal };
      const path = [...origin.path, { hit, opened: edge.opened }];
      const key = versionKey(target.sourceRef.fact);
      const decision = matchNode(target, fact, hop, hit);
      const firstVisit = !visited.has(key);
      visited.add(key);
      if (decision?.kind === 'prune') continue;
      if (firstVisit) next.set(key, { source: target, path });
      if (decision?.kind !== 'accept') continue;
      if (commitPath(path, key, firstVisit ? decision.value : undefined) === 'page_full') return output(true);
    }
    frontier = next;
  }
  return output(false);
}
