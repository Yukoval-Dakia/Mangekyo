import { readReasoningChainBatch } from '@mangekyo/kernel';
import type { RecallPacket } from '@mangekyo/contracts/recall';
import { recallStudy } from './facade.ts';
import type { RetrievalPorts } from './retrieve.ts';
import {
  asReadTx, type CognitiveState, type ConclusionTier, type RetrievalTransaction, type StalenessWatermark, type Witness,
} from './types.ts';

export type DialecticDepth = 'quick' | 'deep';

export type ReasoningChainNode = {
  readonly id: string;
  readonly rev: number;
  readonly type: string;
  readonly text: string;
  readonly conclusionTier: ConclusionTier;
  readonly cognitiveState: CognitiveState;
  readonly sourceIds: readonly string[];
  readonly depth: number;
};

export type DialecticQueryResult = {
  readonly question: string;
  readonly depth: DialecticDepth;
  readonly recall: Pick<RecallPacket, 'receipt' | 'degraded' | 'omissions'>;
  readonly hnswUsed: boolean;
  readonly staleFallbackUsed: boolean;
  readonly watermark: readonly StalenessWatermark[];
  readonly items: readonly {
    readonly id: string;
    readonly text: string;
    readonly topic: string;
    readonly state: string;
    readonly why: string;
    readonly conclusionTier: ConclusionTier;
    readonly stale: boolean;
    readonly sourceRefs: readonly { id: string; rev: number }[];
  }[];
  readonly reasoningChains?: readonly ReasoningChainNode[];
  readonly contradictions?: readonly {
    readonly id: string;
    readonly text: string;
    readonly conclusionTier: ConclusionTier;
    readonly sourceIds: readonly string[];
    readonly resolutionRule: string;
  }[];
  readonly witnesses: readonly Witness[];
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function extractFactSummary(type: string, data: Record<string, unknown>): string {
  for (const [key, cap] of [['text', 240], ['rule', 240], ['answer', 240], ['title', 160]] as const) {
    const value = data[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, cap);
  }
  if (Array.isArray(data.strategy_steps)) {
    return data.strategy_steps.filter((s): s is string => typeof s === 'string').slice(0, 2).join('；').slice(0, 240);
  }
  return `[${type}]`;
}

function extractUpstreamIds(data: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  const addRef = (v: unknown) => {
    const rec = asRecord(v);
    if (typeof rec.id === 'string' && rec.id.trim()) ids.add(rec.id.trim());
  };
  if (Array.isArray(data.source_ids)) {
    for (const s of data.source_ids) if (typeof s === 'string' && s.trim()) ids.add(s.trim());
  }
  for (const key of ['evidence_refs', 'sourceRefs', 'evidence'] as const) {
    if (Array.isArray(data[key])) data[key].forEach(addRef);
  }
  addRef(data.supersedes);
  addRef(asRecord(data.belief).supersedes);
  return [...ids];
}

export type ReasoningChainAuthRow = {
  readonly id: string;
  readonly rev: number;
  readonly epoch: string;
  readonly type: string;
  readonly purpose: readonly string[];
  readonly data: unknown;
};

export type DialecticPorts = RetrievalPorts & {
  readonly checkAuthorized?: (row: ReasoningChainAuthRow) => Promise<boolean>;
  readonly allowedPurposes?: readonly string[];
};

const EXTERNAL_SOURCE_TYPES = new Set(['capture.source', 'content.externalSource']);

/**
 * Traverses authorized reasoning chains (`source_ids`, `evidence_refs`, `supersedes`) up to maxDepth,
 * strictly enforcing `purpose`, `retracted_rev IS NULL`, `r.kind = 'value'`, `tombstones`, and `held` exclusion.
 */
export async function getReasoningChain(
  tx: RetrievalTransaction,
  rootIds: readonly string[],
  options: {
    readonly held: ReadonlySet<string>;
    readonly maxDepth?: number;
    readonly maxNodes?: number;
    readonly allowedPurposes?: readonly string[];
    readonly checkAuthorized?: (row: ReasoningChainAuthRow) => Promise<boolean>;
  },
): Promise<{ readonly nodes: readonly ReasoningChainNode[]; readonly witnesses: readonly Witness[] }> {
  const maxDepth = Math.max(1, Math.min(4, options.maxDepth ?? 3));
  const maxNodes = Math.max(1, Math.min(32, options.maxNodes ?? 20));
  const allowedPurposes = options.allowedPurposes?.length
    ? [...new Set([...options.allowedPurposes, 'all'])]
    : ['teaching', 'all'];
  const visited = new Set<string>();
  const nodes: ReasoningChainNode[] = [];
  const witnesses: Witness[] = [];
  let frontier = [...new Set(rootIds)].filter(id => id && !options.held.has(id)).slice(0, maxNodes);

  for (let depth = 0; depth < maxDepth && frontier.length && nodes.length < maxNodes; depth += 1) {
    const batch = frontier.filter(id => !visited.has(id) && !options.held.has(id)).slice(0, maxNodes - nodes.length);
    if (!batch.length) break;
    batch.forEach(id => visited.add(id));

    const rows = await readReasoningChainBatch(asReadTx(tx), batch, allowedPurposes);

    const nextFrontier: string[] = [];
    for (const row of rows) {
      if (options.held.has(row.id)) continue;
      if (!row.purpose.some(p => allowedPurposes.includes(p))) continue;
      if (options.checkAuthorized) {
        if (!(await options.checkAuthorized(row))) continue;
      } else if (EXTERNAL_SOURCE_TYPES.has(row.type)) {
        continue;
      }
      const data = asRecord(row.data);
      const upstream = [...new Set([...(row.sourceIds ?? []), ...extractUpstreamIds(data)])].filter(id => !options.held.has(id));
      const conclusionTier: ConclusionTier = row.conclusionTier
        ?? (data.conclusion_tier === 'explicit' || data.conclusion_tier === 'deductive'
          || data.conclusion_tier === 'inductive' || data.conclusion_tier === 'contradiction'
          ? data.conclusion_tier
          : row.type === 'companion.claim' || row.type === 'learner.preference' ? 'explicit' : 'deductive');
      const cognitiveState: CognitiveState = row.cognitiveState ?? 'active';
      nodes.push({
        id: row.id, rev: row.rev, type: row.type, depth, conclusionTier, cognitiveState,
        text: extractFactSummary(row.type, data), sourceIds: upstream,
      });
      witnesses.push({ id: row.id, rev: row.rev, epoch: row.epoch, type: row.type, mode: 'following' });
      for (const up of upstream) if (!visited.has(up)) nextFrontier.push(up);
    }
    frontier = nextFrontier;
  }
  return { nodes, witnesses };
}

/**
 * On-demand dialectic query over the learner model (`query_learner_model`).
 * - `quick`: Filtered HNSW + BM25 + 15-step PPR + Staleness-Aware compact recall
 * - `deep`: additionally traverses `getReasoningChain` and surfaces dialectical contradictions
 */
export async function queryLearnerModel(
  tx: RetrievalTransaction,
  input: {
    readonly question: string;
    readonly depth?: 'quick' | 'deep' | 'dialectic';
    readonly anchors?: readonly string[];
    readonly tokenBudget?: number;
  },
  ports: DialecticPorts,
): Promise<DialecticQueryResult> {
  const question = input.question.trim().slice(0, 400);
  const depth: DialecticDepth = input.depth === 'deep' || input.depth === 'dialectic' ? 'deep' : 'quick';
  const recalled = await recallStudy(tx, {
    scene: 'dialectic', query: question, anchors: input.anchors ?? [], maxBytes: 4096,
    ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}),
  }, ports);
  const { receipt, degraded, omissions } = recalled.packet;
  const recall = { receipt, degraded, omissions };

  const witnessMap = new Map<string, Witness>();
  const addWitness = (w: Witness) => witnessMap.set(`${w.id}:${w.rev}:${w.epoch}`, w);

  const items = recalled.items.map(entry => {
    entry.witnesses.forEach(addWitness);
    const id = entry.point.factRef?.id ?? entry.witnesses[0]?.id ?? '';
    return {
      id, text: entry.point.text, topic: entry.point.topic, state: entry.point.state, why: entry.point.why,
      conclusionTier: entry.conclusionTier ?? entry.point.conclusionTier ?? 'deductive',
      stale: entry.stale === true || entry.point.stale === true, sourceRefs: entry.point.sourceRefs,
    };
  });

  if (depth === 'quick') {
    return {
      question, depth, items, recall,
      hnswUsed: recalled.hnswUsed, staleFallbackUsed: recalled.staleFallbackUsed,
      watermark: recalled.watermark, witnesses: [...witnessMap.values()],
    };
  }

  const rootIds = items.map(i => i.id).filter(Boolean);
  const allowedPurposes = ports.allowedPurposes?.length
    ? [...new Set([...ports.allowedPurposes, 'all'])]
    : ['teaching', 'all'];
  const extraWitnesses: Witness[] = [];
  const checkAuthorized = async (row: ReasoningChainAuthRow): Promise<boolean> => {
    if (ports.held.has(row.id) || !row.purpose.some(p => allowedPurposes.includes(p))) return false;
    if (ports.checkAuthorized) {
      return await ports.checkAuthorized(row);
    }
    const node = await ports.openNode(row.id);
    if (!node || node.witnesses.some(w => ports.held.has(w.id))) return false;
    const selfWitness = node.witnesses.find(w => w.id === row.id);
    if (selfWitness && (selfWitness.rev !== row.rev || selfWitness.epoch !== row.epoch)) return false;
    extraWitnesses.push(...node.witnesses);
    return true;
  };
  const chain = await getReasoningChain(tx, rootIds, {
    held: ports.held,
    maxDepth: 3,
    maxNodes: 24,
    allowedPurposes,
    checkAuthorized,
  });
  extraWitnesses.forEach(addWitness);
  chain.witnesses.forEach(addWitness);

  const contradictions = chain.nodes
    .filter(n => n.conclusionTier === 'contradiction' || n.cognitiveState === 'disputed')
    .map(n => ({
      id: n.id,
      text: n.text,
      conclusionTier: n.conclusionTier,
      sourceIds: n.sourceIds,
      resolutionRule: '本人显式声明（explicit）优先于实证演绎（deductive）与跨会话归纳（inductive）；保留双方证据链供对话核对。',
    }));

  return {
    question,
    depth,
    recall,
    hnswUsed: recalled.hnswUsed,
    staleFallbackUsed: recalled.staleFallbackUsed,
    watermark: recalled.watermark,
    items,
    reasoningChains: chain.nodes,
    contradictions,
    witnesses: [...witnessMap.values()],
  };
}
