import { factId, listPausedMemoryTargets, type FactId, type ReadTransaction } from '@mangekyo/kernel';

export const memoryHoldType = 'companion.memoryHold';
export const setMemoryHoldCommand = 'companion.setMemoryHold';

export type KeypointKind = 'hard' | 'soft';

/** One compressed keypoint. Text is verbatim-extractive from its source and never mid-word. */
export type MemoryKeypoint = {
  readonly lane: KeypointKind;
  readonly topic: 'goal' | 'preference' | 'refusal' | 'misconception' | 'mastery' | 'confusion' | 'attempt' | 'context';
  readonly text: string;
  readonly state: string;
  readonly why: string;
  readonly path?: readonly string[];
  readonly sourceRefs: readonly { id: string; rev: number }[];
  /** Memory fact this keypoint compresses; used for hold / correct / forget anchors. */
  readonly factRef?: { id: string; rev: number };
  readonly conclusionTier?: 'explicit' | 'deductive' | 'inductive' | 'contradiction';
  readonly truncated: boolean;
};

export type KeypointCandidate = MemoryKeypoint & { readonly priority: number };
export type OmissionCause = 'held' | 'revoked' | 'save_only' | 'expired' | 'budget' | 'basis_stale';

export type KeypointBrief = {
  readonly keypoints: readonly MemoryKeypoint[];
  readonly graph: {
    readonly nodeCount: number;
    readonly edgeCount: number;
    readonly capped: boolean;
  };
  readonly omissions: readonly { cause: OmissionCause; count: number }[];
  readonly stats: {
    readonly hardCount: number;
    readonly softCount: number;
    readonly bytes: number;
  };
};

export const HARD_LIMIT = 4;
export const HARD_CHARS = 80;
export const SOFT_LIMIT = 6;
export const SOFT_CHARS = 60;
export const MAX_NODES = 8;
export const MAX_EDGES = 12;

function codepoints(text: string): number {
  return [...text].length;
}

export function compressKeypointText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const cleaned = text.trim();
  if (!cleaned) return { text: '', truncated: false };
  if (codepoints(cleaned) <= maxChars) return { text: cleaned, truncated: false };
  const sentences = cleaned.split(/(?<=[。！？!?；;\n])|(?<=\.)\s+/u).filter(part => part.length);
  const takeUnits = (units: readonly string[]) => {
    const taken: string[] = [];
    let used = 0;
    for (const unit of units) {
      const length = codepoints(unit);
      if (used + length > maxChars) break;
      taken.push(unit);
      used += length;
    }
    return taken.join('').replace(/\s+/gu, ' ');
  };
  if (sentences.length && codepoints(sentences[0]!) <= maxChars) {
    const kept = takeUnits(sentences);
    return { text: kept.trimEnd(), truncated: true };
  }
  return { text: '', truncated: true };
}

export function memoryHoldValue(input: unknown): { target: FactId; held: boolean } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('暂不带入标记格式无效。');
  const { target, held } = input as Record<string, unknown>;
  if (typeof target !== 'string' || typeof held !== 'boolean') throw new Error('暂不带入标记缺少目标或状态。');
  return { target: factId(target), held };
}

/** Live hold targets. Tombstones, retractions and deleted targets already excluded. */
export async function listMemoryHolds(tx: ReadTransaction): Promise<ReadonlySet<string>> {
  const { rows } = await listPausedMemoryTargets(tx, memoryHoldType);
  return new Set(rows.map(row => row.target));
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
  const count = (cause: OmissionCause, n = 1) => omissions.set(cause, (omissions.get(cause) ?? 0) + n);
  for (const entry of input.dropped ?? []) count(entry.cause, entry.count);

  const sorted = [...input.candidates].sort((left, right) => left.priority - right.priority);
  const seen = new Set<string>();
  const hard: MemoryKeypoint[] = [];
  const soft: MemoryKeypoint[] = [];
  let bytes = 0;
  const budget = input.byteBudget ?? Number.MAX_SAFE_INTEGER;

  for (const candidate of sorted) {
    if (candidate.lane === 'hard' && candidate.conclusionTier === 'inductive') {
      continue;
    }
    const lane = candidate.lane === 'hard' ? hard : soft;
    const laneLimit = candidate.lane === 'hard' ? HARD_LIMIT : SOFT_LIMIT;
    if (lane.length >= laneLimit) {
      count('budget');
      continue;
    }
    if ((candidate.factRef && input.held.has(candidate.factRef.id)) || candidate.sourceRefs.some(ref => input.held.has(ref.id))) {
      count('held');
      continue;
    }
    const compressed = compressKeypointText(candidate.text, candidate.lane === 'hard' ? HARD_CHARS : SOFT_CHARS);
    if (!compressed.text) {
      count('budget');
      continue;
    }
    const digest = `${candidate.lane}:${compressed.text}`;
    if (seen.has(digest)) continue;
    seen.add(digest);
    const share = candidate.lane === 'hard' ? Math.floor(budget * 0.3) : budget - Math.floor(budget * 0.3);
    const laneBytes = lane.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0);
    const itemBytes = Buffer.byteLength(compressed.text);
    if (bytes + itemBytes > budget || laneBytes + itemBytes > share) {
      count('budget');
      continue;
    }
    bytes += itemBytes;
    const { priority: _priority, ...point } = candidate;
    lane.push({ ...point, text: compressed.text, truncated: candidate.truncated || compressed.truncated });
  }

  const graph = input.graph ?? { nodeCount: 0, edgeCount: 0, capped: false };
  return {
    keypoints: [...hard, ...soft],
    graph,
    omissions: [...omissions.entries()].map(([cause, n]) => ({ cause, count: n })),
    stats: { hardCount: hard.length, softCount: soft.length, bytes },
  };
}

