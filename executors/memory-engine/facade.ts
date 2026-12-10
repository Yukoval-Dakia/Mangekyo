import { createHash } from 'node:crypto';
import {
  RECALL_CONTRACT_VERSION, parseRecallRequest,
  type RecallCandidate, type RecallCandidatePoint, type RecallChannel, type RecallDegradation, type RecallEmbeddingTrace,
  type RecallItem, type RecallOmission, type RecallPacket, type RecallRecipient, type RecallRequest, type RecallScene,
} from '@mangekyo/contracts/recall';
import { embedTextOutcome, normalizeVector } from './embedding-client.ts';
import { profileForScene } from './embedding-profiles.ts';
import { recallStudyCandidates, type RetrievalPorts } from './retrieve.ts';
import type { RetrievalTransaction } from './types.ts';

type Point = Omit<RecallCandidatePoint, 'lane' | 'topic'> & {
  readonly lane: 'hard' | 'soft';
  readonly topic: RecallItem['topic'];
  readonly path?: readonly string[];
};
type HardEntry = { readonly point: Point; readonly witnesses: RecallItem['witnesses']; readonly expiresAt?: string };
type Entry = Omit<RecallCandidate, 'point' | 'channels'> & { readonly point: Point; readonly channels: readonly RecallChannel[] };
const witnessKey = ({ id, rev, epoch }: RecallItem['witnesses'][number]) => JSON.stringify([id, rev, epoch]);
const primaryWitness = ({ point, witnesses }: Entry) => {
  const ref = point.factRef ?? point.sourceRefs[0];
  return witnesses.find(witness => witness.id === ref?.id && witness.rev === ref.rev);
};
const softBucket = (entry: Entry) => {
  if (primaryWitness(entry)?.type === 'learner.playbook') return 'playbook';
  if (entry.point.topic === 'misconception' || entry.point.topic === 'attempt') return 'pitfall';
  return 'concept';
};

type RecallPorts = RetrievalPorts & {
  readonly hard?: readonly HardEntry[];
  readonly format?: (point: Point) => { readonly text: string; readonly truncated: boolean };
};

async function recallLanes(tx: RetrievalTransaction, input: RecallRequest, ports: RecallPorts) {
  const request = parseRecallRequest(input);
  const { query, anchors, budget } = request;
  const profile = profileForScene(request.scene);
  const { embedding: supplied, hard: directives = [], format, ...lanes } = ports;
  const outcome = supplied
    ? normalizeVector(supplied.vector) ? { embedding: supplied } : { cause: 'embedding_empty_vector' as const }
    : query.trim() ? await embedTextOutcome(query, { task: profile }) : undefined;
  const embedding = outcome && 'embedding' in outcome ? outcome.embedding : undefined;
  const degraded: RecallDegradation[] = outcome && 'cause' in outcome ? [{ ...outcome, scene: request.scene, profile }] : [];
  const recalled = await recallStudyCandidates(tx, { query, anchors }, { ...lanes, ...(embedding ? { embedding } : {}) });

  const causes = new Map<RecallOmission['cause'], number>();
  const omit = (cause: RecallOmission['cause']) => causes.set(cause, (causes.get(cause) ?? 0) + 1);
  const items: Entry[] = [];
  const refs = new Set<string>();
  const texts = new Set<string>();
  const counts = { hard: 0, soft: 0 };
  const buckets = { playbook: 0, pitfall: 0, concept: 0 };
  const hard: Entry[] = directives.filter(entry => entry.point.lane === 'hard' && entry.point.conclusionTier !== 'inductive')
    .map(entry => ({ ...entry, concepts: [], channels: ['hard'] }));
  hard.sort((left, right) => left.point.priority - right.point.priority);
  const soft = collapseCrystals(recalled.items, () => omit('superseded_by_crystal'));

  for (const entry of [...hard, ...soft]) {
    const { point, witnesses } = entry;
    if (witnesses.some(witness => ports.held.has(witness.id))) {
      omit('held');
      continue;
    }
    const basis = primaryWitness(entry);
    if (!basis || !point.sourceRefs.length ||
        !point.sourceRefs.every(ref => witnesses.some(witness => witness.id === ref.id && witness.rev === ref.rev))) {
      omit('basis_stale');
      continue;
    }
    const key = point.factRef ? witnessKey(basis) : JSON.stringify(point.sourceRefs);
    const hardLane = point.lane === 'hard';
    const bucket = softBucket(entry);
    const compressed = format?.(point) ?? point;
    if (!compressed.text || refs.has(key) || texts.has(compressed.text)) continue;
    const candidate = { ...entry, point: { ...point, text: compressed.text, truncated: point.truncated || compressed.truncated } };
    const keypoints = [...items, candidate].map(studyPoint);
    const rendered = JSON.stringify({ keypoints });
    const bytes = Buffer.byteLength(rendered);
    const hardBytes = keypoints.filter(item => item.lane === 'hard').reduce((sum, item) => sum + Buffer.byteLength(item.text), 0);
    if (counts[point.lane] >= (hardLane ? 4 : 6) || (!hardLane && buckets[bucket] >= 2) ||
        bytes > budget.bytes || estimatedTokens(rendered) > budget.tokens || (hardLane && hardBytes > budget.bytes * 0.3)) {
      omit('budget');
      continue;
    }
    counts[point.lane] += 1;
    if (!hardLane) buckets[bucket] += 1;
    refs.add(key);
    texts.add(compressed.text);
    items.push(candidate);
  }

  const regions = items.length ? { keypoints: items.map(packetItem) } : {};
  const omissions: RecallOmission[] = [...causes].map(([cause, count]) => ({ region: 'keypoints', cause, count }));
  for (const { cause } of degraded) omissions.push({ region: 'keypoints', cause: 'unknown', count: 1, reason: cause });
  const trace: RecallEmbeddingTrace = {
    status: embedding ? 'used' : degraded.length ? 'degraded' : 'skipped',
    profile,
    ...(embedding ? { model: embedding.model, dim: embedding.vector.length } : {}),
  };
  const payload = { version: RECALL_CONTRACT_VERSION, regions, degraded, omissions, embedding: trace };
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const packet: RecallPacket = { regions, degraded, omissions, receipt: { version: RECALL_CONTRACT_VERSION, digest, embedding: trace } };
  return { ...recalled, items, packet };
}

