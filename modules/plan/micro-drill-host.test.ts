import { describe, expect, it } from 'vitest';
import { evaluateMicroDrillSubmission, listMicroDrillCatalog, MicroDrillInputError } from './micro-drill-host.ts';
import { evaluatePredictAndVerifyContract } from './predict-and-verify-contract.ts';

describe('Micro-drill host catalog & server-side zero-spoiler evaluation', () => {
  it('omits answer keys from catalog and evaluates all 6 drill kinds deterministically', () => {
    const catalog = listMicroDrillCatalog();
    const serialized = JSON.stringify(catalog);
    expect(serialized).not.toContain('internalKey');
    expect(serialized).not.toContain('internalMapping');
    expect(serialized).not.toContain('expectedFrames');
    expect(serialized).not.toContain('expectedValue');

    expect(evaluateMicroDrillSubmission(
      { kind: 'first_step', taskId: 'drill-a2-domain', payload: { selectedStepId: 's1', highlightedConditionIds: ['c1'] } },
      () => null,
    )).toMatchObject({ verdict: 'correct' });
    expect(evaluateMicroDrillSubmission(
      { kind: 'partial_relay', taskId: 'drill-a3-charge', payload: { selectedOptionId: 'ok' } },
      () => null,
    )).toMatchObject({ verdict: 'correct', nextAction: 'fade_scaffold_reverify' });
    expect(evaluateMicroDrillSubmission(
      { kind: 'dual_source', taskId: 'drill-a5-temp-scope', payload: { selectedAnchorAId: 'a1', selectedAnchorBId: 'b1', selectedRelation: 'scope_mismatch' } },
      () => null,
    )).toMatchObject({ verdict: 'correct', diagnosis: 'verified_corroboration' });
    expect(evaluateMicroDrillSubmission(
      { kind: 'predict_verify', taskId: 'drill-a6-clamp', payload: { phase: 'initial_locked_commit', lockedPredictionId: 'p-zero', observedOutputs: { 'chk-zero': '0', 'chk-neg': '0' } } },
      () => null,
    )).toMatchObject({ verdict: 'correct', writesObserved: true });
    expect(() => evaluateMicroDrillSubmission({ kind: 'first_step', taskId: 'missing', payload: { selectedStepId: 's1' } }, () => null))
      .toThrowError(MicroDrillInputError);
  });

  it('distinguishes missing outputs from empty expectedValue and keeps exploration upstreamFailed unknown', () => {
    const emptySpec = {
      taskId: 'pv-empty', targetConceptId: 'c1', kliTarget: 'open_construction' as const,
      prompt: '空输出检查', expectedPredictionId: 'p1',
      checks: [{ checkId: 'chk-e', label: '空串', expectedValue: '' }], explanation: '需显式提供输出。',
    };
    expect(evaluatePredictAndVerifyContract(emptySpec, {
      phase: 'initial_locked_commit', lockedPredictionId: 'p1', observedOutputs: {},
    })).toMatchObject({ verdict: 'incorrect', allChecksPassed: false });
    expect(evaluatePredictAndVerifyContract(emptySpec, {
      phase: 'post_reveal_exploration', lockedPredictionId: 'p1', observedOutputs: { 'chk-e': '' }, upstreamFailed: true,
    })).toMatchObject({ verdict: 'unknown', helpExposure: true, writesObserved: false });
  });
});