export type NetworkSignal = {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly mastery: { level: string; score: number | null; retrievability: number | null; evidenceCount: number };
  readonly misconceptions: readonly { id: string; summary: string; status: string; supportCount: number; contradictCount: number }[];
  readonly recentAttempts: readonly { verdict: string; errorStage?: string; occurredAt: string | null; itemId: string }[];
  readonly graphNeighbors: readonly { id: string; title: string; relation: string; direction: 'in' | 'out' }[];
  readonly witnessFactIds: readonly string[];
};

export type RecallGraphEdge = {
  readonly targetId: string;
  readonly relation: string;
  readonly direction: 'in' | 'out';
  readonly sourceId: string | null;
  readonly edgeFactId?: string;
};

export async function walkMemoryGraph<Ref extends { id: string; rev: number }>(
  anchors: readonly string[],
  ports: {
    neighbors(id: string): readonly RecallGraphEdge[];
    open(id: string): Promise<{ ref: Ref; label: string } | undefined>;
    verify(from: string, edge: RecallGraphEdge): Promise<readonly Ref[] | undefined>;
  },
) {
  const nodes = new Map<string, { labels: string[]; refs: readonly Ref[] }>();
  const roots = [...new Set(anchors)].slice(0, MAX_NODES);
  let capped = anchors.length > MAX_NODES;
  let edgeCount = 0;
  let omitted = 0;
  const candidates: KeypointCandidate[] = [];
  const witnesses: Ref[] = [];
  for (const id of roots) {
    const node = await ports.open(id);
    if (node) nodes.set(id, { labels: [node.label], refs: [node.ref] });
    else omitted++;
  }
  let frontier = [...nodes.keys()];
  for (let hop = 1; hop <= 2 && frontier.length; hop++) {
    const next: string[] = [];
    for (const id of frontier) {
      const path = nodes.get(id)!;
      for (const edge of ports.neighbors(id).slice(0, 24)) {
        if (!edge.sourceId || nodes.has(edge.targetId)) continue;
        if (nodes.size >= MAX_NODES || edgeCount >= MAX_EDGES) {
          capped = true;
          break;
        }
        const target = await ports.open(edge.targetId);
        const basis = target && await ports.verify(id, edge);
        if (!target || !basis?.length) {
          omitted++;
          continue;
        }
        const labels = [...path.labels, target.label];
        const refs = [...path.refs, target.ref, ...basis];
        nodes.set(edge.targetId, { labels, refs });
        next.push(edge.targetId);
        edgeCount++;
        const text = edge.relation === 'targets_concept' && edge.direction === 'out'
          ? `当前对象涉及${target.label}`
          : edge.relation === 'study_mark' && target.label !== '知识点' ? `本题标过「${target.label}」`
          : edge.relation === 'prereq_of'
          ? `${edge.direction === 'in' ? target.label : path.labels.at(-1)}是前置概念`
          : edge.relation === 'contrasts_with' ? `可对照${target.label}辨析` : '';
        if (!text) continue;
        candidates.push({
          lane: 'soft', topic: 'confusion', priority: 20 + hop, text, path: labels,
          state: 'context', why: '本轮对象的知识关系。',
          sourceRefs: [...new Map(refs.map(({ id, rev }) => [`${id}:${rev}`, { id, rev }])).values()], truncated: false,
        });
        witnesses.push(...refs);
      }
    }
    frontier = next;
  }
  return { nodes, candidates, witnesses, omitted, graph: { nodeCount: nodes.size, edgeCount, capped } };
}

