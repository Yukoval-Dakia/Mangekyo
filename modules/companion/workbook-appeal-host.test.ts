import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import { resolveAppealEvaluation } from '../../runtime/host/classroom-workbook/workbook-appeal.ts';

it.each([
  ['incorrect', 0, 'upheld'],
  ['partial', 2, 'partially_upheld'],
  ['correct', 4, 'overturned'],
] as const)('compares an independent %s grade with the frozen original', (verdict, earned, outcome) => {
  const prior = { source: 'rubric' as const, verdict: 'incorrect' as const, feedback: '原判',
    attemptRef: { id: factId('01ARZ3NDEKTSV4RRFFQ69G5F20'), rev: 1 as Revision }, score: { earned: 0, maximum: 4 } };
  const score = { earned, maximum: 4 };
  expect(resolveAppealEvaluation(prior, { verdict, score, feedback: '复核证据', model: 'fixture' }, new Date().toISOString()))
    .toMatchObject({ verdict, score, outcome, rationale: expect.stringContaining('复核证据') });
  expect(prior).toMatchObject({ verdict: 'incorrect', feedback: '原判', score: { earned: 0 } });
});
