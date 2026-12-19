import { summarizeRetentionReplay } from '@mangekyo/module-learner/views/retention-replay';
import { evaluateShadowCalibrationPk } from '@mangekyo/module-learner/views/shadow-calibration-pk';
import { expect, it } from 'vitest';
import { readShadowCalibrationPkFromKeys } from '../shadow-pk.ts';

function winningReport() {
  const estimate = (probability: number) => ({
    kind: 'probabilistic', probability, interval: [0, 1], uncertainty: 0.1, effectiveEvidence: 1, basis: null,
    bucket: { kcId: 'k', representation: 'r', context: 'c', method: 'm' },
  } as const);
  const rows = Array.from({ length: 20 }, (_, i) => ({
    forecastId: `f${i}`, observationId: `o${i}`, exposure: 'independent', observed: 'correct',
    recorded: { method: { id: 'active', version: '1' }, estimate: estimate(0.6), status: 'matched' },
    shadow: { estimate: estimate(0.9), status: 'observed' }, baseline: { probability: 0.5 },
  } as const));
  const hardGates = { assistedContaminationCount: 0, f37DriftCount: 0, tristateMislabelCount: 0 };
  return { rows, hardGates };
}

it('MAN-673 跨报告对同一预测核对后测，排除冲突和无标识行，按贡献报告汇总审计', async () => {
  const { rows, hardGates } = winningReport();
  const read = (keys: string[]) => readShadowCalibrationPkFromKeys(keys, async key => ({
    state: 'complete',
    value: {
      shadowMethod: 'cognition@6.1', hardGates,
      cases: key === 'full' ? rows : [
        { ...rows[0], observed: 'incorrect' }, { ...rows[0], forecastId: 'extra', observationId: ' ' },
      ],
    },
  }));
  expect(await read(['full'])).toMatchObject({ verdict: 'shadow_wins_ready', hardGatesAudited: true });
  for (const keys of [['full', 'other'], ['other', 'full']]) {
    expect(await read(keys)).toMatchObject({ verdict: 'insufficient_sample', recorded: { scored: 19 } });
  }
});

it('MAN-673 满 20 条有效后测但混入空白标识时，单报告和宿主均拒绝晋级', async () => {
  const { rows, hardGates } = winningReport();
  const cases = [...rows, { ...rows[0]!, forecastId: 'extra', observationId: ' ' }];
  const value = { ...summarizeRetentionReplay(cases), cases, hardGates, shadowMethod: 'cognition@6.1' };
  const host = await readShadowCalibrationPkFromKeys(['mixed'], async () => ({ state: 'complete', value }));
  expect(evaluateShadowCalibrationPk(value, undefined, hardGates).verdict).toBe('insufficient_sample');
  expect(host.verdict).toBe('insufficient_sample');
});
