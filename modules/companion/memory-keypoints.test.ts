import { expect, it } from 'vitest';
import { assembleKeypointBrief, compressKeypointText, walkMemoryGraph, type KeypointCandidate } from './views/memory-keypoints.ts';
import { recallPacket, recallRegions } from './views/recall-packet.ts';

it('keeps whole phrases and enforces independent lane budgets', () => {
  expect(compressKeypointText('先画图。' + '无标点'.repeat(50), 60).text).toBe('先画图。');
  expect(compressKeypointText('无标点'.repeat(50), 60).text).toBe('');
  const candidates = (['hard', 'soft'] as const).flatMap(lane => Array.from({ length: 12 }, (_, priority): KeypointCandidate => ({
    lane, priority, topic: 'context', text: `${priority}先画图。` + '不注入'.repeat(100), state: 'observed', why: '回看记录',
    sourceRefs: [{ id: String(priority), rev: 2 }], truncated: false,
  })));
  const brief = assembleKeypointBrief({ candidates, held: new Set(['0']), byteBudget: 3200 });
  expect(brief.stats).toMatchObject({ hardCount: 4, softCount: 6 });
  expect(brief.omissions).toContainEqual({ cause: 'held', count: 2 });
  expect(brief.keypoints.every(point => point.text.endsWith('。') && [...point.text].length <= (point.lane === 'hard' ? 80 : 60))).toBe(true);
});

it('walks two witnessed hops and drops a denied edge and a cycle', () => {
  const links: Record<string, string[]> = { question: ['concept', 'denied'], concept: ['question', 'prerequisite'], prerequisite: ['third'] };
  const ids = ['question', 'concept', 'denied', 'prerequisite', 'third'];
  const graph = walkMemoryGraph(['question'], {
    nodes: new Map(ids.map(id => [id, { ref: { id, rev: 2 }, label: id }])),
    edges: new Map(Object.entries(links).map(([from, targets]) => [
      from,
      targets.map(targetId => ({
        targetId, sourceId: targetId, relation: 'prereq_of', direction: 'in' as const,
        ...(targetId === 'denied' ? {} : { basis: [{ id: targetId, rev: 2 }] }),
      })),
    ])),
  });
  expect([...graph.nodes.keys()]).toEqual(['question', 'concept', 'prerequisite']);
  expect(graph.graph).toEqual({ nodeCount: 3, edgeCount: 2, capped: false });
  expect(graph.omitted).toBe(1);
  expect(graph.candidates.at(-1)?.path).toEqual(['question', 'concept', 'prerequisite']);
});

it('keeps a revalidatable expansion pointer and persists only automatic receipt metadata', () => {
  const raw = '作答原文'.repeat(150);
  const packet = recallPacket('tutoring', recallRegions('tutoring', 8192), new Map([
    ['current_answer', [{ value: { content: raw }, sent: [{ id: 'attempt', rev: 2 }] }]],
  ]), 8192, () => 'a'.repeat(64), undefined, [], true);
  expect(packet.context).not.toContain(raw);
  expect(packet.bundle.omitted).toContainEqual({ region: 'current_answer', reason: 'budget', expand: { region: 'current_answer', start: 0, basisDigest: 'a'.repeat(64) } });
  expect(Object.keys(packet.audit)).toEqual(['digest', 'refs', 'omitted', 'bytes', 'bulletCount']);
});
