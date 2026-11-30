import { expect, it } from 'vitest';
import { goldenPassThreshold, runGoldenRegressions } from './golden-regression.ts';
import { scoutScenarios } from './test/golden/scout.ts';
import { toolScenarios } from './test/golden/tools.ts';

it('runs the 15 Scout and 10 tool golden regressions', async () => {
  expect(scoutScenarios).toHaveLength(15);
  expect(toolScenarios).toHaveLength(10);
  const report = await runGoldenRegressions([...scoutScenarios, ...toolScenarios]);
  const failures = report.results.filter(result => !result.passed);
  expect(failures.map(({ scenario, error }) => `${scenario.name}: ${String(error)}`)).toEqual([]);
  expect(report).toMatchObject({ total: 25, passed: 25, repairs: 7 });
  for (const rate of [report.passRate, report.triageRate, report.healingRate])
    expect(rate).toBeGreaterThanOrEqual(goldenPassThreshold);
}, 30_000);
