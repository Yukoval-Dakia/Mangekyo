import { describe, expect, it } from 'vitest';
import {
  buildMicroDrillStudyRecord, countStabilizedMicrocardsByDrip, evaluateMicroDrillSubmission, listMicroDrillCatalog,
  MicroDrillInputError, parseMicroDrillStudyRecord, summarizeMicroDrillProgress,
} from './micro-drill-host.ts';
import { evaluatePredictAndVerifyContract } from './predict-and-verify-contract.ts';

describe('Micro-drill host catalog & server-side zero-spoiler evaluation', () => {
  it('omits answer keys from catalog and evaluates all 6 drill kinds deterministically', () => {
    const catalog = listMicroDrillCatalog(), serialized = JSON.stringify(catalog);
    for (const secret of ['internalKey', 'internalMapping', 'expectedFrames', 'expectedOrder', 'expectedAngleDeg', 'expectedValue']) {
      expect(serialized).not.toContain(secret);
    }
    for (const group of [catalog.firstStep, catalog.partialRelay, catalog.dualSource, catalog.predictVerify, catalog.blindDiff]) {
      expect(group.length).toBeGreaterThanOrEqual(2);
    }
    expect(catalog.sensoryAnchor.map(s => s.task.kind)).toEqual(['precipitate_timeline', 'reagent_protocol', 'vector_dial_2d']);

    const cases = [
      [{ kind: 'first_step', taskId: 'drill-a2-domain', payload: { selectedStepId: 's1', highlightedConditionIds: ['c1'] } }, { verdict: 'correct' }],
      [{ kind: 'first_step', taskId: 'drill-a2-incline-friction', payload: { selectedStepId: 'a2', highlightedConditionIds: [] } }, { verdict: 'incorrect', diagnosedStage: 'reading' }],
      [{ kind: 'partial_relay', taskId: 'drill-a3-charge', payload: { selectedOptionId: 'ok' } }, { verdict: 'correct', nextAction: 'fade_scaffold_reverify' }],
      [{ kind: 'dual_source', taskId: 'drill-a5-archive-conflict', payload: { selectedAnchorAId: 'ha1', selectedAnchorBId: 'hb1', selectedRelation: 'contradicts' } }, { verdict: 'correct', diagnosis: 'verified_corroboration' }],
      [{ kind: 'predict_verify', taskId: 'drill-a6-shortcircuit', payload: { phase: 'initial_locked_commit', lockedPredictionId: 'p-skip', observedOutputs: { 'chk-count': '0', 'chk-bool': 'false' } } }, { verdict: 'correct', writesObserved: true }],
      [{ kind: 'blind_diff', taskId: 'drill-a8-log-ineq', payload: { selectedDivergenceLine: 2, chosenValidSlot: 'B' } }, { duelId: 'drill-a8-log-ineq' }],
    ] as const;
    for (const [sub, expected] of cases) expect(evaluateMicroDrillSubmission(sub as never, () => null)).toMatchObject(expected);
    expect(evaluateMicroDrillSubmission(
      { kind: 'sensory_anchor', taskId: 'drill-a7-normal-force', payload: { mode: 'formal', submission: { kind: 'vector_dial_2d', angleDeg: 120 } } },
      (spec, sub, mode) => ({ kind: spec.kind, mode, sub }),
    )).toMatchObject({ kind: 'vector_dial_2d', mode: 'formal' });
    expect(() => evaluateMicroDrillSubmission({ kind: 'first_step', taskId: 'missing', payload: { selectedStepId: 's1' } }, () => null)).toThrowError(MicroDrillInputError);
  });

  it('distinguishes missing outputs from empty expectedValue and keeps exploration upstreamFailed unknown', () => {
    const emptySpec = { taskId: 'pv-empty', targetConceptId: 'c1', kliTarget: 'open_construction' as const, prompt: '空输出检查', expectedPredictionId: 'p1', checks: [{ checkId: 'chk-e', label: '空串', expectedValue: '' }], explanation: '需显式提供输出。' };
    expect(evaluatePredictAndVerifyContract(emptySpec, { phase: 'initial_locked_commit', lockedPredictionId: 'p1', observedOutputs: {} })).toMatchObject({ verdict: 'incorrect', allChecksPassed: false });
    expect(evaluatePredictAndVerifyContract(emptySpec, { phase: 'post_reveal_exploration', lockedPredictionId: 'p1', observedOutputs: { 'chk-e': '' }, upstreamFailed: true })).toMatchObject({ verdict: 'unknown', helpExposure: true, writesObserved: false });
  });

  it('persists only formal micro-drill submissions, skips explore/draft probes, and summarizes today progress', () => {
    expect(buildMicroDrillStudyRecord({ kind: 'sensory_anchor', taskId: 'drill-a7-feoh2', payload: { mode: 'explore', submission: {} } }, { mode: 'explore', matched: true }, '2026-11-29')).toBeNull();
    expect(buildMicroDrillStudyRecord({ kind: 'predict_verify', taskId: 'drill-a6-clamp', payload: { phase: 'post_reveal_exploration' } }, { verdict: 'correct', writesObserved: false }, '2026-11-29')).toBeNull();

    const parsed = [
      buildMicroDrillStudyRecord({ kind: 'first_step', taskId: 'drill-a2-domain', payload: { selectedStepId: 's1' } }, { verdict: 'correct', diagnosedStage: null }, '2026-11-29')!,
      buildMicroDrillStudyRecord({ kind: 'first_step', taskId: 'drill-a2-incline-friction', payload: { selectedStepId: 'a2' } }, { verdict: 'incorrect', diagnosedStage: 'reading' }, '2026-11-29')!,
      buildMicroDrillStudyRecord({ kind: 'partial_relay', taskId: 'drill-a3-charge', payload: { selectedOptionId: 'ok' } }, { verdict: 'correct' }, '2026-11-28')!,
    ].map(item => parseMicroDrillStudyRecord(item.text)!);
    expect(summarizeMicroDrillProgress(parsed, '2026-11-29')).toEqual({
      day: '2026-11-29', completedTaskIds: ['drill-a2-domain', 'drill-a2-incline-friction'], completedCount: 2, totalTaskCount: 13, passedTaskIds: ['drill-a2-domain'], recentFaultStages: ['reading'],
    });

    const personalSrc = [{ attemptId: 'att1', questionId: 'q1', prompt: '求 y = ln(x-1) 定义域', conceptId: 'kc-dom', conceptTitle: '对数定义域', errorStage: 'reading' as const }];
    const dynCat = listMicroDrillCatalog(personalSrc);
    expect(dynCat.firstStep[0]).toMatchObject({ taskId: 'personal:a2:att1:q1', origin: 'personal_mistake', sourceConceptTitle: '对数定义域' });
    expect(JSON.stringify(dynCat)).not.toContain('failureStage');
    expect(evaluateMicroDrillSubmission({ kind: 'first_step', taskId: 'personal:a2:att1:q1', payload: { selectedStepId: 'p-valid' } }, () => null, personalSrc)).toMatchObject({ verdict: 'correct' });
    const dripSub = { kind: 'fault_microcard' as const, taskId: 'drip:att1:kc-dom', payload: { conceptId: 'kc-dom', selfCheck: 'recalled' } };
    const dripEval = evaluateMicroDrillSubmission(dripSub, () => null);
    expect(dripEval).toMatchObject({ verdict: 'correct', stabilized: true, autoWritesMastery: false });
    const parsedDrip = parseMicroDrillStudyRecord(buildMicroDrillStudyRecord(dripSub, dripEval, '2026-11-29', '2026-11-29T08:00:00.000Z')!.text)!;
    const stabilized = countStabilizedMicrocardsByDrip([parsedDrip]);
    expect([stabilized.get('drip:att1:kc-dom'), stabilized.get('drip:att2:kc-dom')]).toEqual([1, undefined]);
    expect(countStabilizedMicrocardsByDrip([{ ...parsedDrip, outcome: 'unknown', recordedAt: '2026-11-29T09:00:00.000Z' }, parsedDrip]).get('drip:att1:kc-dom')).toBeUndefined();
  });
});
