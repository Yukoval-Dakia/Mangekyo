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

const versionKey = (id: string, rev: number) => `${id}:${rev}`;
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
  const conceptKey = versionKey(root.ref.id, root.ref.rev);
  const visited = new Set([conceptKey]);
  const seenEdges = new Set<string>();
  let frontier = new Map<string, Frontier<Source, Value, Witness>>([[conceptKey, { source: concept, path: [] }]]);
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
      const from = edge.value.from.fact;
      const to = edge.value.to.fact;
      const forward = query.direction === 'inbound' ? undefined : frontier.get(versionKey(from.id, from.rev));
      const origin = forward ?? (query.direction === 'outbound' ? undefined : frontier.get(versionKey(to.id, to.rev)));
      if (!origin) continue;
      const target = forward ? edge.to : edge.from;
      const { id: targetId, rev } = target.sourceRef.fact;
      if (query.conceptsOnly && targetId === root.ref.id) continue;
      const fact = edge.opened.find(([item]) => item.ref.id === targetId && item.ref.rev === rev)?.[0];
      if (!fact) continue;
      if (seenEdges.size === graphLimit) return output(true);
      seenEdges.add(id);
      const hit: Traversed<Value> = { ...edge.value, hop, traversal: forward ? 'forward' : 'reverse' };
      const path: Frontier<Source, Value, Witness>['path'] = [...origin.path, { hit, opened: edge.opened }];
      const key = versionKey(targetId, rev);
      const decision = matchNode(target, fact, hop, hit);
      if (decision?.kind === 'prune') {
        visited.add(key);
        continue;
      }
      if (decision?.kind === 'accept') {
        for (const step of path) {
          if (edges.has(step.hit.id)) continue;
          edges.set(step.hit.id, step.hit);
          witnesses.push(...step.opened);
        }
        if (!visited.has(key)) results.push(decision.value);
      }
      if (!visited.has(key)) {
        visited.add(key);
        next.set(key, { source: target, path });
      }
    }
    frontier = next;
  }
  return output(false);
}
