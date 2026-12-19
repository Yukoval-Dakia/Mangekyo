import { expect, it } from 'vitest';
import { flowFact, pkEst, pkRow } from './test/evidence.ts';
import { buildCognitionInputsFromSnap, indexRecordFlowSnapshot, inferConceptKliProfile } from './views/record-flow.ts';
import {
  evaluateShadowCalibrationPkFromCases as evaluate, evaluateShadowCalibrationPk,
} from './views/shadow-calibration-pk.ts';
import { summarizeRetentionReplay } from './views/retention-replay.ts';
import { projectRetentionComparisonState } from './views/retention-slice.ts';

it('MAN-673 只读取显式 KLI，标题、标签与学科不能改变推导输入', () => {
  const asset = (title: string, extra = {}) =>
    flowFact('a', 'content.asset', '1', { kind: 'concept', title, ...extra });
  const graph = (fact: ReturnType<typeof asset>) =>
    buildCognitionInputsFromSnap(indexRecordFlowSnapshot([fact], [])).conceptGraph;
  const unknown = asset('写作与经济原理', { subject: '历史', tags: ['essay'], kliProfile: 'invalid' });
  expect(inferConceptKliProfile(unknown)).toBeUndefined();
  expect(graph(unknown).nodes).toEqual([{ kc_id: 'a' }]);
  expect(graph(unknown)).toEqual(graph(asset('A')));
  expect(graph(asset('写作', { kliProfile: 'principle_intuition' })).nodes[0]?.kli_profile).toBe('principle_intuition');
  const item = flowFact('q', 'content.asset', '2', { kind: 'question', kli_profile: 'open_construction' });
  expect(inferConceptKliProfile(item)).toBe('open_construction');
});

const wins = Array.from({ length: 24 }, (_, i) => pkRow(i, i % 2 ? 0.4 : 0.6, i % 2 ? 0.1 : 0.9));

it('MAN-673 降低配置、重复预测或补入受助记录都不能凑够晋级样本', () => {
  const rows = [...wins.slice(0, 19), ...wins.slice(0, 4), pkRow(30, 0.5, 1, true)];
  expect(evaluate(rows, { minEligibleSamples: 1 })).toMatchObject({
    verdict: 'insufficient_sample', nextEvidenceNeeded: 1,
  });
  const repeated = wins.map(row => ({ ...row, observationId: row.observed ?? '' }));
  expect(evaluate(repeated)).toMatchObject({ verdict: 'insufficient_sample', nextEvidenceNeeded: 18 });
});

it('MAN-673 无后测标识的预测不能作为独立样本', () => {
  for (const id of [undefined, '', '  ']) {
    const rows = wins.slice(0, 20).map(row => ({ ...row, observationId: id ?? '' }));
    if (id === undefined) rows.forEach(row => Reflect.deleteProperty(row, 'observationId'));
    expect(evaluate(rows)).toMatchObject({ verdict: 'insufficient_sample', recorded: { scored: 0 } });
    const archive = { ...summarizeRetentionReplay(wins.slice(0, 20)), cases: rows };
    expect(evaluateShadowCalibrationPk(archive).verdict).toBe('insufficient_sample');
  }
});

it('MAN-673 同一后测出现冲突结果时，正反顺序都只保留其余观测', () => {
  const clean = wins.slice(0, 19);
  const a = pkRow(20, 0.6, 0.9);
  const b = { ...pkRow(21, 0.4, 0.1), observationId: a.observationId };
  for (const conflict of [[a, b], [b, a], [a, { ...b, forecastId: a.forecastId }, a]]) {
    expect(summarizeRetentionReplay([...clean, ...conflict])).toEqual(summarizeRetentionReplay(clean));
  }
});

it('MAN-673 总覆盖率相同也不能拿其他题替代丢弃的题', () => {
  const extra = pkRow(30, 0.5, 1);
  extra.recorded.estimate = pkEst(null);
  const report = evaluate([...wins, pkRow(28, 0.5, null), extra], { maxCoverageDrop: 1 });
  expect(report).toMatchObject({ coverageDelta: 0, verdict: 'keep_active', missingPairedCount: 1 });
  const invalid = pkRow(28, 0.5, 1);
  invalid.shadow.status = 'awaiting-independent';
  expect(evaluate([...wins, invalid]).verdict).toBe('keep_active');
  expect(evaluate([...wins.slice(0, 19), invalid])).toMatchObject({ verdict: 'keep_active', missingPairedCount: 1 });
});

it('MAN-673 配对 Brier 改善要超过抽样噪声，缺少配对方差的旧摘要不能晋级', () => {
  const noisy = Array.from({ length: 20 }, (_, i) => i < 11 ? pkRow(2 * i, 0.6, 0.9) : pkRow(2 * i, 0.9, 0.6));
  const report = evaluate(noisy);
  expect(report.brierDelta).toBeCloseTo(0.015);
  expect(report.brierGainSE).toBeCloseTo(Math.sqrt(0.15 ** 2 * 0.99 / 19), 8);
  expect(report.verdict).toBe('tied_keep_active');
  expect(evaluate(wins).verdict).toBe('shadow_wins_ready');
  for (const field of ['brierGainSE', 'distinctObservationCount']) {
    const summary = summarizeRetentionReplay(wins);
    Reflect.deleteProperty(summary.paired, field);
    expect(evaluateShadowCalibrationPk(summary).verdict).toBe('insufficient_sample');
  }
});

it('MAN-673 单份回放也复核冻结的硬门禁审计，缺失、污染或漂移都不能晋级', () => {
  const summary = { ...summarizeRetentionReplay(wins), method: { id: 'cognition', version: '6.1' } };
  const gates = { assistedContaminationCount: 0, f37DriftCount: 0, tristateMislabelCount: 0 };
  const project = (hardGates?: typeof gates) =>
    projectRetentionComparisonState('job', 'satisfied', true, { value: { ...summary, hardGates } });
  expect(project(gates)).toMatchObject({ shadowCalibrationPk: { verdict: 'shadow_wins_ready' } });
  for (const failure of [undefined, ...Object.keys(gates).map(key => ({ ...gates, [key]: 1 }))]) {
    expect(project(failure)).toMatchObject({ shadowCalibrationPk: { verdict: 'keep_active', hardGatePassed: false } });
  }
});
