#!/usr/bin/env node
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.git',
  '.codex',
  '.agents',
  '.venv',
  '__pycache__',
]);

const CODE_FILE_PATTERN = /\.(?:[cm]?[jt]sx?|py)$/i;
const TEST_PATH_PATTERN =
  /(?:^|\/)(?:tests?|__tests__|fixtures|samples)(?:\/|$)|\.(?:test|spec|contract)\.[cm]?[jt]sx?$/i;
const PYTHON_TEST_FILE_PATTERN = /^(?:test_.*|.*_test|conftest)\.py$/i;
const ACCEPTANCE_OR_EVAL_PATTERN = /^scripts\/(?:acceptance|eval)(?:\/|$)/i;
const INTERACTIVE_WEB_TEST_PATTERN =
  /@testing-library\/|@vitest\/browser|react-dom\/client|\b(?:userEvent|fireEvent|playwright|jsdom|happy-dom)\b/;

const REPORT_LAYERS = [
  'kernel',
  'modules',
  'executors',
  'runtime',
  'surfaces/web',
  'packages',
  'surfaces/shared',
  'scripts',
];

// ADR-0045 Step 2: enforce repo-wide strict < 10% test-ratio ceiling (replaces ADR-0029 §2 floors).
export const TEST_RATIO_FLOORS = {};
export const MAX_TEST_RATIO = 0.10;

function countNonEmptyLines(text) {
  return text.split(/\r?\n/).filter(line => line.trim().length > 0).length;
}

function layerFor(relPath) {
  if (relPath.startsWith('kernel/')) return 'kernel';
  if (relPath.startsWith('modules/')) return 'modules';
  if (relPath.startsWith('executors/')) return 'executors';
  if (relPath.startsWith('runtime/')) return 'runtime';
  if (relPath.startsWith('surfaces/web/')) return 'surfaces/web';
  if (relPath.startsWith('surfaces/shared/')) return 'surfaces/shared';
  if (relPath.startsWith('packages/')) return 'packages';
  if (relPath.startsWith('scripts/')) return 'scripts';
  return 'other';
}

function scriptKindFor(filePath) {
  if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.[cm]?jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function registersTests(filePath, source) {
  if (filePath.endsWith('.py')) return /^\s*(?:async\s+)?def test_\w+\s*\(/m.test(source);
  const file = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, scriptKindFor(filePath));
  const names = new Set(['it', 'test', 'studioPgTest', 'pgTest']);
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !['vitest', 'node:test'].includes(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) {
      if (names.has((element.propertyName ?? element.name).text)) names.add(element.name.text);
    }
  }
  const visit = node => {
    if (ts.isCallExpression(node) && node.arguments.length >= 2) {
      let callee = node.expression;
      while (ts.isPropertyAccessExpression(callee) || ts.isCallExpression(callee) || ts.isTaggedTemplateExpression(callee))
        callee = ts.isTaggedTemplateExpression(callee) ? callee.tag : callee.expression;
      if (ts.isIdentifier(callee) && names.has(callee.text)) return true;
    }
    return ts.forEachChild(node, visit);
  };
  return Boolean(visit(file));
}

function roundRatio(testLines, prodLines) {
  const total = prodLines + testLines;
  if (total === 0) return 0;
  return Number((testLines / total).toFixed(4));
}