const masteryWhy: Record<string, string> = {
  fragile: '近期独立作答仍出错，需要先巩固。',
  developing: '已有进展但未稳定，继续观察。',
  solid: '近期独立作答稳定。',
  unknown: '还缺少独立作答证据，不能武断判断。',
};

function shortName(title: string, max = 18): string {
  const points = [...title];
  return points.length <= max ? title : points.slice(0, max).join('');
}

/** Soft keypoints and their 1–2 hop paths from authorized learner-model signals; hard caps 8 nodes / 12 edges, no cycles. */
export function softKeypointsFromSignals(signals: readonly NetworkSignal[], scopeLinkIds: readonly string[],
  revisionFor: (id: string) => number | undefined): {
  candidates: KeypointCandidate[];
  graph: { nodeCount: number; edgeCount: number; capped: boolean };
} {
  const candidates: KeypointCandidate[] = [];
  const nodes = new Set<string>();
  const edges = new Set<string>();
  let capped = false;
  const admitNode = (id: string) => {
    if (nodes.has(id)) return true;
    if (nodes.size >= MAX_NODES) {
      capped = true;
      return false;
    }
    nodes.add(id);
    return true;
  };
  const admitEdge = (key: string) => {
    if (edges.has(key)) return false;
    if (edges.size >= MAX_EDGES) {
      capped = true;
      return false;
    }
    edges.add(key);
    return true;
  };

  for (const signal of signals) {
    if (!admitNode(signal.id)) continue;
    const anchored = scopeLinkIds.includes(signal.id);
    const pathPrefix = anchored ? ['当前对象'] : [];
    const refs = signal.witnessFactIds.flatMap(id => {
      const rev = revisionFor(id);
      return rev === undefined ? [] : [{ id, rev }];
    });
    if (!refs.length) continue;

    if (signal.mastery.level !== 'solid' && signal.mastery.level !== 'unknown' && signal.mastery.evidenceCount > 0) {
      const verdicts = signal.recentAttempts.slice(0, 2)
        .map(attempt => (attempt.verdict === 'incorrect' ? '错' : attempt.verdict === 'correct' ? '对' : '部分')).join('、');
      candidates.push({
        lane: 'soft', topic: 'mastery', priority: 10,
        text: `${shortName(signal.title)}需巩固${verdicts ? `，近次作答${verdicts}` : ''}`,
        state: signal.mastery.level, why: masteryWhy[signal.mastery.level] ?? masteryWhy.unknown!,
        path: [...pathPrefix, shortName(signal.title)], sourceRefs: refs,
        truncated: false,
      });
    }
    for (const misconception of signal.misconceptions) {
      const rev = revisionFor(misconception.id);
      candidates.push({
        lane: 'soft', topic: 'misconception', priority: 5,
        text: `${shortName(signal.title)}：${misconception.summary}`,
        state: misconception.status,
        why: misconception.contradictCount > 0 ? '存在反证，按可质疑理解保留。' : `有 ${misconception.supportCount} 条支持证据。`,
        path: [...pathPrefix, shortName(signal.title)], sourceRefs: refs,
        ...(rev === undefined ? {} : { factRef: { id: misconception.id, rev } }), truncated: false,
      });
    }
    // 1–2 hop paths: anchor → concept → prereq/contrast. Path length itself prevents cycles; no third hop is walked.
    const prereq = signal.graphNeighbors.find(n => n.relation === 'prereq_of' && n.direction === 'in');
    if (prereq && admitNode(prereq.id) && admitEdge(`${signal.id}->${prereq.id}:prereq_of`)) {
      candidates.push({
        lane: 'soft', topic: 'confusion', priority: 20,
        text: `${shortName(signal.title)}以${shortName(prereq.title)}为先修`,
        state: 'context', why: '前置短板会影响当前概念的理解。',
        path: [...pathPrefix, shortName(signal.title), shortName(prereq.title)],
        sourceRefs: refs, truncated: false,
      });
    }
    const contrast = signal.graphNeighbors.find(n => n.relation === 'contrasts_with');
    if (contrast && admitNode(contrast.id) && admitEdge(`${signal.id}->${contrast.id}:contrasts_with`)) {
      candidates.push({
        lane: 'soft', topic: 'confusion', priority: 25,
        text: `${shortName(signal.title)}与${shortName(contrast.title)}易混`,
        state: 'context', why: '对比混淆概念，提示时须分清。',
        path: [...pathPrefix, shortName(signal.title), shortName(contrast.title)],
        sourceRefs: refs, truncated: false,
      });
    }
  }
  return { candidates, graph: { nodeCount: nodes.size, edgeCount: edges.size, capped } };
}
