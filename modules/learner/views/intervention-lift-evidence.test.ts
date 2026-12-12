import { expect, it } from 'vitest';
import { derivationId, type GatherContext, type Tick } from '@mangekyo/kernel';
import { ref, snapshot, use } from '../test/facts.ts';
import { reconciledLiftAssessment } from './intervention-lift-evidence.ts';
import { measureInterventionLift } from './intervention-lift.ts';

const asOf = '2026-01-16T00:00:00.000Z';
const submission = use(3, 'activity.retentionPosttestSubmission');
const target = { key: 'r', item: 'a', comparisonKey: 'k', asOf, forecastId: derivationId(ref(1).id) };

it('retains the historical unknown novelty, reconciled outcomes and authorization checks', async () => {
  const read = (status: string, novelty?: string, purpose = 'background-research') => {
    const observation = {
      submission, submittedAt: asOf, admittedAt: '2' as Tick, result: 'correct', exposure: { kind: 'independent' }, novelty,
    };
    const value = { status, forecastId: target.forecastId, observation };
    const ctx = { learner: submission.learner, snapshotTick: '2', read: {
      fact: async () => snapshot(submission, {}, [purpose]),
      slot: async () => ({ outcome: { kind: 'value', value } }),
    } } as unknown as GatherContext;
    return reconciledLiftAssessment(ctx, submission, target);
  };
  await expect(read('observed')).resolves.toMatchObject({ novelty: 'unknown', score: 1 });
  await expect(read('matched', 'variant')).resolves.toMatchObject({ novelty: 'isomorphic' });
  await expect(read('missed', 'fresh-context')).resolves.toMatchObject({ novelty: 'transfer' });
  await expect(read('contaminated')).resolves.toBeNull();
  await expect(read('awaiting-independent')).resolves.toBeNull();
  await expect(read('observed', 'same-item', 'storage')).rejects.toThrow('来源修订或用途已变化。');
});

it('requires the full fourteen-day window in historical lift, including its exact endpoints', () => {
  const identity = { playbookId: ref(1).id, version: 1, strategyId: 's' };
  const common = { comparisonKey: 'k', independence: 'independent', novelty: 'transfer' } as const;
  const interventions = Array.from({ length: 8 }, (_, i) => ({
    ...identity, intervention: ref(3 * i + 2), deliveredAt: '2026-01-02T00:00:00Z',
    plannedBaselineItem: 'b', plannedPosttestItem: 'a', comparisonKey: 'k',
    baseline: { ...common, item: 'b', submission: ref(3 * i + 3), occurredAt: '2026-01-01T00:00:00Z', score: 0 },
    posttest: { ...common, item: 'a', submission: ref(3 * i + 4), occurredAt: i ? asOf : '2026-01-05T00:00:00Z', score: 1 },
  }));
  const run = (time: string) => measureInterventionLift({ ...identity, asOf: time, interventions });
  expect(run(asOf)).toMatchObject({ kind: 'value', value: { eligible: 8, unresolved: 0, pairedMean: 1 } });
  expect(run('2026-01-15T23:59:59.999Z').kind).toBe('unknown');
});
