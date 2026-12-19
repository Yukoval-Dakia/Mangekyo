import { expect, it } from 'vitest';
import { readShadowCalibrationPkFromKeys } from '../shadow-pk.ts';

it('MAN-673 跨报告对同一预测核对后测，排除冲突和无标识行，按贡献报告汇总审计', async () => {
  const estimate = (probability: number) => ({ kind: 'probabilistic', probability, interval: [0, 1] });
  const rows = Array.from({ length: 20 }, (_, i) => ({
    forecastId: `f${i}`, observationId: `o${i}`, exposure: 'independent', observed: 'correct',
    recorded: { method: { id: 'active', version: '1' }, estimate: estimate(0.6), status: 'matched' },
    shadow: { estimate: estimate(0.9), status: 'observed' }, baseline: { probability: 0.5 },
  }));
  const hardGates = { assistedContaminationCount: 0, f37DriftCount: 0, tristateMislabelCount: 0 };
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
