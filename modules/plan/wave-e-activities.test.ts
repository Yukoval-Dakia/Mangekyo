import { describe, expect, it } from 'vitest';
import { buildDualSourceCorroboration, evaluateDualSourceCorroboration } from './dual-source-corroboration.ts';
import { evaluatePredictAndVerifyContract, type PredictAndVerifySpec } from './predict-and-verify-contract.ts';

describe('Wave E A5 dual-source corroboration & A6 predict-and-verify contract', () => {
  it('enforces dual-source authorization, separates not_read vs over_inferred, and keeps open claims unknown', () => {
    const srcA = {
      sourceId: 'sA', title: '实验记录 A', rev: 1, accessEpoch: '10', purpose: ['storage'],
      spans: [{ spanId: 'a1', label: '温度条件', quote: '25℃ 恒温水浴' }, { spanId: 'a2', label: '现象', quote: '无明显沉淀' }],
    };
    const srcB = {
      sourceId: 'sB', title: '结论摘要 B', rev: 2, accessEpoch: '12', purpose: ['storage'],
      spans: [{ spanId: 'b1', label: '推论', quote: '任意温度均不生成沉淀' }, { spanId: 'b2', label: '备注', quote: '未测高温' }],
    };

    expect(buildDualSourceCorroboration({
      taskId: 'c-rev', claim: '核对边界', sourceA: { ...srcA, revoked: true }, sourceB: srcB,
      expectedAnchorAId: 'a1', expectedAnchorBId: 'b1', expectedRelation: 'scope_mismatch', explanation: '撤权拒读',
    })).toBeNull();
    expect(buildDualSourceCorroboration({
      taskId: 'c-epoch', claim: '核对边界', sourceA: { ...srcA, accessEpoch: '9' }, sourceB: srcB,
      expectedAnchorAId: 'a1', expectedAnchorBId: 'b1', expectedRelation: 'scope_mismatch', minAccessEpoch: '10', explanation: '过期代次拒读',
    })).toBeNull();

    const task = buildDualSourceCorroboration({
      taskId: 'c-ok', claim: '核对温度适用边界', sourceA: srcA, sourceB: srcB,
      expectedAnchorAId: 'a1', expectedAnchorBId: 'b1', expectedRelation: 'scope_mismatch',
      requiredPurpose: 'storage', minAccessEpoch: '10', explanation: 'A 限定 25℃，B 扩大为任意温度。',
    })!;
    expect(evaluateDualSourceCorroboration(task, { selectedAnchorAId: 'a1', selectedAnchorBId: 'b1', selectedRelation: 'scope_mismatch' }))
      .toMatchObject({ verdict: 'correct', diagnosis: 'verified_corroboration', writesObserved: true });
    expect(evaluateDualSourceCorroboration(task, { selectedAnchorAId: 'a2', selectedAnchorBId: 'b1', selectedRelation: 'scope_mismatch' }))
      .toMatchObject({ verdict: 'incorrect', diagnosis: 'not_read', writesObserved: true });
    expect(evaluateDualSourceCorroboration(task, { selectedAnchorAId: 'a1', selectedAnchorBId: 'b1', selectedRelation: 'supports' }))
      .toMatchObject({ verdict: 'incorrect', diagnosis: 'over_inferred', writesObserved: true });

    const openTask = buildDualSourceCorroboration({
      taskId: 'c-open', claim: '开放史观评价', sourceA: srcA, sourceB: srcB,
      expectedAnchorAId: 'a1', expectedAnchorBId: 'b1', expectedRelation: 'insufficient', verifiable: false, explanation: '开放解读保留 unknown。',
    })!;
    expect(evaluateDualSourceCorroboration(openTask, { selectedAnchorAId: 'a1', selectedAnchorBId: 'b1', selectedRelation: 'insufficient' }))
      .toMatchObject({ verdict: 'unknown', writesObserved: false, evidenceEligibility: 'unknown_open_interpretation' });
  });

  it('locks prediction before reveal, blocks post-reveal exploration from observed, and keeps upstream failure unknown', () => {
    const spec: PredictAndVerifySpec = {
      taskId: 'pv-1', targetConceptId: 'c-boundary', kliTarget: 'open_construction',
      prompt: '预测并实现分段边界检查', expectedPredictionId: 'p-clamp',
      checks: [
        { checkId: 'chk-zero', label: '零值边界', expectedValue: '0', hidden: true },
        { checkId: 'chk-neg', label: '负数截断', expectedValue: '0', hidden: true },
      ],
      explanation: '负输入必须截断为 0。',
    };

    expect(evaluatePredictAndVerifyContract(spec, {
      phase: 'initial_locked_commit', lockedPredictionId: 'p-clamp',
      observedOutputs: { 'chk-zero': '0', 'chk-neg': '0' },
    })).toMatchObject({ verdict: 'correct', scoreNorm: 1, helpExposure: false, writesObserved: true });

    expect(evaluatePredictAndVerifyContract(spec, {
      phase: 'post_reveal_exploration', lockedPredictionId: 'p-clamp',
      observedOutputs: { 'chk-zero': '0', 'chk-neg': '0' },
    })).toMatchObject({ helpExposure: true, writesObserved: false, evidenceEligibility: 'assisted_help_exposure' });

    expect(evaluatePredictAndVerifyContract(spec, {
      phase: 'initial_locked_commit', lockedPredictionId: 'p-clamp',
      observedOutputs: { 'chk-zero': '0', 'chk-neg': 'err' }, upstreamFailed: true,
    })).toMatchObject({ verdict: 'unknown', writesObserved: false, evidenceEligibility: 'unknown_upstream_failure' });
  });
});
