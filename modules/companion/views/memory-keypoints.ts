import { factId, isRecord, type FactId } from '@mangekyo/kernel';
import { compressKeypointText, dedupeWitnesses, truncateCodepoints } from './recall-budget.ts';

export { compressKeypointText };

export const memoryHoldType = 'companion.memoryHold';
export const setMemoryHoldCommand = 'companion.setMemoryHold';
export const HARD_LIMIT = 4;
export const HARD_CHARS = 80;
export const SOFT_LIMIT = 6;
export const SOFT_CHARS = 60;
export const MAX_NODES = 8;
export const MAX_EDGES = 12;

export type KeypointKind = 'hard' | 'soft';
export type MemoryKeypoint = {
  readonly lane: KeypointKind;
  readonly topic: 'goal' | 'preference' | 'refusal' | 'misconception' | 'mastery' | 'confusion' | 'attempt' | 'context';
  readonly text: string;
  readonly state: string;
  readonly why: string;
  readonly path?: readonly string[];
  readonly sourceRefs: readonly { id: string; rev: number }[];
  readonly factRef?: { id: string; rev: number };
  readonly conclusionTier?: 'explicit' | 'deductive' | 'inductive' | 'contradiction';
  readonly truncated: boolean;
};
export type KeypointCandidate = MemoryKeypoint & { readonly priority: number };
export type OmissionCause = 'held' | 'revoked' | 'save_only' | 'expired' | 'budget' | 'basis_stale';
export type KeypointBrief = {
  readonly keypoints: readonly MemoryKeypoint[];
  readonly graph: { readonly nodeCount: number; readonly edgeCount: number; readonly capped: boolean };
  readonly omissions: readonly { cause: OmissionCause; count: number }[];
  readonly stats: { readonly hardCount: number; readonly softCount: number; readonly bytes: number };
};
export type NetworkSignal = {
  readonly id: string; readonly kind: string; readonly title: string;
  readonly mastery: { level: string; score: number | null; retrievability: number | null; evidenceCount: number };
  readonly misconceptions: readonly { id: string; summary: string; status: string; supportCount: number; contradictCount: number }[];
  readonly recentAttempts: readonly { verdict: string; errorStage?: string; occurredAt: string | null; itemId: string }[];
  readonly graphNeighbors: readonly { id: string; title: string; relation: string; direction: 'in' | 'out' }[];
  readonly witnessFactIds: readonly string[];
};
export type RecallGraphEdge = {
  readonly targetId: string; readonly relation: string; readonly direction: 'in' | 'out'; readonly sourceId: string | null; readonly edgeFactId?: string;
};
export type RecallGraphSnapshot<Ref extends { id: string; rev: number }> = {
  readonly nodes: ReadonlyMap<string, { readonly ref: Ref; readonly label: string }>;
  readonly edges: ReadonlyMap<string, readonly (RecallGraphEdge & { readonly basis?: readonly Ref[] })[]>;
};

export function memoryHoldValue(input: unknown): { target: FactId; held: boolean } {
  if (!isRecord(input)) throw new Error('暂不带入标记格式无效。');
  const { target, held } = input;
  if (typeof target !== 'string' || typeof held !== 'boolean') throw new Error('暂不带入标记缺少目标或状态。');
  return { target: factId(target), held };
}

