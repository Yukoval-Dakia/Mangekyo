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
) {
  const edges = new Map<string, Traversed<Value>>();
  const results: Result[] = [];
  const witnesses: Witness[] = [];
  const rootMatch = matchNode(concept, root, 0);
  if (rootMatch?.kind === 'accept') results.push(rootMatch.value);
  const conceptKey = versionKey(root.ref);
  const visited = new Set([conceptKey]);
  const seenEdges = new Set<string>();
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
  function commitPath(path: Frontier<Source, Value, Witness>['path']) {
    for (const { hit, opened } of path) {
      if (edges.has(hit.id)) continue;
      edges.set(hit.id, hit);
      witnesses.push(...opened);
    }
  }
  const output = (truncated: boolean) => ({
    conceptRef: concept.sourceRef,
    results,
    edges: [...edges.values()].sort((left, right) => left.hop - right.hop),
    witnesses,
    truncated,
  });
  for (let hop = 1; hop <= query.hops && frontier.size; hop++) {
    const endpoints = [...frontier.values()].map(record => record.source.sourceRef.fact);
    const next = new Map<string, Frontier<Source, Value, Witness>>();
    for await (const edge of nextEdges(endpoints, seenEdges)) {
      const id = edge.value.id;
      if (seenEdges.has(id)) continue;
      const step = witnessedStep(edge);
      if (!step) continue;
      if (seenEdges.size === graphLimit) return output(true);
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
      commitPath(path);
      if (firstVisit) results.push(decision.value);
    }
    frontier = next;
  }
  return output(false);
}
