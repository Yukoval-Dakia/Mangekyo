import { describe, expect, it } from 'vitest';
import { readShadowCalibrationPkFromKeys } from '../shadow-pk.ts';
import { summarizeRetentionReplay } from '../../../../modules/learner/views/retention-replay.ts';
import { pkRow as row } from '../../../../modules/learner/test/evidence.ts';

describe('shadow calibration PK read model', () => {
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

it('selects the first independent row per report and never replaces it from an older report', async () => {
  const stale = { ...row(0, .4, .1), observed: 'unknown' };
  const newest = [stale, row(0, .4, .9), row(0, .4, .2), row(1, .4, .9, true)];
  const older = [row(0, .4, .3), row(1, .4, .1)];
  const report = await readShadowCalibrationPkFromKeys(['broken', 'new', 'old'], async key => ({
    state: 'complete',
    value: {
      cases: key === 'broken' ? [row(9, 2, .2)] : key === 'new' ? newest : older,
      hardGates: { tristateMislabelCount: 0, assistedContaminationCount: 0, f37DriftCount: key === 'old' ? 1 : 0 },
    },
  }));
  expect(report.shadow.eligible).toBe(1);
  expect(report.shadow.brier).toBeCloseTo(.01);
  expect(report.contaminatedCount).toBe(1);
  expect(report.hardGatesAudited).toBe(true);
  expect(report.hardGates.f37DriftCount).toBe(0);
});
