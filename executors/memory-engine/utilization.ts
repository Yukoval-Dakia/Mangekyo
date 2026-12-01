import type { RetrievalTransaction } from './types.ts';

type RetrievalScene = 'companion_turn' | 'classroom_prep' | 'today_plan';
type Feedback = 'used' | 'unused' | 'hold' | 'forget' | 'posttest_positive' | 'posttest_negative';
type Reference = { id: string; rev: number };

export async function recordMemoryUtilization(tx: RetrievalTransaction, scene: RetrievalScene, eventSource: string, suggestions: readonly {
  fact: Reference; feedback: Feedback;
}[]) {
  for (const { fact, feedback } of suggestions)
    await tx.query('SELECT record_retrieval_use($1,$2,$3,$4,$5,$6,$7)',
      [tx.learner, fact.id, fact.rev, eventSource, scene, feedback, eventSource]);
}

type Keypoint = { factRef?: Reference; sourceRefs?: Reference[] };
type Packet = { bundle: unknown };
export async function recordTeachingMemoryUse(tx: RetrievalTransaction, scene: RetrievalScene, turn: string, packet: Packet,
  result: Record<string, unknown>) {
  if (result.carePause) return;
  const used = new Set((Array.isArray(result.reads) ? result.reads : []).map((item: { id?: string }) => item.id));
  const bundle = packet.bundle as { data: { keypoints?: readonly { keypoints?: readonly Keypoint[] }[] } };
  const points = bundle.data.keypoints?.flatMap(group => group.keypoints ?? []) ?? [];
  const unique = new Map<string, { fact: Reference; feedback: Feedback }>();
  for (const point of points) {
    const fact = point.factRef;
    if (!fact) continue;
    const explicit = used.has(fact.id) || point.sourceRefs?.some(ref => used.has(ref.id));
    unique.set(fact.id, { fact, feedback: explicit ? 'used' : 'unused' });
  }
  await recordMemoryUtilization(tx, scene, turn, [...unique.values()]);
}
