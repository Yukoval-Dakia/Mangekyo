import { describe, expect, it } from 'vitest';
import { evaluateShadowCalibrationPk, evaluateShadowCalibrationPkFromCases } from './views/shadow-calibration-pk.ts';
import { summarizeRetentionReplay } from './views/retention-replay.ts';
import { readShadowCalibrationPkFromKeys } from '../../runtime/host/research/shadow-pk.ts';
import { pkRow as row } from './test/evidence.ts';

describe('W5 Shadow 校准 PK', () => {
  it('拒绝小样本和全污染样本', () => {
    const report = evaluateShadowCalibrationPkFromCases([row(0, .5, .5, true), row(1, .5, .5, true)]);
    expect([report.verdict, report.contaminatedCount, report.nextEvidenceNeeded > 0]).toEqual(['insufficient_sample', 2, true]);
  });
  it('通过显著优势并保留十桶校准全景', () => {
    const report = evaluateShadowCalibrationPkFromCases(Array.from({ length: 20 }, (_, i) => row(i, .8, i % 2 ? .1 : .9)));
    expect([report.verdict, report.calibrationCurve.length, report.memoryLayerBoundary]).toEqual(['shadow_wins_ready', 10, 'read_only_proposal']);
  });
  it('拦截覆盖率下降并识别持平', () => {
    expect(evaluateShadowCalibrationPk(summarizeRetentionReplay(Array.from({ length: 40 }, (_, i) => row(i, .5, i < 20 ? null : .9)))).verdict).toBe('keep_active');
    expect(evaluateShadowCalibrationPk(summarizeRetentionReplay(Array.from({ length: 20 }, (_, i) => row(i, .5, .5)))).verdict).toBe('tied_keep_active');
  });
  it('聚合多条单题 auto-shadow 报告、按 forecastId 去重、隔离不同 shadowMethod 且缺硬门禁时 fail-closed', async () => {
    const zeroGates = { tristateMislabelCount: 0, assistedContaminationCount: 0, f37DriftCount: 0 };
    const store = new Map<string, { state: string; value: unknown }>();
    const keys: string[] = [];
    for (let i = 0; i < 20; i++) {
      const k = `auto-${i}`, r = row(i, .8, i % 2 ? .1 : .9);
      keys.push(k);
      store.set(k, { state: 'complete', value: { method: { id: 'cognition', version: '6.1' }, cases: [r], hardGates: zeroGates, ...summarizeRetentionReplay([r]) } });
    }
    keys.push('dup-older', 'other-method');
    store.set('dup-older', { state: 'complete', value: { method: { id: 'cognition', version: '6.1' }, cases: [row(0, .8, .5)], ...summarizeRetentionReplay([row(0, .8, .5)]) } });
    store.set('other-method', { state: 'complete', value: { method: { id: 'cognition', version: '6' }, cases: [row(99, .8, .5)], hardGates: zeroGates, ...summarizeRetentionReplay([row(99, .8, .5)]) } });
    expect(await readShadowCalibrationPkFromKeys(keys, async k => store.get(k)!)).toMatchObject({ verdict: 'shadow_wins_ready', shadow: { eligible: 20 }, shadowMethod: 'cognition@6.1', recordedMethod: 'recorded@1', hardGatesAudited: true });
    store.set('auto-19', { state: 'complete', value: { method: { id: 'cognition', version: '6.1' }, cases: [row(19, .8, .1)], ...summarizeRetentionReplay([row(19, .8, .1)]) } });
    expect(await readShadowCalibrationPkFromKeys(keys, async k => store.get(k)!)).toMatchObject({ hardGatesAudited: false, hardGatePassed: false, verdict: 'keep_active' });
    const legacySummary = summarizeRetentionReplay(Array.from({ length: 20 }, (_, i) => row(i, .8, i % 2 ? .1 : .9)));
    expect((await readShadowCalibrationPkFromKeys(['legacy'], async () => ({ state: 'complete', value: legacySummary }))).verdict).toBe('shadow_wins_ready');
    const awaiting = { ...row(0, .8, .9), observed: 'unknown' as const, recorded: { ...row(0, .8, .9).recorded, status: 'awaiting-independent' as const } };
    expect((await readShadowCalibrationPkFromKeys(['multi'], async () => ({ state: 'complete', value: { method: { id: 'cognition', version: '3' }, cases: [awaiting, row(0, .8, .9)], hardGates: zeroGates } }))).shadow.eligible).toBe(1);
  });
});
