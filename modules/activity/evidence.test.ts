import { factId, stableId, type Revision } from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import { classifyEvidenceNovelty } from './views/evidence.ts';

it('distinguishes repeated questions, new concept combinations and transfers in chronological order', () => {
  const observations = [
    ['a', 'q1', ['x']], ['a', 'q2', ['x']], ['a', 'q3', ['x', 'y']], ['a', 'q4', ['y', 'x']],
    ['b', 'q1', ['x']], ['a', 'q5', ['x']], ['b', 'q6', ['x']], ['b', '', ['x']], ['c', '', ['z']],
  ] as const;
  const input = observations.map(([paperId, sourceQuestionId, concepts], index) => ({
    submission: { id: factId(stableId('submission', paperId)), rev: 1 as Revision }, paperId, itemId: String(index), concepts,
    ...(sourceQuestionId ? { sourceQuestionId } : {}), occurredAt: new Date(index * 1000).toISOString(),
    helpLevel: 'independent' as const, result: 'correct' as const,
  }));
  const result = classifyEvidenceNovelty(input.reverse());
  expect(result.map(item => item.novelty)).toEqual([
    'isomorphic', 'isomorphic', 'transfer', 'isomorphic', 'same', 'transfer', 'transfer', 'isomorphic', 'same',
  ]);
});