function collapseCrystals(items: readonly Entry[], omit: () => void): Entry[] {
  const absorbed = new Map<Entry, Entry[]>();
  const crystals = items.filter(item => primaryWitness(item)?.type === 'companion.mistakeCrystal');
  const retained = items.filter(item => {
    if (item.point.topic !== 'misconception' || primaryWitness(item)?.type !== 'companion.memoryAssertion') return true;
    const attempts = new Set(item.witnesses.filter(w => w.type === 'activity.workbookAttempt').map(witnessKey));
    const crystal = crystals.find(candidate => candidate.point.text.trim() === item.point.text.trim() &&
      candidate.concepts.some(id => item.concepts.includes(id)) && candidate.witnesses.some(w => attempts.has(witnessKey(w))));
    if (!crystal) return true;
    absorbed.set(crystal, [...(absorbed.get(crystal) ?? []), item]);
    omit();
    return false;
  });
  return retained.map(item => {
    const assertions = absorbed.get(item);
    if (!assertions) return item;
    const witnesses = [...item.witnesses, ...assertions.flatMap(assertion => assertion.witnesses)];
    return { ...item, witnesses: [...new Map(witnesses.map(w => [witnessKey(w), w])).values()] };
  });
}

function estimatedTokens(text: string): number {
  let tenths = 0;
  for (const char of text) tenths += char.codePointAt(0)! > 127 ? 15 : 4;
  return Math.ceil(tenths / 10);
}

function studyPoint({ point: { priority: _priority, ...point }, channels }: Entry) {
  const channel = channels[0] ?? 'R4';
  return { ...point, channelBadge: channel === 'hard' ? 'directive' as const : channel };
}

function packetItem({ point, channels, concepts, witnesses, conclusionTier, stale, expiresAt }: Entry): RecallItem {
  const tier = conclusionTier ?? point.conclusionTier;
  return {
    text: point.text, topic: point.topic, state: point.state, why: point.why, channels, concepts, witnesses,
    ...(point.factRef ? { factRef: point.factRef } : {}),
    ...(tier ? { conclusionTier: tier } : {}),
    ...(stale || point.stale ? { stale: true } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
}

export async function recall(tx: RetrievalTransaction, request: RecallRequest, ports: RecallPorts): Promise<RecallPacket> {
  return (await recallLanes(tx, request, ports)).packet;
}

export async function recallStudy(
  tx: RetrievalTransaction,
  input: {
    readonly scene: RecallScene; readonly query: string; readonly anchors: readonly string[];
    readonly recipient?: RecallRecipient; readonly maxBytes?: number; readonly tokenBudget?: number;
    readonly hard?: readonly HardEntry[]; readonly format?: RecallPorts['format'];
  },
  ports: RetrievalPorts,
) {
  const bytes = input.maxBytes ?? 3200;
  const request = parseRecallRequest({
    scene: input.scene, query: input.query, anchors: input.anchors,
    budget: { bytes, tokens: input.tokenBudget ?? bytes },
    recipient: input.recipient ?? 'workspace', profile: profileForScene(input.scene),
  });
  return recallLanes(tx, request, {
    ...ports,
    ...(input.hard ? { hard: input.hard } : {}),
    ...(input.format ? { format: input.format } : {}),
  });
}
