export type GoldenObservation = {
  readonly tokens: Readonly<Record<string, { actual: number; baseline: number; ceiling?: number }>>;
  readonly healed?: boolean;
};

export type GoldenScenario = {
  readonly name: string;
  readonly group: 'scout' | 'tool';
  readonly repairs?: true;
  run(): GoldenObservation | Promise<GoldenObservation>;
};

export const goldenPassThreshold = 0.95;

export function summarizeGoldenRegressions(results: readonly GoldenResult[]) {
  const passed = results.filter(result => result.passed);
  const scout = results.filter(result => result.scenario.group === 'scout');
  const repairs = results.filter(result => result.scenario.repairs === true);
  return {
    total: results.length,
    passed: passed.length,
    passRate: passed.length / results.length,
    triageRate: scout.filter(result => result.passed).length / scout.length,
    repairs: repairs.length,
    healingRate: repairs.filter(result => result.passed && result.observation?.healed).length / repairs.length,
  };
}

type GoldenResult = {
  readonly scenario: GoldenScenario;
  readonly passed: boolean;
  readonly observation?: GoldenObservation;
  readonly error?: unknown;
};

export async function runGoldenRegression(scenario: GoldenScenario): Promise<GoldenResult> {
  let observation: GoldenObservation | undefined;
  try {
    observation = await scenario.run();
    for (const [name, { actual, baseline, ceiling = baseline }] of Object.entries(observation.tokens)) {
      if (!Number.isSafeInteger(actual) || actual < 0 || actual > Math.min(baseline, ceiling))
        throw new Error(`${name}: ${actual} estimated tokens exceed baseline ${baseline} or ceiling ${ceiling}`);
    }
    if (scenario.repairs && observation.healed !== true) throw new Error('One-shot recovery failed');
    return { scenario, passed: true, observation };
  } catch (error) {
    return { scenario, passed: false, ...(observation && { observation }), error };
  }
}

export async function runGoldenRegressions(scenarios: readonly GoldenScenario[]) {
  const results: GoldenResult[] = [];
  for (const scenario of scenarios) results.push(await runGoldenRegression(scenario));
  return { results, ...summarizeGoldenRegressions(results) };
}
