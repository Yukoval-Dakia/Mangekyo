import { describe, expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { stableId } from '../../core/identity.ts';
import {
  computeOutcomeDuplicateCounts, evaluateOpportunitySamples, evaluateReconciliationInvariants,
  parseBlindReviewFailure, type CompletionCredential, type DelayedIndependentSample,
} from '../offering-reconciliation.ts';

const fid = (k: string) => factId(stableId('m520-u', k));

describe('MAN-520 reconciliation unit invariants (C1 blind review & C5 duplicate credits)', () => {
  it('computes real duplicate counts and flips allZero when duplicate outcomes or credits exist', () => {
    const s1: DelayedIndependentSample = {
      submissionId: fid('s1'), rev: 1, lane: 'natural_residue',
      occurredAt: '2026-12-10T00:00:00.000Z', score: 1, priorOrBaseline: 0.4, delta: 0.6,
    };
    const c1: CompletionCredential = {
      id: fid('s1'), rev: 1, kind: 'workbook_attempt', occurredAt: s1.occurredAt, independence: 'independent',
    };
    const clean = computeOutcomeDuplicateCounts(
      [{ completionCredentials: [c1], delayedIndependent: { comparableSamples: [s1] } }], [s1],
    );
    expect(clean).toEqual({ duplicateOutcomeCount: 0, duplicateLearningOutcomeCredits: 0 });
    expect(evaluateReconciliationInvariants({
      unauthorizedPresentations: 0, repushedAfterRejection: 0, focusHijacks: 0,
      crossDeviceDuplicateActiveExposures: 0, ...clean,
    }).allZero).toBe(true);

    const dup = computeOutcomeDuplicateCounts([
      { completionCredentials: [c1], delayedIndependent: { comparableSamples: [s1] } },
      { completionCredentials: [c1], delayedIndependent: { comparableSamples: [s1] } },
    ], [s1, s1]);
    expect(dup.duplicateOutcomeCount).toBeGreaterThan(0);
    expect(dup.duplicateLearningOutcomeCredits).toBeGreaterThan(0);
    const inv = evaluateReconciliationInvariants({
      unauthorizedPresentations: 0, repushedAfterRejection: 0, focusHijacks: 0,
      crossDeviceDuplicateActiveExposures: 0, ...dup,
    });
    expect(inv.duplicateLearningOutcomeCredits).toBeGreaterThan(0);
    expect(inv.allZero).toBe(false);
    expect(evaluateOpportunitySamples([], new Set()).status).toBe('unknown');
  });

  it('parses only nested non-pass blind-review verdicts inside lookback with runId dedup keys', () => {
    const now = Date.parse('2026-12-20T00:00:00.000Z');
    const fromMs = now - 30 * 86_400_000;
    const mk = (result: unknown, input: unknown = {}) =>
      parseBlindReviewFailure({ stepKey: 'faculty-blind-review-v1:k1', input, result }, fromMs, now);
    expect(mk({ __endpointEffect: 'v1', value: { output: { verdict: 'pass' }, ranAtMs: now - 1000 } }))
      .toBeUndefined();
    expect(mk({ __endpointEffect: 'v1', value: { output: { verdict: 'rework' }, ranAtMs: fromMs - 1 } }))
      .toBeUndefined();
    expect(mk({ __endpointEffect: 'v1', failed: { status: 502 } })).toBeUndefined();
    const fail = mk(
      { __endpointEffect: 'v1', value: { output: { verdict: 'rework' }, ranAtMs: now - 5000, runId: 'run-1' } },
      { runId: 'run-1' },
    );
    expect(fail).toMatchObject({ at: now - 5000, verdict: 'rework' });
    expect(fail?.dedupKeys).toContain(stableId('faculty-child-quality', 'run-1'));
  });
});