/** Deduplicate by compressed text, drop held items, enforce lane budgets without half-sentences. */
export function assembleKeypointBrief(input: {
  readonly candidates: readonly KeypointCandidate[];
  readonly held: ReadonlySet<string>;
  readonly dropped?: readonly { cause: OmissionCause; count: number }[];
  readonly graph?: { nodeCount: number; edgeCount: number; capped: boolean };
  readonly byteBudget?: number;
}): KeypointBrief {
  const omissions = new Map<OmissionCause, number>();
  const count = (cause: OmissionCause, n = 1) => {
    omissions.set(cause, (omissions.get(cause) ?? 0) + n);
  };
  for (const entry of input.dropped ?? []) count(entry.cause, entry.count);

  const seen = new Set<string>();
  const budget = input.byteBudget ?? Number.MAX_SAFE_INTEGER;
  const hardShare = Math.floor(budget * 0.3);
  const lanes = {
    hard: { points: new Array<MemoryKeypoint>(), limit: HARD_LIMIT, chars: HARD_CHARS, share: hardShare, bytes: 0 },
    soft: { points: new Array<MemoryKeypoint>(), limit: SOFT_LIMIT, chars: SOFT_CHARS, share: budget - hardShare, bytes: 0 },
  };
  const { hard, soft } = lanes;

  const held = ({ factRef, sourceRefs }: KeypointCandidate) =>
    (factRef && input.held.has(factRef.id)) || sourceRefs.some(ref => input.held.has(ref.id));
  const admit = (candidate: KeypointCandidate) => {
    const lane = lanes[candidate.lane];
    if (lane === hard && candidate.conclusionTier === 'inductive') return;
    if (lane.points.length >= lane.limit) return count('budget');
    if (held(candidate)) return count('held');
    const compressed = compressKeypointText(candidate.text, lane.chars);
    if (!compressed.text) return count('budget');
    const digest = `${candidate.lane}:${compressed.text}`;
    if (seen.has(digest)) return;
    seen.add(digest);
    const itemBytes = Buffer.byteLength(compressed.text);
    if (hard.bytes + soft.bytes + itemBytes > budget || lane.bytes + itemBytes > lane.share) return count('budget');
    lane.bytes += itemBytes;
    const { priority: _priority, ...point } = candidate;
    lane.points.push({ ...point, text: compressed.text, truncated: candidate.truncated || compressed.truncated });
  };
  [...input.candidates].sort((a, b) => a.priority - b.priority).forEach(admit);
  return {
    keypoints: [...hard.points, ...soft.points],
    graph: input.graph ?? { nodeCount: 0, edgeCount: 0, capped: false },
    omissions: [...omissions.entries()].map(([cause, n]) => ({ cause, count: n })),
    stats: { hardCount: hard.points.length, softCount: soft.points.length, bytes: hard.bytes + soft.bytes },
  };
}

function relationText(edge: RecallGraphEdge, from: string, to: string) {
  if (edge.relation === 'targets_concept' && edge.direction === 'out') return `当前对象涉及${to}`;
  if (edge.relation === 'study_mark' && to !== '知识点') return `本题标过「${to}」`;
  if (edge.relation === 'prereq_of') return `${edge.direction === 'in' ? to : from}是前置概念`;
  return edge.relation === 'contrasts_with' ? `可对照${to}辨析` : '';
}

export function walkMemoryGraph<Ref extends { id: string; rev: number }>(
  anchors: readonly string[],
  snapshot: RecallGraphSnapshot<Ref>,
) {
  const nodes = new Map<string, { labels: string[]; refs: readonly Ref[] }>();
  let capped = anchors.length > MAX_NODES;
  let edgeCount = 0;
  let omitted = 0;
  const candidates: KeypointCandidate[] = [];
  const witnesses: Ref[] = [];
  for (const id of [...new Set(anchors)].slice(0, MAX_NODES)) {
    const node = snapshot.nodes.get(id);
    if (node) nodes.set(id, { labels: [node.label], refs: [node.ref] });
    else omitted += 1;
  }
  // Map visits newly appended paths in breadth-first order. Two-hop paths are leaves.
  for (const [id, path] of nodes) {
    const hop = path.labels.length;
    if (hop > 2) break;
    for (const edge of (snapshot.edges.get(id) ?? []).slice(0, 24)) {
      if (!edge.sourceId || nodes.has(edge.targetId)) continue;
      if (nodes.size >= MAX_NODES || edgeCount >= MAX_EDGES) {
        capped = true;
        break;
      }
      const target = snapshot.nodes.get(edge.targetId);
      if (!target || !edge.basis?.length) {
        omitted += 1;
        continue;
      }
      const labels = [...path.labels, target.label];
      const refs = [...path.refs, target.ref, ...edge.basis];
      nodes.set(edge.targetId, { labels, refs });
      edgeCount += 1;
      const text = relationText(edge, path.labels.at(-1)!, target.label);
      if (!text) continue;
      candidates.push({
        lane: 'soft', topic: 'confusion', priority: 20 + hop, text, path: labels,
        state: 'context', why: '本轮对象的知识关系。',
        sourceRefs: dedupeWitnesses(refs).map(({ id, rev }) => ({ id, rev })), truncated: false,
      });
      witnesses.push(...refs);
    }
  }
  return { nodes, candidates, witnesses, omitted, graph: { nodeCount: nodes.size, edgeCount, capped } };
}

