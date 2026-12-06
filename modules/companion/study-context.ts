import type { ReadTransaction } from '@mangekyo/kernel';
import { HARD_CHARS, HARD_LIMIT, SOFT_CHARS, SOFT_LIMIT, type KeypointCandidate, type MemoryKeypoint } from './memory-keypoints.ts';
import { cappedInt, compressKeypointText, dedupeWitnesses } from './views/recall-budget.ts';

export type GatewayWitness = {
  readonly id: string; readonly rev: number; readonly epoch: string; readonly type: string; readonly mode?: 'pinned' | 'following';
};
export type RetrievalScene = 'companion_turn' | 'classroom_prep' | 'today_plan';
export type RetrievalChannel = 'R1' | 'R2' | 'R3' | 'R4';
export type RetrievalInput = {
  readonly scene: RetrievalScene; readonly query: string; readonly anchors: readonly string[];
  readonly maxHard?: number; readonly maxSoft?: number; readonly maxBytes?: number;
};
export type RankedPoint = {
  readonly point: KeypointCandidate; readonly witnesses: readonly GatewayWitness[];
  readonly channels: readonly RetrievalChannel[]; readonly expiresAt?: string; readonly concepts?: readonly string[];
};
export type HardStudyPoint = { readonly point: KeypointCandidate; readonly witnesses: readonly GatewayWitness[]; readonly expiresAt?: string };
type StudyPoint = MemoryKeypoint & { readonly channelBadge: 'directive' | RetrievalChannel };

export async function retrieveStudyContext(
  tx: ReadTransaction,
  input: RetrievalInput,
  recall: (tx: ReadTransaction, input: RetrievalInput) => Promise<readonly RankedPoint[]>,
  held: ReadonlySet<string>,
  hardEntries?: readonly HardStudyPoint[],
) {
  const maxBytes = cappedInt(input.maxBytes, 3200);
  const limits = { hard: cappedInt(input.maxHard, HARD_LIMIT), soft: cappedInt(input.maxSoft, SOFT_LIMIT) };
  const result = await recall(tx, {
    ...input,
    query: [...input.query.trim()].slice(0, 320).join(''),
    anchors: [...new Set(input.anchors)].slice(0, 12),
  });
  const hard: StudyPoint[] = [];
  const soft: StudyPoint[] = [];
  const references: GatewayWitness[] = [];
  const conceptIds: string[] = [];
  const seen = new Set<string>();
  let expiresAt: string | undefined;
  let skipped = 0;

  const add = (entry: Omit<RankedPoint, 'channels'>, channelBadge: StudyPoint['channelBadge']) => {
    const { point: { priority: _priority, ...point }, witnesses } = entry;
    const lane = point.lane === 'hard' ? hard : soft;
    if (lane.length >= limits[point.lane] || !point.sourceRefs.length || !witnesses.length || witnesses.some(ref => held.has(ref.id)) ||
        !point.sourceRefs.every(ref => witnesses.some(w => w.id === ref.id && w.rev === ref.rev))) {
      skipped += 1;
      return;
    }
    const compressed = compressKeypointText(point.text, point.lane === 'hard' ? HARD_CHARS : SOFT_CHARS);
    const key = `${point.lane}:${compressed.text}`;
    if (!compressed.text || seen.has(key)) return;
    const candidate = { ...point, text: compressed.text, truncated: point.truncated || compressed.truncated, channelBadge };
    if (Buffer.byteLength(JSON.stringify({ keypoints: [...hard, ...soft, candidate] })) > maxBytes ||
        (point.lane === 'hard' && [...hard, candidate].reduce((sum, item) => sum + Buffer.byteLength(item.text), 0) > Math.floor(maxBytes * 0.3))) {
      skipped += 1;
      return;
    }
    seen.add(key);
    lane.push(candidate);
    references.push(...witnesses);
    conceptIds.push(...(entry.concepts ?? []));
    if (entry.expiresAt && (!expiresAt || entry.expiresAt < expiresAt)) expiresAt = entry.expiresAt;
  };

  for (const entry of [...(hardEntries ?? [])].sort((a, b) => a.point.priority - b.point.priority)) add(entry, 'directive');
  for (const entry of result) add(entry, entry.channels[0] ?? 'R4');
  const keypoints = [...hard, ...soft];
  return {
    keypoints,
    witnesses: dedupeWitnesses(references, true),
    concepts: [...new Set(conceptIds)],
    expiresAt,
    skipped,
    bytes: Buffer.byteLength(JSON.stringify({ keypoints })),
  };
}
