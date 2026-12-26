import { expect, it } from 'vitest';
import { flowFact, pkEst, pkRow } from './test/evidence.ts';
import { isGenericStageMisconceptionLabel, projectExampleContrast } from './views/misconception.ts';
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
  const item = flowFact('q', 'content.asset', '2', { kind: 'question', kli_profile: 'open_construction' });
  expect([
    inferConceptKliProfile(unknown), graph(unknown).nodes, graph(unknown),
    graph(asset('写作', { kliProfile: 'principle_intuition' })).nodes[0]?.kli_profile,
    inferConceptKliProfile(item),
  ]).toEqual([undefined, [{ kc_id: 'a' }], graph(asset('A')), 'principle_intuition', 'open_construction']);
});

const wins = Array.from({ length: 24 }, (_, i) => pkRow(i, i % 2 ? 0.4 : 0.6, i % 2 ? 0.1 : 0.9));

it('MAN-673 样本量、后测标识、冲突去重与覆盖率均严格把关', () => {
  const rows = [...wins.slice(0, 19), ...wins.slice(0, 4), pkRow(30, 0.5, 1, true)];
  const repeated = wins.map(row => ({ ...row, observationId: row.observed ?? '' }));
  const missing = (n: number) => ({ verdict: 'insufficient_sample', nextEvidenceNeeded: n });
  expect(evaluate(rows, { minEligibleSamples: 1 })).toMatchObject(missing(1));
  expect(evaluate(repeated)).toMatchObject(missing(18));
  for (const id of [undefined, '', '  ']) {
    const missing = wins.slice(0, 20).map(row => ({ ...row, observationId: id ?? '' }));
    if (id === undefined) missing.forEach(row => Reflect.deleteProperty(row, 'observationId'));
    const archive = { ...summarizeRetentionReplay(wins.slice(0, 20)), cases: missing };
    expect([evaluate(missing), evaluateShadowCalibrationPk(archive).verdict])
      .toMatchObject([{ verdict: 'insufficient_sample', recorded: { scored: 0 } }, 'insufficient_sample']);
  }
  const clean = wins.slice(0, 19), a = pkRow(20, 0.6, 0.9);
  const b = { ...pkRow(21, 0.4, 0.1), observationId: a.observationId };
  for (const conflict of [[a, b], [b, a], [a, { ...b, forecastId: a.forecastId }, a]])
    expect(summarizeRetentionReplay([...clean, ...conflict])).toEqual(summarizeRetentionReplay(clean));
  const extra = pkRow(30, 0.5, 1), invalid = pkRow(28, 0.5, 1);
  extra.recorded.estimate = pkEst(null);
  invalid.shadow.status = 'awaiting-independent';
  expect([
    evaluate([...wins, pkRow(28, 0.5, null), extra], { maxCoverageDrop: 1 }),
    evaluate([...wins, invalid]).verdict, evaluate([...wins.slice(0, 19), invalid]),
  ]).toMatchObject([
    { coverageDelta: 0, verdict: 'keep_active', missingPairedCount: 1 },
    'keep_active', { verdict: 'keep_active', missingPairedCount: 1 },
  ]);
});

it('MAN-673 配对 Brier 噪声与硬门禁审计缺失/污染均阻断晋级', () => {
  const noisy = Array.from({ length: 20 }, (_, i) => i < 11 ? pkRow(2 * i, 0.6, 0.9) : pkRow(2 * i, 0.9, 0.6));
  const report = evaluate(noisy);
  expect(report.brierDelta).toBeCloseTo(0.015);
  expect(report.brierGainSE).toBeCloseTo(Math.sqrt(0.15 ** 2 * 0.99 / 19), 8);
  expect([report.verdict, evaluate(wins).verdict]).toEqual(['tied_keep_active', 'shadow_wins_ready']);
  for (const field of ['brierGainSE', 'distinctObservationCount']) {
    const summary = summarizeRetentionReplay(wins);
    Reflect.deleteProperty(summary.paired, field);
    expect(evaluateShadowCalibrationPk(summary).verdict).toBe('insufficient_sample');
  }
  const summary = { ...summarizeRetentionReplay(wins), method: { id: 'cognition', version: '6.1' } };
  const gates = { assistedContaminationCount: 0, f37DriftCount: 0, tristateMislabelCount: 0 };
  const project = (hardGates?: typeof gates) =>
    projectRetentionComparisonState('job', 'satisfied', true, { value: { ...summary, hardGates } });
  expect(project(gates)).toMatchObject({ shadowCalibrationPk: { verdict: 'shadow_wins_ready' } });
  for (const failure of [undefined, ...Object.keys(gates).map(key => ({ ...gates, [key]: 1 }))])
    expect(project(failure)).toMatchObject({ shadowCalibrationPk: { verdict: 'keep_active', hardGatePassed: false } });
});

it('MAN-620 错因对比需有效阶段、步骤与符号依据，泛化标签精确匹配', () => {
  const ex = { title: '位移', body: '求位移', steps: [{ content: 'x = $-3$ m' }] };
  const c = { trigger: '位移', trap: '方向相反', check: '核对符号', errorStage: 'execution' as const, strength: 1 };
  const s = (x: object) => projectExampleContrast(ex, { ...c, ...x } as never)?.lines.join('').includes('$+3$');
  expect([projectExampleContrast(ex, { ...c, errorStage: undefined }), projectExampleContrast({ ...ex, steps: [] }, c),
    s({}), s({ signError: { stepIndex: 0, quantity: '3' } }),
    isGenericStageMisconceptionLabel('常见计算与执行误区'), isGenericStageMisconceptionLabel('常见符号遗漏误区'),
  ]).toEqual([undefined, undefined, false, true, true, false]);
});
