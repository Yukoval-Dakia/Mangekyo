import { describe, expect, it } from 'vitest';
import { evaluateShadowCalibrationPk, evaluateShadowCalibrationPkFromCases } from './views/shadow-calibration-pk.ts';
import { summarizeRetentionReplay } from './views/retention-replay.ts';
import { pkRow as row } from './test/evidence.ts';

describe('W5 Shadow 校准 PK', () => {
  it('拒绝小样本和全污染样本', () => {
    const report = evaluateShadowCalibrationPkFromCases([row(0, .5, .5, true), row(1, .5, .5, true)]);
    expect([report.verdict, report.contaminatedCount, report.nextEvidenceNeeded > 0]).toEqual(['insufficient_sample', 2, true]);
  });
  it('三态硬门禁优先于样本不足，先报告非法或缺失项，再报告违规次数', () => {
    const summary = { ...summarizeRetentionReplay([]), shadowMethod: 'learner/cognition@6.1' };
    const report = evaluateShadowCalibrationPk(summary, undefined, { tristateMislabelCount: 2, assistedContaminationCount: null });
    expect(report).toMatchObject({
      verdict: 'keep_active',
      hardGatePassed: false,
      hardGates: { tristateMislabelCount: 2, assistedContaminationCount: 0, f37DriftCount: 0 },
      verdictReason: '硬门禁未通过（缺少必填硬门禁审计（受助污染计数非法、F37 漂移计数），三态误标 2 次），禁止晋升，继续保持当前线上模型。',
    });
  });
  it('通过显著优势并保留十桶校准全景', () => {
    const report = evaluateShadowCalibrationPkFromCases(Array.from({ length: 20 }, (_, i) => row(i, .8, i % 2 ? .1 : .9)));
    expect([report.verdict, report.calibrationCurve.length, report.memoryLayerBoundary]).toEqual(['shadow_wins_ready', 10, 'read_only_proposal']);
  });
  it('拦截覆盖率下降并识别持平', () => {
    expect(evaluateShadowCalibrationPk(summarizeRetentionReplay(Array.from({ length: 40 }, (_, i) => row(i, .5, i < 20 ? null : .9)))).verdict).toBe('keep_active');
    expect(evaluateShadowCalibrationPk(summarizeRetentionReplay(Array.from({ length: 20 }, (_, i) => row(i, .5, .5)))).verdict).toBe('tied_keep_active');
  });
});
