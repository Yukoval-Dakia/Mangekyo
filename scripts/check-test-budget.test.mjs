import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { tempRepoFixture } from './fixtures/temp-repo.mjs';
import { analyzeTestHealth, evaluateTestBudget, registersTests, TEST_RATIO_FLOORS } from './check-test-budget.mjs';

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('./check-test-budget.mjs', import.meta.url));

function lines(prefix, count) {
  return Array.from({ length: count }, (_, index) => `${prefix}${index}`).join('\n') + '\n';
}

const withTempRepo = tempRepoFixture('mangekyo-test-budget-');

async function exitCodeOf(files) {
  return withTempRepo(files, async root => {
    try {
      const { stdout, stderr } = await run(process.execPath, [SCRIPT, root]);
      return { code: 0, report: JSON.parse(stdout), stderr };
    } catch (error) {
      return { code: error.code, report: JSON.parse(error.stdout) };
    }
  });
}

describe('check-test-budget (ADR-0045)', () => {
  it('keeps legacy per-layer floors cleared', () => {
    expect(TEST_RATIO_FLOORS).toEqual({});
  });

  it('MAN-205 excludes data, helpers, comments and quoted tests from the numerator', async () => {
    const report = await withTempRepo({
      'modules/demo/example.ts': "const sample = `import { test } from 'vitest'`;",
      'modules/demo/samples/data.ts': 'export const rows = [1, 2, 3];',
      'modules/demo/test/mock.ts': "const fake = 'it(() => {})'; // test('x')",
      'modules/demo/demo.test.ts': "import { test as check } from 'vitest';\ncheck.each([1])('value', n => expect(n).toBe(1));",
      'surfaces/web/src/__tests__/dom.ts': "import 'happy-dom';",
    }, root => analyzeTestHealth(root));
    expect(report.layers.modules).toMatchObject({ prodNonEmptyLines: 1, testNonEmptyLines: 2, helperNonEmptyLines: 2, testRatio: 0.4 });
    expect(report.webInteractiveTestFiles).toBe(0);
  });

  it('measures layer ratios from production and test files', async () => {
    const report = await withTempRepo(
      {
        'modules/demo/prod.ts': lines('export const prod', 10),
        'modules/demo/prod.test.ts': Array(10).fill("it('works', () => expect(true).toBe(true));").join('\n'),
        'surfaces/web/src/app.ts': lines('export const web', 3),
        'surfaces/web/src/app.tsx': lines('export const never', 1),
      },
      root => analyzeTestHealth(root),
    );
    expect(report.layers.modules).toMatchObject({ prodNonEmptyLines: 10, testNonEmptyLines: 10, testRatio: 0.5 });
    expect(report.layers['surfaces/web']).toMatchObject({ prodNonEmptyLines: 4, testNonEmptyLines: 0, testRatio: 0 });
  });

  it('uses unrounded counts including helpers at both thresholds', () => {
    const at = testNonEmptyLines => evaluateTestBudget({
      prodNonEmptyLines: 170000,
      testNonEmptyLines,
      helperNonEmptyLines: 30000 - testNonEmptyLines,
      testRatio: Number((testNonEmptyLines / 200000).toFixed(4)),
    });
    expect(at(19999)).toEqual({ ok: true, violations: [], advisories: [] });
    expect(at(23999)).toEqual({ ok: true, violations: [], advisories: [expect.any(String)] });
    expect(at(24001)).toEqual({ ok: false, violations: [expect.any(String)], advisories: [] });
  });

  it('combines explicit floors and warnings', () => {
    const combined = evaluateTestBudget(
      {
        testRatio: 0.08,
        layers: { modules: { prodNonEmptyLines: 100, testNonEmptyLines: 10, testRatio: 0.0909 } },
        warnings: ['surfaces/web lacks interactive DOM/UI tests'],
      },
      { floors: { modules: 0.16 } },
    );
    expect(combined.ok).toBe(false);
    expect(combined.violations).toEqual([
      'surfaces/web lacks interactive DOM/UI tests',
      'modules test ratio 0.0909 is below the honest floor 0.16 (test=10, prod=100)',
    ]);
  });

  it('exits 0 under ceiling with interactive web test, and 1 when ceiling or web guard fails', async () => {
    const lean = await exitCodeOf({
      'modules/demo/prod.ts': lines('export const prod', 100),
      'modules/demo/prod.test.ts': "it('keeps invariant', () => expect(true).toBe(true));\n",
      'surfaces/web/src/app.ts': lines('export const web', 100),
      'surfaces/web/src/app.test.tsx': "import 'happy-dom';\nit('renders', () => expect(true).toBe(true));\n",
    });
    expect(lean.code).toBe(0);
    expect(lean.report.advisories).toEqual([]);
    expect(lean.report.violations).toEqual([]);

    const soft = await exitCodeOf({
      'surfaces/web/src/app.ts': lines('export const web', 18),
      'surfaces/web/src/app.test.tsx': "import 'happy-dom';\nit('renders', () => expect(true).toBe(true));\n",
    });
    expect(soft.code).toBe(0);
    expect(soft.report.violations).toEqual([]);
    expect(soft.report.advisories).toHaveLength(1);
    expect(soft.stderr).toContain(`\x1b[33mtest-budget advisory: ${soft.report.advisories[0]}`);

    const overCeiling = await exitCodeOf({
      'surfaces/web/src/app.ts': lines('export const web', 22),
      'surfaces/web/src/app.test.tsx': "import 'happy-dom';\nit('renders', () => {\n});\n",
    });
    expect(overCeiling.report.exactRepoTestRatio).toBe(0.12);
    expect(overCeiling.code).toBe(1);
    expect(overCeiling.report.violations.some(v => v.includes('meets or exceeds hard ceiling'))).toBe(true);

    const noInteractive = await exitCodeOf({
      'surfaces/web/src/app.ts': lines('export const app', 30),
      'surfaces/web/src/app.test.ts': "it('works', () => expect(true).toBe(true));\n",
    });
    expect(noInteractive.code).toBe(1);
    expect(noInteractive.report.violations).toEqual([
      expect.stringContaining('lacks interactive DOM/UI tests'),
    ]);
  }, 15_000);

  it('recognizes local test wrappers and concise describe arrows without misclassifying helpers', () => {
    const localWrap = "import { it } from 'vitest';\nfunction wrap(n, fn) { it(n, fn); }\nwrap('a', () => {});";
    const concise = "import { describe, it } from 'vitest';\ndescribe('s', () => it('a', () => {}));";
    const unusedExport = "import { it } from 'vitest';\nexport const h = (n, fn) => it(n, fn);";
    expect(registersTests('a.test.ts', localWrap)).toBe(true);
    expect(registersTests('b.test.ts', concise)).toBe(true);
    expect(registersTests('fixtures/h.ts', unusedExport)).toBe(false);
  });
});
