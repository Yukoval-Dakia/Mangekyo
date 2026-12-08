import { recordRetrievalUseInDb } from '@mangekyo/kernel';
import { asReadTx, type RetrievalTransaction } from './types.ts';

type RetrievalScene = 'companion_turn' | 'classroom_prep' | 'today_plan';
type Feedback = 'used' | 'unused' | 'hold' | 'forget' | 'posttest_positive' | 'posttest_negative';
type Reference = { id: string; rev: number };

export async function recordMemoryUtilization(
  tx: RetrievalTransaction,
  scene: RetrievalScene,
  eventSource: string,
  suggestions: readonly { fact: Reference; feedback: Feedback }[],
) {
  await recordRetrievalUseInDb(
    asReadTx(tx),
    suggestions.map(({ fact, feedback }) => ({ factId: fact.id, rev: fact.rev, eventSource, scene, feedback })),
  );
}

type Keypoint = { factRef?: Reference; sourceRefs?: Reference[]; text?: string };
type Packet = { bundle: unknown };
/** Lightweight mention signal: the reply names the concept or marked term a keypoint carried, even without a read tool. */
export function mentionsKeypoint(message: string, text: string | undefined) {
  if (!text) return false;
  const quoted = text.match(/「([^」]{2,40})」/u)?.[1];
  const terms = quoted ? [quoted] : [...text.replace(/^(相关知识点|常见错因（\d+次）|这次提交判出了失分题，可安排针对性检查)/u, '')
    .matchAll(/[\u3400-\u9fff]{2,}|[A-Za-z][A-Za-z'-]{2,}/gu)].map(match => match[0]).filter(term => !['这次', '可以', '可安排', '针对性检查'].includes(term));
  return terms.some(term => message.includes(term));
}
export async function recordTeachingMemoryUse(tx: RetrievalTransaction, scene: RetrievalScene, turn: string, packet: Packet,
  result: Record<string, unknown>) {
  if (result.carePause) return;
  const used = new Set((Array.isArray(result.reads) ? result.reads : []).map((item: { id?: string }) => item.id));
  const message = typeof result.message === 'string' ? result.message : '';
  const bundle = packet.bundle as { data: { keypoints?: readonly { keypoints?: readonly Keypoint[] }[] } };
  const points = bundle.data.keypoints?.flatMap(group => group.keypoints ?? []) ?? [];
  const unique = new Map<string, { fact: Reference; feedback: Feedback }>();
  for (const point of points) {
    const fact = point.factRef;
    if (!fact) continue;
    const explicit = used.has(fact.id) || point.sourceRefs?.some(ref => used.has(ref.id));
    const mentioned = message.length > 0 && (mentionsKeypoint(message, point.text) || point.sourceRefs?.some(ref => message.includes(`[[${ref.id}]]`)));
    unique.set(fact.id, { fact, feedback: explicit || mentioned ? 'used' : 'unused' });
  }
  await recordMemoryUtilization(tx, scene, turn, [...unique.values()]);
}