const MASTERY_WHY: Record<string, string> = {
  fragile: '近期独立作答仍出错，需要先巩固。',
  developing: '已有进展但未稳定，继续观察。',
  solid: '近期独立作答稳定。',
  unknown: '还缺少独立作答证据，不能武断判断。',
};

/** Soft keypoints and their 1–2 hop paths from authorized learner-model signals; hard caps 8 nodes / 12 edges, no cycles. */
export function softKeypointsFromSignals(
  signals: readonly NetworkSignal[], scopeLinkIds: readonly string[], revisionFor: (id: string) => number | undefined,
): { candidates: KeypointCandidate[]; graph: { nodeCount: number; edgeCount: number; capped: boolean } } {
  const candidates: KeypointCandidate[] = [];
  const nodes = new Set<string>();
  const edges = new Set<string>();
  let capped = false;
  const admit = (set: Set<string>, key: string, max: number, allowExisting: boolean) => {
    if (set.has(key)) return allowExisting;
    if (set.size >= max) {
      capped = true;
      return false;
    }
    set.add(key);
    return true;
  };

  for (const signal of signals) {
    if (!admit(nodes, signal.id, MAX_NODES, true)) continue;
    const refs = signal.witnessFactIds.flatMap(id => {
      const rev = revisionFor(id);
      return rev === undefined ? [] : [{ id, rev }];
    });
    if (!refs.length) continue;
    const title = truncateCodepoints(signal.title, 18);
    const path = scopeLinkIds.includes(signal.id) ? ['当前对象', title] : [title];

    if (signal.mastery.level !== 'solid' && signal.mastery.level !== 'unknown' && signal.mastery.evidenceCount > 0) {
      const verdicts = signal.recentAttempts.slice(0, 2)
        .map(a => (a.verdict === 'incorrect' ? '错' : a.verdict === 'correct' ? '对' : '部分')).join('、');
      candidates.push({
        lane: 'soft', topic: 'mastery', priority: 10,
        text: `${title}需巩固${verdicts ? `，近次作答${verdicts}` : ''}`,
        state: signal.mastery.level, why: MASTERY_WHY[signal.mastery.level] ?? MASTERY_WHY.unknown!,
        path, sourceRefs: refs, truncated: false,
      });
    }
    for (const m of signal.misconceptions) {
      const rev = revisionFor(m.id);
      candidates.push({
        lane: 'soft', topic: 'misconception', priority: 5, text: `${title}：${m.summary}`, state: m.status,
        why: m.contradictCount > 0 ? '存在反证，按可质疑理解保留。' : `有 ${m.supportCount} 条支持证据。`,
        path, sourceRefs: refs, ...(rev === undefined ? {} : { factRef: { id: m.id, rev } }), truncated: false,
      });
    }
    const addNeighbor = (neighbor: NetworkSignal['graphNeighbors'][number] | undefined) => {
      if (!neighbor || !admit(nodes, neighbor.id, MAX_NODES, true)) return;
      if (!admit(edges, `${signal.id}->${neighbor.id}:${neighbor.relation}`, MAX_EDGES, false)) return;
      const other = truncateCodepoints(neighbor.title, 18);
      const { priority, text, why } = neighbor.relation === 'prereq_of'
        ? { priority: 20, text: `${title}以${other}为先修`, why: '前置短板会影响当前概念的理解。' }
        : { priority: 25, text: `${title}与${other}易混`, why: '对比混淆概念，提示时须分清。' };
      candidates.push({
        lane: 'soft', topic: 'confusion', priority, text, state: 'context', why,
        path: [...path, other], sourceRefs: refs, truncated: false,
      });
    };
    addNeighbor(signal.graphNeighbors.find(n => n.relation === 'prereq_of' && n.direction === 'in'));
    addNeighbor(signal.graphNeighbors.find(n => n.relation === 'contrasts_with'));
  }
  return { candidates, graph: { nodeCount: nodes.size, edgeCount: edges.size, capped } };
}
