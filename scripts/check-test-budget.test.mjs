import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { tempRepoFixture } from './fixtures/temp-repo.mjs';
import { analyzeTestHealth, evaluateTestBudget, registersTests, TEST_RATIO_FLOORS } from './check-test-budget.mjs';

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('./check-test-budget.mjs', import.meta.url));
const lines = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}${i}`).join('\n') + '\n';
const withTempRepo = tempRepoFixture('mangekyo-test-budget-');
const exitCodeOf = files => withTempRepo(files, async root => {
  try {
    const { stdout, stderr } = await run(process.execPath, [SCRIPT, root]);
    return { code: 0, report: JSON.parse(stdout), stderr };
  } catch (error) {
    return { code: error.code, report: JSON.parse(error.stdout) };
  }
});

describe('check-test-budget (ADR-0045)', () => {
  it('keeps legacy per-layer floors cleared', () => { expect(TEST_RATIO_FLOORS).toEqual({}); });

  it('MAN-205 excludes data, helpers, comments and quoted tests from the numerator', async () => {
    const report = await withTempRepo({
      'modules/demo/example.ts': "const sample = `import { test } from 'vitest'`;",
      'modules/demo/samples/data.ts': 'export const rows = [1, 2, 3];',
      'modules/demo/test/mock.ts': "const fake = 'it(() => {})'; // test('x')",
      'modules/demo/demo.test.ts':
        "import { test as check } from 'vitest';\ncheck.each([1])('value', n => expect(n).toBe(1));",
      'surfaces/web/src/__tests__/dom.ts': "import 'happy-dom';",
    }, analyzeTestHealth);
    expect(report).toMatchObject({
      webInteractiveTestFiles: 0,
      layers: { modules: { prodNonEmptyLines: 1, testNonEmptyLines: 2, helperNonEmptyLines: 2, testRatio: 0.4 } },
    });
  });

  it('measures layer ratios from production and test files', async () => {
    const report = await withTempRepo({
      'modules/demo/prod.ts': lines('export const prod', 10),
      'modules/demo/prod.test.ts': Array(10).fill("it('works', () => expect(true).toBe(true));").join('\n'),
      'surfaces/web/src/app.ts': lines('export const web', 3),
      'surfaces/web/src/app.tsx': lines('export const never', 1),
    }, analyzeTestHealth);
    expect(report.layers).toMatchObject({
      modules: { prodNonEmptyLines: 10, testNonEmptyLines: 10, testRatio: 0.5 },
      'surfaces/web': { prodNonEmptyLines: 4, testNonEmptyLines: 0, testRatio: 0 },
    });
  });

  it('uses unrounded counts including helpers at both thresholds', () => {
    const at = testNonEmptyLines => evaluateTestBudget({
      prodNonEmptyLines: 170000, testNonEmptyLines, helperNonEmptyLines: 30000 - testNonEmptyLines,
      testRatio: Number((testNonEmptyLines / 200000).toFixed(4)),
    });
    expect([at(19999), at(23999), at(24001)]).toEqual([
      { ok: true, violations: [], advisories: [] },
      { ok: true, violations: [], advisories: [expect.any(String)] },
      { ok: false, violations: [expect.any(String)], advisories: [] },
    ]);
  });

  it('combines explicit floors and warnings', () => {
    expect(evaluateTestBudget({
      testRatio: 0.08, layers: { modules: { prodNonEmptyLines: 100, testNonEmptyLines: 10, testRatio: 0.0909 } },
      warnings: ['surfaces/web lacks interactive DOM/UI tests'],
    }, { floors: { modules: 0.16 } })).toEqual({
      ok: false, advisories: [], violations: [
        'surfaces/web lacks interactive DOM/UI tests',
        'modules test ratio 0.0909 is below the honest floor 0.16 (test=10, prod=100)',
      ],
    });
  });

  const webTest = "import 'happy-dom';\nit('renders', () => expect(true).toBe(true));\n";
  const moduleFiles = {
    'modules/demo/prod.ts': lines('export const prod', 100),
    'modules/demo/prod.test.ts': "it('keeps invariant', () => expect(true).toBe(true));\n",
  };
  it.each([
    ['lean', 100, webTest, 0, []],
    ['advisory', 18, webTest, 0, []],
    ['ceiling', 22, "import 'happy-dom';\nit('renders', () => {\n});\n", 1, ['meets or exceeds hard ceiling']],
    ['no DOM', 30, "it('works', () => expect(true).toBe(true));\n", 1, ['lacks interactive DOM/UI tests']],
  ])('reports %s on the CLI', async (scenario, production, test, exit, violations) => {
    const ext = scenario === 'no DOM' ? 'ts' : 'tsx';
    const { code, report, stderr } = await exitCodeOf({
      ...(scenario === 'lean' && moduleFiles),
      'surfaces/web/src/app.ts': lines('export const web', production),
      [`surfaces/web/src/app.test.${ext}`]: test,
    });
    expect(code).toBe(exit);
    expect(report.violations).toEqual(violations.map(message => expect.stringContaining(message)));
    expect(report.advisories).toEqual(scenario === 'advisory' ? [expect.any(String)] : []);
    if (scenario === 'ceiling') expect(report.exactRepoTestRatio).toBe(0.12);
    if (scenario === 'advisory') expect(stderr).toContain(`\x1b[33mtest-budget advisory: ${report.advisories[0]}`);
  }, 15_000);

  it.each([
    ['a.test.ts', "import { it } from 'vitest';\nfunction wrap(n, fn) { it(n, fn); }\nwrap('a', () => {});", true],
    ['b.test.ts', "import { describe, it } from 'vitest';\ndescribe('s', () => it('a', () => {}));", true],
    ['fixtures/h.ts', "import { it } from 'vitest';\nexport const h = (n, fn) => it(n, fn);", false],
  ])('recognizes test registration in %s', (file, source, expected) => {
    expect(registersTests(file, source)).toBe(expected);
  });
});
