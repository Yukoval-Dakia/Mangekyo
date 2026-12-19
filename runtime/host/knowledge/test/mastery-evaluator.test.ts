import { expect, it } from 'vitest';
import type { BusWitness, CanonicalEvidenceSliceV2 } from '@mangekyo/kernel';
import { masteryEvaluator } from '../mastery-evaluator.ts';

const witness = { mode: 'following' } as BusWitness;
const slice = {} as CanonicalEvidenceSliceV2;

it('masteryEvaluator rechecks allCurrent after deriver failure and reports revocation', async () => {
  let reopens = 0;
  const evaluator = masteryEvaluator('textbook', {
    derive: async () => ({ kind: 'failed', reason: 'deriver input exceeds the protocol limit' }),
  }, async refs => {
    reopens++;
    return reopens === 1 ? refs : [];
  });
  expect(await evaluator.evaluate(slice, [witness])).toEqual({ kind: 'revoked' });
  expect(reopens).toBe(2);
});

it('masteryEvaluator keeps the sanitized failure reason when witnesses remain current', async () => {
  const evaluator = masteryEvaluator('textbook', {
    derive: async () => ({ kind: 'failed', reason: 'python deriver error: ValueError' }),
  }, async refs => refs);
  expect(await evaluator.evaluate(slice, [witness]))
    .toEqual({ kind: 'failed', reason: 'python deriver error: ValueError' });
});