export async function analyzeTestHealth(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const buckets = new Map(
    REPORT_LAYERS.map(name => [name, { prodNonEmptyLines: 0, testNonEmptyLines: 0, helperNonEmptyLines: 0 }]),
  );
  let webTestFiles = 0;
  let webInteractiveTestFiles = 0;

  async function scan(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.some(entry => entry.isFile() && entry.name === 'pyvenv.cfg')) return;

    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(directory, entry.name);
      const relPath = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');

      if (entry.isDirectory()) {
        // Exclude top-level offline research/ directory if present; never skip runtime/research/.
        if (relPath === 'research') continue;
        await scan(fullPath);
        continue;
      }

      if (!entry.isFile() || !CODE_FILE_PATTERN.test(entry.name) || entry.name.endsWith('.d.ts')) {
        continue;
      }

      const source = await readFile(fullPath, 'utf8');
      const lines = countNonEmptyLines(source);
      const layer = layerFor(relPath);
      const bucket = buckets.get(layer) ?? { prodNonEmptyLines: 0, testNonEmptyLines: 0, helperNonEmptyLines: 0 };
      if (!buckets.has(layer)) buckets.set(layer, bucket);

      const isTest =
        ACCEPTANCE_OR_EVAL_PATTERN.test(relPath) ||
        TEST_PATH_PATTERN.test(relPath) ||
        PYTHON_TEST_FILE_PATTERN.test(entry.name);

      if (!isTest) {
        bucket.prodNonEmptyLines += lines;
      } else if (registersTests(fullPath, source)) {
        bucket.testNonEmptyLines += lines;
        if (layer === 'surfaces/web') {
          webTestFiles += 1;
          if (INTERACTIVE_WEB_TEST_PATTERN.test(source)) {
            webInteractiveTestFiles += 1;
          }
        }
      } else {
        // Keep support files in the denominator so moving code under fixtures cannot improve the ratio.
        bucket.helperNonEmptyLines += lines;
      }
    }
  }

  await scan(resolvedRoot);

  const layers = {};
  let totalProd = 0;
  let totalTest = 0, totalHelpers = 0;
  for (const name of [...REPORT_LAYERS, ...[...buckets.keys()].filter(k => !REPORT_LAYERS.includes(k))]) {
    const bucket = buckets.get(name);
    if (!bucket) continue;
    if (name === 'other' && bucket.prodNonEmptyLines === 0 && bucket.testNonEmptyLines === 0 && bucket.helperNonEmptyLines === 0) continue;
    totalProd += bucket.prodNonEmptyLines;
    totalTest += bucket.testNonEmptyLines;
    totalHelpers += bucket.helperNonEmptyLines;
    layers[name] = {
      prodNonEmptyLines: bucket.prodNonEmptyLines,
      testNonEmptyLines: bucket.testNonEmptyLines,
      helperNonEmptyLines: bucket.helperNonEmptyLines,
      testRatio: roundRatio(bucket.testNonEmptyLines, bucket.prodNonEmptyLines + bucket.helperNonEmptyLines),
    };
  }

  const warnings = [];
  const webLayer = layers['surfaces/web'];
  if (webLayer && webLayer.prodNonEmptyLines > 0 && webInteractiveTestFiles === 0) {
    warnings.push(
      `surfaces/web lacks interactive DOM/UI tests (0 interactive test files across ${webTestFiles} unit test files; testRatio=${webLayer.testRatio})`,
    );
  }

  return {
    mode: 'test-health-report',
    prodNonEmptyLines: totalProd,
    testNonEmptyLines: totalTest,
    helperNonEmptyLines: totalHelpers,
    testRatio: roundRatio(totalTest, totalProd + totalHelpers),
    webTestFiles,
    webInteractiveTestFiles,
    layers,
    warnings,
  };
}

function exactRepoTestRatio(report) {
  if (typeof report.prodNonEmptyLines === 'number' && typeof report.testNonEmptyLines === 'number') {
    const total = report.prodNonEmptyLines + report.testNonEmptyLines + (report.helperNonEmptyLines ?? 0);
    return total === 0 ? 0 : report.testNonEmptyLines / total;
  }
  return report.testRatio;
}

// Warnings and ceiling breaches are real failures (MAN-196 / ADR-0045): a health report that only
// prints is a suggestion, not a gate.
export function evaluateTestBudget(report, { floors = TEST_RATIO_FLOORS, maxTestRatio = MAX_TEST_RATIO } = {}) {
  const violations = [...(report.warnings ?? [])];
  const actualRatio = exactRepoTestRatio(report);
  if (typeof maxTestRatio === 'number' && typeof actualRatio === 'number' && actualRatio >= maxTestRatio) {
    violations.push(
      `repo test ratio ${Number(actualRatio.toFixed(6))} meets or exceeds hard ceiling ${maxTestRatio}` +
        ` (test=${report.testNonEmptyLines ?? 0}, prod=${report.prodNonEmptyLines ?? 0}, helper=${report.helperNonEmptyLines ?? 0})`,
    );
  }
  for (const [layer, floor] of Object.entries(floors)) {
    const bucket = report.layers?.[layer];
    if (!bucket || bucket.prodNonEmptyLines === 0) continue;
    if (bucket.testRatio < floor) {
      violations.push(
        `${layer} test ratio ${bucket.testRatio} is below the honest floor ${floor} (test=${bucket.testNonEmptyLines}, prod=${bucket.prodNonEmptyLines})`,
      );
    }
  }
  return { ok: violations.length === 0, violations };
}

async function main() {
  const root = path.resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
  const report = await analyzeTestHealth(root);
  const verdict = evaluateTestBudget(report);
  console.log(JSON.stringify({ ...report, maxTestRatio: MAX_TEST_RATIO, violations: verdict.violations }, null, 2));
  if (!verdict.ok) {
    for (const violation of verdict.violations) console.error(`test-budget: ${violation}`);
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
