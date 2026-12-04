import type { ReadTransaction } from '@mangekyo/kernel';
import { compressKeypointText, HARD_CHARS, HARD_LIMIT, SOFT_CHARS, SOFT_LIMIT, type KeypointCandidate, type MemoryKeypoint } from './memory-keypoints.ts';

export type GatewayWitness = {
  readonly id: string;
  readonly rev: number;
  readonly epoch: string;
  readonly type: string;
  readonly mode?: 'pinned' | 'following';
};

export type RetrievalScene = 'companion_turn' | 'classroom_prep' | 'today_plan';
export type RetrievalChannel = 'R1' | 'R2' | 'R3' | 'R4';
export type RetrievalInput = {
  readonly scene: RetrievalScene;
  readonly query: string;
  readonly anchors: readonly string[];
  readonly maxHard?: number;
  readonly maxSoft?: number;
  readonly maxBytes?: number;
};

export type RankedPoint = {
  readonly point: KeypointCandidate;
  readonly witnesses: readonly GatewayWitness[];
  readonly channels: readonly RetrievalChannel[];
  readonly expiresAt?: string;
  readonly concepts?: readonly string[];
};
type StudyPoint = MemoryKeypoint & { readonly channelBadge: 'directive' | RetrievalChannel };

export type RetrieveStudyContextPorts = {
  readonly recall: (tx: ReadTransaction, input: RetrievalInput) => Promise<readonly RankedPoint[]>;
  readonly hard?: readonly { point: KeypointCandidate; witnesses: readonly GatewayWitness[]; expiresAt?: string }[];
  readonly held: ReadonlySet<string>;
};

export async function retrieveStudyContext(tx: ReadTransaction, input: RetrievalInput, ports: RetrieveStudyContextPorts) {
  const cap = (value: number | undefined, max: number) => Number.isSafeInteger(value) ? Math.min(Math.max(0, value!), max) : max;
  const maxBytes = cap(input.maxBytes, 3200);
  const limits = { hard: cap(input.maxHard, HARD_LIMIT), soft: cap(input.maxSoft, SOFT_LIMIT) };
  const result = await ports.recall(tx, { ...input, query: [...input.query.trim()].slice(0, 320).join(''), anchors: [...new Set(input.anchors)].slice(0, 12) });
  const hard: StudyPoint[] = [], soft: StudyPoint[] = [], references: GatewayWitness[] = [];
  const conceptIds: string[] = [], seen = new Set<string>();
  let expiresAt: string | undefined;
  let skipped = 0;
  const add = (entry: Omit<RankedPoint, 'channels'>, channelBadge: StudyPoint['channelBadge']) => {
    const { point: { priority: _priority, ...point }, witnesses } = entry;
    const lane = point.lane === 'hard' ? hard : soft;
    if (lane.length >= limits[point.lane] || !point.sourceRefs.length || !witnesses.length || witnesses.some(ref => ports.held.has(ref.id)) ||
        !point.sourceRefs.every(ref => witnesses.some(w => w.id === ref.id && w.rev === ref.rev))) {
      skipped++;
      return;
    }
    const compressed = compressKeypointText(point.text, point.lane === 'hard' ? HARD_CHARS : SOFT_CHARS);
    const key = `${point.lane}:${compressed.text}`;
    if (!compressed.text || seen.has(key)) return;
    const candidate = { ...point, text: compressed.text, truncated: point.truncated || compressed.truncated, channelBadge };
    if (Buffer.byteLength(JSON.stringify({ keypoints: [...hard, ...soft, candidate] })) > maxBytes ||
        (point.lane === 'hard' && [...hard, candidate].reduce((sum, item) => sum + Buffer.byteLength(item.text), 0) > Math.floor(maxBytes * 0.3))) {
      skipped++;
      return;
    }
    seen.add(key);
    lane.push(candidate);
    references.push(...witnesses);
    conceptIds.push(...(entry.concepts ?? []));
    if (entry.expiresAt && (!expiresAt || entry.expiresAt < expiresAt)) expiresAt = entry.expiresAt;
  };
  for (const entry of [...(ports.hard ?? [])].sort((left, right) => left.point.priority - right.point.priority)) add(entry, 'directive');
  for (const entry of result) add(entry, entry.channels[0] ?? 'R4');
  const keypoints = [...hard, ...soft];
  return {
    keypoints,
    witnesses: [...new Map(references.map(ref => [`${ref.id}:${ref.rev}:${ref.epoch}`, ref])).values()],
    concepts: [...new Set(conceptIds)],
    expiresAt,
    skipped,
    bytes: Buffer.byteLength(JSON.stringify({ keypoints })),
  };
}
