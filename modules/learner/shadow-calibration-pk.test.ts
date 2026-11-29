import { describe, expect, it } from 'vitest';
import { evaluateShadowCalibrationPk, evaluateShadowCalibrationPkFromCases, type RetentionReplayCases } from './shadow-calibration-pk.ts';
import { summarizeRetentionReplay } from './retention-replay.ts';
import { readShadowCalibrationPkFromKeys } from './shadow-pk-host.ts';
const row = (i: number, recordedP: number, shadowP: number | null, contaminated = false): RetentionReplayCases[number] => ({ forecastId: `f${i}`, exposure: contaminated ? 'exposed' : 'independent', observed: i % 2 ? 'incorrect' : 'correct', recorded: { method: { id: 'recorded', version: '1' }, estimate: recordedP === null ? { kind: 'unknown', reason: 'missing' } : { kind: 'probabilistic', probability: recordedP, interval: [0, 1], uncertainty: 0.1, effectiveEvidence: 1, bucket: { kcId: 'k', representation: 'r', context: 'c', method: 'm' }, basis: null }, status: contaminated ? 'contaminated' : i % 2 ? 'missed' : 'matched' }, shadow: { estimate: shadowP === null ? { kind: 'unknown', reason: 'missing' } : { kind: 'probabilistic', probability: shadowP, interval: [0, 1], uncertainty: 0.1, effectiveEvidence: 1, bucket: { kcId: 'k', representation: 'r', context: 'c', method: 'm' }, basis: null }, status: contaminated ? 'contaminated' : 'observed' }, baseline: { probability: 0.5 } });
describe('W5 Shadow 校准 PK', () => {
  it('拒绝小样本和全污染样本', () => { const report = evaluateShadowCalibrationPkFromCases([row(0, .5, .5, true), row(1, .5, .5, true)]); expect(report.verdict).toBe('insufficient_sample'); expect(report.nextEvidenceNeeded).toBeGreaterThan(0); expect(report.contaminatedCount).toBe(2); });
  it('通过显著优势并保留十桶校准全景', () => { const report = evaluateShadowCalibrationPkFromCases(Array.from({ length: 20 }, (_, i) => row(i, .8, i % 2 ? .1 : .9))); expect(report.verdict).toBe('shadow_wins_ready'); expect(report.calibrationCurve).toHaveLength(10); expect(report.memoryLayerBoundary).toBe('read_only_proposal'); });
  it('拦截覆盖率下降并识别持平', () => { expect(evaluateShadowCalibrationPk(summarizeRetentionReplay(Array.from({ length: 40 }, (_, i) => row(i, .5, i < 20 ? null : .9)))).verdict).toBe('keep_active'); expect(evaluateShadowCalibrationPk(summarizeRetentionReplay(Array.from({ length: 20 }, (_, i) => row(i, .5, .5)))).verdict).toBe('tied_keep_active'); });
  it('聚合多条单题 auto-shadow 报告、按 forecastId 去重、隔离不同 shadowMethod 且缺硬门禁时 fail-closed', async () => {
    const zeroGates = { tristateMislabelCount: 0, assistedContaminationCount: 0, f37DriftCount: 0 };
    const store = new Map<string, { state: string; value: unknown }>();
    const keys: string[] = [];
    for (let i = 0; i < 20; i++) {
      const k = `auto-${i}`;
      keys.push(k);
      const r = row(i, .8, i % 2 ? .1 : .9);
      store.set(k, { state: 'complete', value: { method: { id: 'cognition', version: '4' }, cases: [r], hardGates: zeroGates, ...summarizeRetentionReplay([r]) } });
    }
    // Duplicate forecastId with worse probability & different shadowMethod should not taint newest cognition@4 cases
    keys.push('dup-older', 'other-method');
    store.set('dup-older', { state: 'complete', value: { method: { id: 'cognition', version: '4' }, cases: [row(0, .8, .5)], ...summarizeRetentionReplay([row(0, .8, .5)]) } });
    store.set('other-method', { state: 'complete', value: { method: { id: 'cognition', version: '3' }, cases: [row(99, .8, .5)], hardGates: zeroGates, ...summarizeRetentionReplay([row(99, .8, .5)]) } });
    const ok = await readShadowCalibrationPkFromKeys(keys, async k => store.get(k)!);
    expect(ok.verdict).toBe('shadow_wins_ready');
    expect(ok.shadow.eligible).toBe(20);
    expect(ok.shadowMethod).toBe('cognition@4');
    expect(ok.recordedMethod).toBe('recorded@1');
    expect(ok.hardGatesAudited).toBe(true);
    // Missing hardGates on any contributing cognition@4 report must fail closed
    store.set('auto-19', { state: 'complete', value: { method: { id: 'cognition', version: '4' }, cases: [row(19, .8, .1)], ...summarizeRetentionReplay([row(19, .8, .1)]) } });
    const unaudited = await readShadowCalibrationPkFromKeys(keys, async k => store.get(k)!);
    expect(unaudited.hardGatesAudited).toBe(false);
    expect(unaudited.hardGatePassed).toBe(false);
    expect(unaudited.verdict).toBe('keep_active');
    // Legacy summary-only payload remains backwards-compatible
    const legacySummary = summarizeRetentionReplay(Array.from({ length: 20 }, (_, i) => row(i, .8, i % 2 ? .1 : .9)));
    const legacy = await readShadowCalibrationPkFromKeys(['legacy'], async () => ({ state: 'complete', value: legacySummary }));
    expect(legacy.verdict).toBe('shadow_wins_ready');
    // Within a single report containing multiple attempts for one forecast, prefer the scored independent row over unknown/awaiting
    const awaiting = { ...row(0, .8, .9), observed: 'unknown' as const, recorded: { ...row(0, .8, .9).recorded, status: 'awaiting-independent' as const } };
    const scored = row(0, .8, .9);
    const deduped = await readShadowCalibrationPkFromKeys(['multi'], async () => ({
      state: 'complete', value: { method: { id: 'cognition', version: '3' }, cases: [awaiting, scored], hardGates: zeroGates },
    }));
    expect(deduped.shadow.eligible).toBe(1);
  });
});
