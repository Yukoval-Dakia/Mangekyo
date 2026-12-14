import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { analyzeTestHealth, evaluateTestBudget, TEST_RATIO_FLOORS } from './check-test-budget.mjs';

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('./check-test-budget.mjs', import.meta.url));

function lines(prefix, count) {
  return Array.from({ length: count }, (_, index) => `${prefix}${index}`).join('\n') + '\n';
}

async function withTempRepo(files, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mangekyo-test-budget-'));
  try {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(root, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text);
    }
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function exitCodeOf(files) {
  return withTempRepo(files, async root => {
    try {
      const { stdout } = await run(process.execPath, [SCRIPT, root]);
      return { code: 0, report: JSON.parse(stdout) };
    } catch (error) {
      return { code: error.code, report: JSON.parse(error.stdout) };
    }
  });
}

describe('check-test-budget (ADR-0045 Step 1)', () => {
  it('clears legacy per-layer floors under ADR-0045 Step 1', () => {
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

  it('fails when explicit floors are breached or warnings exist', () => {
    const base = {
      layers: {
        modules: { prodNonEmptyLines: 100, testNonEmptyLines: 10, testRatio: 0.0909 },
        'surfaces/web': { prodNonEmptyLines: 100, testNonEmptyLines: 20, testRatio: 0.1667 },
      },
      warnings: ['surfaces/web lacks interactive DOM/UI tests'],
      webInteractiveTestFiles: 0,
    };
    const verdict = evaluateTestBudget(base, { floors: { modules: 0.16 } });
    expect(verdict.ok).toBe(false);
    expect(verdict.violations).toEqual([
      'surfaces/web lacks interactive DOM/UI tests',
      'modules test ratio 0.0909 is below the honest floor 0.16 (test=10, prod=100)',
    ]);
  });

  it('passes for lean module and interactive web ratios without legacy floor warnings', async () => {
    const lean = await exitCodeOf({
      'modules/demo/prod.ts': lines('export const prod', 100),
      'modules/demo/prod.test.ts': "it('keeps invariant', () => expect(true).toBe(true));\n",
      'surfaces/web/src/app.ts': lines('export const web', 100),
      'surfaces/web/src/app.test.tsx': "import 'happy-dom';\nit('renders', () => expect(true).toBe(true));\n",
    });
    expect(lean.code).toBe(0);
    expect(lean.report.warnings).toEqual([]);
    expect(lean.report.violations).toEqual([]);
    expect(lean.report.layers['surfaces/web'].testRatio).toBeLessThan(0.05);
  });

  it('turns the interactive-web warning into a non-zero exit', async () => {
    const result = await exitCodeOf({
      'surfaces/web/src/app.ts': lines('export const app', 5),
      'surfaces/web/src/app.test.ts': Array(20).fill("it('works', () => expect(true).toBe(true));").join('\n'),
    });
    expect(result.code).toBe(1);
    expect(result.report.violations.some(v => v.includes('lacks interactive DOM/UI tests'))).toBe(true);
  });
});
