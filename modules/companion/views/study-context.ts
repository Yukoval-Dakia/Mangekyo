import type { ContextWitness, ReadTransaction } from '@mangekyo/kernel';
import { HARD_CHARS, MAX_POINT_REFS, SOFT_CHARS, type KeypointCandidate } from './memory-keypoints.ts';
import { compressKeypointText, dedupeWitnesses } from './recall-budget.ts';

export type GatewayWitness = ContextWitness;
export type RetrievalScene = 'companion_turn' | 'classroom_prep' | 'today_plan';
export type RetrievalInput = {
  readonly scene: RetrievalScene; readonly query: string; readonly anchors: readonly string[];
  readonly maxBytes?: number;
  readonly hard?: readonly HardStudyPoint[]; readonly format?: typeof formatPoint;
};
export type RankedPoint = HardStudyPoint & { readonly channels: readonly ('hard' | 'R1' | 'R2' | 'R3' | 'R4')[]; readonly concepts?: readonly string[] };
export type HardStudyPoint = { readonly point: KeypointCandidate; readonly witnesses: readonly GatewayWitness[]; readonly expiresAt?: string };

function formatPoint(point: KeypointCandidate) {
  return compressKeypointText(point.text, point.lane === 'hard' ? HARD_CHARS : SOFT_CHARS);
}

export async function retrieveStudyContext(
  tx: ReadTransaction,
  input: RetrievalInput,
  recall: (tx: ReadTransaction, input: RetrievalInput) => Promise<readonly RankedPoint[]>,
  _held: ReadonlySet<string>,
  hardEntries?: readonly HardStudyPoint[],
) {
  const result = await recall(tx, {
    ...input,
    query: [...input.query.trim()].slice(0, 320).join(''),
    anchors: [...new Set(input.anchors.filter(Boolean))].slice(0, 12),
    ...(hardEntries ? { hard: hardEntries } : {}),
    format: formatPoint,
  });
  const keypoints = result.map(({ point: { priority: _priority, ...point }, channels }) => ({
    ...point, sourceRefs: point.sourceRefs.slice(0, MAX_POINT_REFS),
    channelBadge: channels[0] === 'hard' ? 'directive' as const : channels[0] ?? 'R4',
  }));
  return {
    keypoints,
    witnesses: dedupeWitnesses(result.flatMap(item => item.witnesses), true),
    concepts: [...new Set(result.flatMap(entry => entry.concepts ?? []))],
    expiresAt: result.flatMap(item => item.expiresAt ? [item.expiresAt] : []).sort()[0],
    bytes: Buffer.byteLength(JSON.stringify({ keypoints })),
  };
}
