#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createWidthCheck, TEST_CODE_LINE_LENGTH } from './changed-line-width.mjs';
import { kagamiCeilingViolations } from './check-baseline-direction.mjs';
import { isTestSource, registersTests } from './check-test-budget.mjs';
import { planReleaseHistory } from './ratchet-history.mjs';
import { checkNoOrphanWiring } from './no-orphan-wiring.mjs';
import { callbackSignature, checkExplicitExports, checkViewBoundaries, localTypeDeclarations } from './check-view-boundaries.mjs';

const DEFAULT_MAX_SOURCE_LINES = 15_000;
const DEFAULT_MAX_RUNTIME_LINES = 8_000;
const DEFAULT_MAX_SHARED_LINES = 2_000;
const DEFAULT_MAX_WEB_LINES = 48_000;
const DEFAULT_MAX_WEB_FILE_LINES = 1_650;
const DEFAULT_MAX_CONTRACTS_LINES = 4_000;
const DEFAULT_MAX_PRESENTATION_RUNTIME_LINES = 2_000;

// ADR-0020 (MAN-180): release tightening keeps headroom on every line bucket so a
// shrink pass can never recreate the mirror ratchet (ceiling == actual).
const LINE_BUDGET_HEADROOM_RATIO = 0.05;
const MIN_LINE_BUDGET_HEADROOM = 50;

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']);
const WEB_SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.css']);
const WEB_JS_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx']);

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:tests?|__tests__|fixtures)(?:\/|$)|\.(?:test|spec|contract)\.[cm]?[jt]sx?$|\.d\.ts$/i;
// Only real test entrypoints/directories are excluded from production auditing. A `*.spec.ts`
// file or a bare `fixtures/` directory is audited because production logic can hide there.
const TEST_SUPPORT_FILE_PATTERN =
  /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.test\.[cm]?[jt]sx?$|\.d\.ts$/i;
const GENERATED_DIR_PATTERN =
  /(?:^|\/)(?:dist|build|out|coverage|node_modules)(?:\/|$)|\.min\.[cm]?[jt]sx?$/i;

const HOST_FILE_PATTERN =
  /(?:^|\/)[^/]*(?:-host(?:-[^/]+)?|[a-z0-9]Host[A-Za-z0-9]*)\.[cm]?[jt]sx?$/i;
const SMUGGLED_HOST_FILE_PATTERN =
  /(?:^|\/)[^/]*(?:-host(?:-[^/]+)?|[a-z0-9]Host[A-Za-z0-9]*(?:-[^/]+)?|studio-[^/]+)\.[cm]?[jt]sx?$/i;
const CORE_DML_PATTERN =
  /\b(?:INSERT\s+INTO|UPDATE(?:\s+ONLY)?|DELETE\s+FROM(?:\s+ONLY)?)\s+(?:(?:[A-Za-z_][A-Za-z0-9_]*|"[^"]+"|\$\{\.\.\.\})\.)?"?(?:facts|fact_revs|derivations|slot_state|effects|work)"?\b/gi;

const KERNEL_PACKAGE = '@mangekyo/kernel';
const CONTRACTS_PACKAGE = '@mangekyo/contracts';
const PRESENTATION_RUNTIME_PACKAGE = '@mangekyo/presentation-runtime';
const RATCHET_REL_PATH = path.join('scripts', 'ratchet-baselines.json');
const WORKSPACE_CATEGORIES = ['modules', 'executors', 'runtime', 'surfaces', 'packages'];
const SEMANTIC_RATCHET_KEYS = [
  'kagamiSingleSchemaOwnership',
  'noAdHocDataCaches',
  'noBypassKagamiFullScan',
  'fakeModuleExports',
  'nonKernelRawSqlCalls',
  'nonKernelCoreDmlWrites',
  'smuggledHostFiles',
  'modulePortsBags',
  'studioServiceLocatorCalls',
  'overlongCodeLines',
  'runtimeHostLayerViolations',
  'moduleRootSubpathExports',
  'moduleRootFiles',
  'webRawFetchCalls',
  'webAltTransportCalls',
  'hostDeepInternalImports',
  'dangerousHtml',
  'htmlSinkWrites',
];

const MODULE_ENTRY_FILENAMES = new Set([
  'module.ts',
  'module.tsx',
  'index.ts',
  'index.tsx',
  'index.js',
  'index.jsx',
  'index.mts',
  'index.cts',
]);

// hostDeepInternalImports uses per-tree sub-ceilings:
// modules/executors/kernel shrink independently so a win in one tree can never offset
// a regression in another. See docs/adr/0018-host-deep-import-boundary.md.
// moduleRootFiles uses per-module sub-ceilings for the same reason (MAN-176).
const HOST_DEEP_IMPORT_TREES = ['modules', 'executors', 'kernel'];
const SEMANTIC_RATCHET_SUBKEYS = new Map([['hostDeepInternalImports', HOST_DEEP_IMPORT_TREES]]);

function emptyHostDeepImportCounts() {
  return { modules: 0, executors: 0, kernel: 0 };
}

function emptyHostDeepImportHits() {
  return { modules: [], executors: [], kernel: [] };
}

const RUNTIME_HOST_LAYER_RANK = {
  core: 0,
  knowledge: 1,
  research: 2,
  'classroom-workbook': 2,
  companion: 3,
};

const RUNTIME_HOST_PACKAGE = '@mangekyo/runtime-host';
// MAN-174: runtime/host's root is not a layer. Only the composition entry point may live
// there, and it owns the single allowed non-literal dynamic import (loadHostModule).
const RUNTIME_HOST_ROOT_FILE = 'runtime/host/server.ts';
const RUNTIME_HOST_DYNAMIC_IMPORT_ALLOWANCE = 1;

const MODULE_FIVE_CONSTRUCT_EXPORT_PREFIXES = [
  './facts/',
  './commands/',
  './slots/',
  './derivers/',
  './views/',
  './blocks/',
];

function normalizeRel(relPath) {
  return relPath.split(path.sep).join('/');
}

// MAN-196: tests may depend on real implementations downward (kernel ← executors ←
// modules ← runtime ← surfaces), but never upward across these boundaries. Fixture/helper
// files stay whitelisted: they are test scaffolding, not production implementations.
const TEST_LAYER_FORBIDDEN_EDGES = new Map([
  ['kernel', new Set(['modules', 'runtime'])],
  ['modules', new Set(['runtime'])],
  ['shared', new Set(['modules'])],
]);

function layerOfRelPath(relPath) {
  const normalized = normalizeRel(relPath);
  if (normalized.startsWith('kernel/')) return 'kernel';
  if (normalized.startsWith('modules/')) return 'modules';
  if (normalized.startsWith('executors/')) return 'executors';
  if (normalized.startsWith('runtime/')) return 'runtime';
  if (normalized.startsWith('surfaces/shared/')) return 'shared';
  if (normalized.startsWith('surfaces/web/')) return 'web';
  if (normalized.startsWith('packages/')) return 'packages';
  if (normalized.startsWith('ops/')) return 'ops';
  if (normalized.startsWith('scripts/')) return 'scripts';
  return 'other';
}

function isTestFilePath(relPath) {
  const normalized = normalizeRel(relPath);
  return TEST_FILE_PATTERN.test(normalized) && !GENERATED_DIR_PATTERN.test(normalized) && !normalized.endsWith('.d.ts');
}

// ADR-0029 permits helpers only. A tests/ or fixtures/ directory alone says nothing about a target.
const TEST_LAYER_HELPERS = new Set([
  'runtime/host/companion/test/modules.ts',
  'runtime/host/companion/test/fixtures/correction-micro-variant.ts',
]);

// MAN-206: `.d.ts` is declaration output, not test scaffolding, and package exports
// legitimately point at it for types. Everything else matched by TEST_SUPPORT is test-only.
function isTestSupportTarget(relPath) {
  const normalized = normalizeRel(relPath);
  return !normalized.endsWith('.d.ts') && TEST_SUPPORT_FILE_PATTERN.test(normalized);
}

// A `type`-only import/export has no runtime edge. The default import must also be absent:
// `import type` or `{ type X }` qualifies, `import Def, { type X }` does not.
function pureImport(node) {
  const clause = node.importClause;
  if (clause?.isTypeOnly) return true;
  return clause?.name === undefined && clause?.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings) &&
    clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(element => element.isTypeOnly);
}

function pureExport(node) {
  if (node.isTypeOnly) return true;
  return node.exportClause !== undefined && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length > 0 &&
    node.exportClause.elements.every(element => element.isTypeOnly);
}

function testTargetLayerOf({ specifier, fromFile, rootDir, modulePackageNames, executorPackageNames, runtimeNames, surfaceNames }) {
  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..') {
    const resolved = path.resolve(path.dirname(fromFile), specifier);
    const relToRoot = path.relative(rootDir, resolved);
    if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) return null;
    const rel = normalizeRel(relToRoot);
    return { layer: layerOfRelPath(rel), target: rel };
  }
  const packageName = packageNameOf(specifier);
  const subpath = subpathOf(specifier, packageName);
  if (modulePackageNames.has(packageName)) {
    const dir = modulePackageNames.get(packageName);
    return { layer: 'modules', target: `modules/${dir}${subpath ? `/${subpath}` : ''}` };
  }
  if (executorPackageNames.has(packageName)) {
    const dir = executorPackageNames.get(packageName);
    return { layer: 'executors', target: `executors/${dir}${subpath ? `/${subpath}` : ''}` };
  }
  if (runtimeNames.has(packageName) || packageName.startsWith('@mangekyo/runtime-')) {
    return { layer: 'runtime', target: subpath || packageName };
  }
  if (surfaceNames.has(packageName) || packageName === '@mangekyo/web') return { layer: 'web', target: subpath || packageName };
  if (packageName === KERNEL_PACKAGE) return { layer: 'kernel', target: subpath || packageName };
  if (packageName === CONTRACTS_PACKAGE || packageName === PRESENTATION_RUNTIME_PACKAGE) {
    return { layer: 'packages', target: subpath || packageName };
  }
  return null;
}

// ADR-0045: only these exact pre-gate blobs may retain their historical caller counts.
const legacyFixtures = new Map([
  ['runtime/host/companion/test/fixtures/correction-micro-variant.ts', {
    minimum: 0, digest: 'c46312a3535aba75864d6ffaf8d8d5dec742adfdc14a1aa9a30e3d534b44a9fc',
  }],
  ['runtime/host/companion/test/fixtures/question-verification.ts', {
    minimum: 1, digest: '110d7c4a58a92b6a572e706002d73fad1094b6651f4bf8ffe6b07ea672316504',
  }],
]);

function staticTestImports(file, locations) {
  const imports = [];
  for (const { text, node } of locations) {
    if (!text.startsWith('.')) continue;
    const parent = node.parent;
    const runtimeImport = ts.isImportDeclaration(parent) && !pureImport(parent);
    const importEquals = ts.isExternalModuleReference(parent) && !parent.parent.isTypeOnly;
    const requireCall = ts.isCallExpression(parent) && ts.isIdentifier(parent.expression);
    if (!runtimeImport && !importEquals && !requireCall) continue;
    const options = { allowJs: true, moduleResolution: ts.ModuleResolutionKind.Bundler };
    const target = ts.resolveModuleName(text, file, options, ts.sys).resolvedModule;
    if (target) imports.push(target.resolvedFileName);
  }
  return imports;
}

async function scanTests({
  rootDir,
  checkWidth,
  modulePackageNames,
  checkConstructImports,
  executorPackageNames,
  runtimeNames,
  surfaceNames,
}) {
  const files = await listSourceFiles(rootDir, rootDir, rel => isTestSource(normalizeRel(rel)));
  const hits = [];
  const widthHits = [];
  const fixtures = new Map();
  const callers = new Map();
  const python = {};
  const isTestEntryFile = name =>
    /\.(?:test|spec|contract)\.[cm]?[jt]sx?$/i.test(name) || /(?:^|\/)test_[^/]+\.py$/i.test(name);
  function record(name, source, parsed, imports) {
    const isFixtureDir = /(?:^|\/)test\/fixtures\//.test(name);
    if (isFixtureDir && !isTestEntryFile(name)) {
      fixtures.set(name, source);
      return;
    }
    if (!registersTests(name, source, parsed)) {
      if (isFixtureDir) fixtures.set(name, source);
      return;
    }
    for (const target of imports()) {
      const rel = normalizeRel(path.relative(rootDir, path.resolve(rootDir, target)));
      if (!callers.has(rel)) callers.set(rel, new Set());
      callers.get(rel).add(name);
    }
  }
  for (const file of files) {
    const relToRoot = normalizeRel(path.relative(rootDir, file));
    const source = await fs.readFile(file, 'utf8');
    if (file.endsWith('.py')) {
      python[relToRoot] = source;
      continue;
    }
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file));
    widthHits.push(...checkWidth(relToRoot, sourceFile, { test: true }));
    const { locations, dynamicUnknownNodes } = scanSpecifiers(sourceFile);
    record(relToRoot, source, sourceFile, () => staticTestImports(file, locations));
    if (!isTestFilePath(relToRoot)) continue;
    const fromLayer = layerOfRelPath(relToRoot);
    const forbiddenTargets = TEST_LAYER_FORBIDDEN_EDGES.get(fromLayer);
    checkConstructImports(relToRoot, locations, true);
    if (!forbiddenTargets) continue;
    const constants = new Map();
    function moduleDirectory(node, seen = new Set()) {
      if (!node || seen.has(node)) return null;
      seen.add(node);
      if (ts.isIdentifier(node)) return moduleDirectory(constants.get(node.text), seen);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'fileURLToPath')
        return moduleDirectory(node.arguments[0], seen);
      if (ts.isNewExpression(node) && node.expression.getText() === 'URL' && node.arguments?.[1]?.getText() === 'import.meta.url')
        return literalText(node.arguments[0]);
      return null;
    }
    function visit(node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
          ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const)) {
        constants.set(node.name.text, constants.has(node.name.text) ? null : node.initializer);
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'loadModuleDirectory') {
        const text = moduleDirectory(node.arguments[0]);
        if (text === null) dynamicUnknownNodes.push(node);
        else locations.push({ text, line: lineOf(sourceFile, node) });
      }
      ts.forEachChild(node, visit);
    }
    visit(sourceFile);
    for (const node of dynamicUnknownNodes)
      hits.push(`${relToRoot}:${lineOf(sourceFile, node)}: test-layer inversion check cannot resolve non-literal module target`);
    for (const { text, line } of locations) {
      const target = testTargetLayerOf({
        specifier: text,
        fromFile: file,
        rootDir,
        modulePackageNames,
        executorPackageNames,
        runtimeNames,
        surfaceNames,
      });
      if (!target || !forbiddenTargets.has(target.layer)) continue;
      if (TEST_LAYER_HELPERS.has(target.target)) continue;
      hits.push(
        `${relToRoot}:${line}: test-layer inversion ${fromLayer} -> ${target.layer} ("${text}"); move the test to the ${target.layer} layer or import a fixture/helper instead`,
      );
    }
  }
  if (Object.keys(python).length) {
    const script = fileURLToPath(new URL('./python-test-audit.py', import.meta.url));
    const output = execFileSync('python3', ['-I', script, String(TEST_CODE_LINE_LENGTH)], {
      input: JSON.stringify(python), encoding: 'utf8',
    });
    for (const [name, { hits: pythonHits, imports }] of Object.entries(JSON.parse(output))) {
      widthHits.push(...checkWidth(name, null, { test: true, pythonHits }));
      record(name, python[name], null, () => imports);
    }
  }
  const fixtureHits = [];
  const fixtureCallers = {};
  for (const [name, source] of fixtures) {
    const count = callers.get(name)?.size ?? 0;
    fixtureCallers[name] = count;
    if (count >= 2) continue;
    const legacy = legacyFixtures.get(name);
    if (legacy && count >= legacy.minimum && createHash('sha256').update(source).digest('hex') === legacy.digest) {
      continue;
    }
    fixtureHits.push(`${name}: fixture needs at least 2 distinct static test importers, found ${count}`);
  }
  return { files: files.length, hits, widthHits, fixtureHits, fixtureCallers };
}

// MAN-206: production files must not take a runtime edge into test scaffolding. Only
// type-only imports/exports are erased and legal; `.d.ts` targets are declarations, not
// tests. Relative, package-subpath, and @mangekyo/runtime-* specifiers all resolve through
// testTargetLayerOf so the rule cannot be dodged by switching specifier style.
function checkTestSupportImport({
  relToRoot,
  sourceFile,
  fromFile,
  rootDir,
  modulePackageNames,
  executorPackageNames,
  runtimeNames,
  surfaceNames,
}) {
  if (isTestFilePath(relToRoot)) return [];
  const hits = [];
  const report = (node, specifier, kind) => {
    const target = testTargetLayerOf({
      specifier,
      fromFile,
      rootDir,
      modulePackageNames,
      executorPackageNames,
      runtimeNames,
      surfaceNames,
    });
    if (!target || !isTestSupportTarget(target.target)) return;
    hits.push(
      `${relToRoot}:${lineOf(sourceFile, node)}: production ${kind} of test support "${specifier}"; only type-only imports/exports may reference test files`,
    );
  };
  const visit = node => {
    if (ts.isImportDeclaration(node)) {
      const specifier = literalText(node.moduleSpecifier);
      if (specifier !== null && !pureImport(node)) report(node, specifier, 'import');
    } else if (ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier ? literalText(node.moduleSpecifier) : null;
      if (specifier !== null && !pureExport(node)) report(node, specifier, 'export');
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const specifier = literalText(node.moduleReference.expression);
      if (specifier !== null && !node.isTypeOnly) report(node, specifier, 'import');
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        const specifier = node.arguments[0] ? literalText(node.arguments[0]) : null;
        if (specifier !== null) report(node, specifier, 'import');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return hits;
}

function isSourceFile(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  const normalized = normalizeRel(relPath);
  return SOURCE_EXTENSIONS.has(ext)
    && !GENERATED_DIR_PATTERN.test(normalized)
    && !TEST_SUPPORT_FILE_PATTERN.test(normalized);
}

// Line budgets stay production-only: test scaffolding that is now audited for semantic
// violations (`.spec.*`, `fixtures/`) must not silently raise the shrink-only line ceilings.
function isBudgetSourceFile(relPath) {
  return isSourceFile(relPath) && !TEST_FILE_PATTERN.test(normalizeRel(relPath));
}

function isWebSourceFile(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  const normalized = normalizeRel(relPath);
  return WEB_SOURCE_EXTENSIONS.has(ext)
    && !GENERATED_DIR_PATTERN.test(normalized)
    && !TEST_SUPPORT_FILE_PATTERN.test(normalized);
}

function isBudgetWebSourceFile(relPath) {
  return isWebSourceFile(relPath) && !TEST_FILE_PATTERN.test(normalizeRel(relPath));
}

async function listSubdirectories(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .map(entry => ({ dir: path.join(dir, entry.name), name: entry.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function listSourceFiles(dir, baseDir = dir, predicate = isSourceFile) {
  const results = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return results;
    throw error;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      results.push(...await listSourceFiles(fullPath, baseDir, predicate));
    } else if (entry.isFile() && predicate(path.relative(baseDir, fullPath))) {
      results.push(fullPath);
    }
  }
  return results;
}

async function fileExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function loadRatchetBaselines(rootDir) {
  const filePath = path.join(rootDir, RATCHET_REL_PATH);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return { exists: true, path: filePath, data: JSON.parse(raw) };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { exists: false, path: filePath, data: null };
    }
    throw error;
  }
}

async function readPackageManifest(dir) {
  try {
    return JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function readPackageName(dir) {
  const manifest = await readPackageManifest(dir);
  return typeof manifest?.name === 'string' && manifest.name.length > 0 ? manifest.name : null;
}

async function workspacePackageNames(dir) {
  const subdirs = await listSubdirectories(dir);
  const names = await Promise.all(subdirs.map(entry => readPackageName(entry.dir)));
  return new Set(names.filter(Boolean));
}

function scriptKindFor(filePath) {
  if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.[cm]?jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function literalText(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

// import('x').T / typeof import('x') parse as ImportTypeNode whose argument is a
// LiteralTypeNode. Non-literal type arguments stay null so callers fail closed.
function importTypeSpecifierText(node) {
  return ts.isLiteralTypeNode(node.argument) ? literalText(node.argument.literal) : null;
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

// MAN-301: keep conversation transitions on structured events and classroom evidence out of the bank.
function checkInteractionBoundaries(file, source, violations) {
  const classroom = file.startsWith('modules/activity/commands/classroom/');
  const teaching = /^executors\/teaching\/(?:teaching-skills|learning-tools|skills\/(?:companion|studio-critique)-skill)\.ts$/;
  const host = /^runtime\/host\/(?:companion\/(?:teach|interactions)|knowledge\/(?:routes|session-history|studio-critique-routes))\.ts$/;
  if (!classroom && !teaching.test(file) && !host.test(file)) return;
  function visit(node) {
    const text = ts.isIdentifier(node) ? node.text : literalText(node);
    if (classroom && ['buildClassroomAttemptFact', 'workbookAttemptType', 'activity.workbookAttempt'].includes(text)) {
      violations.push(file + ':' + lineOf(source, node) + ': classroom checks must not create workbook attempts');
    }
    const pattern = ts.isRegularExpressionLiteral(node) ? node.text :
      (ts.isCallExpression(node) || ts.isNewExpression(node)) && node.expression.getText(source) === 'RegExp'
        ? node.arguments?.[0]?.getText(source) : undefined;
    if (pattern && /\p{Script=Han}/u.test(pattern)) {
      violations.push(file + ':' + lineOf(source, node) + ': use structured interaction signals instead of Chinese keyword matching');
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

// Returns { specifiers, locations, dynamicUnknown, dynamicUnknownNodes } for one source file.
// import('expr') / require(expr) with a non-literal argument, and type-position
// import(expr).T, are counted in dynamicUnknown so module callers can fail closed.
// dynamicUnknownNodes keeps the AST nodes so the runtime host can allow its single plugin hook.
function scanSpecifiers(sourceFile) {
  const specifiers = [];
  const locations = [];
  const dynamicUnknownNodes = [];
  const requireNames = new Set(['require']);
  const record = (text, node) => {
    specifiers.push(text);
    locations.push({ text, line: lineOf(sourceFile, node), node });
  };
  const recordDynamicUnknown = node => {
    dynamicUnknownNodes.push(node);
  };
  const visit = node => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      if (spec) {
        const text = literalText(spec);
        if (text === null) recordDynamicUnknown(spec);
        else record(text, spec);
      }
    } else if (ts.isImportTypeNode(node)) {
      const text = importTypeSpecifierText(node);
      if (text === null) recordDynamicUnknown(node);
      else record(text, node);
    } else if (ts.isImportEqualsDeclaration(node)) {
      const ref = node.moduleReference;
      if (ts.isExternalModuleReference(ref)) {
        const text = literalText(ref.expression);
        if (text === null) recordDynamicUnknown(ref.expression);
        else record(text, ref.expression);
      }
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapRuntimeExpression(node.initializer);
      if (ts.isIdentifier(init) && requireNames.has(init.text)) requireNames.add(node.name.text);
    } else if (ts.isCallExpression(node)) {
      const callee = unwrapRuntimeExpression(node.expression);
      const firstArg = node.arguments[0];
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && requireNames.has(callee.text);
      if (isDynamicImport || isRequire) {
        const text = firstArg ? literalText(firstArg) : null;
        if (text === null) recordDynamicUnknown(firstArg ?? node);
        else record(text, firstArg);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { specifiers, locations, dynamicUnknown: dynamicUnknownNodes.length, dynamicUnknownNodes };
}

function packageNameOf(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

function subpathOf(specifier, packageName) {
  return specifier === packageName ? '' : specifier.slice(packageName.length + 1);
}

function unwrapRuntimeExpression(node) {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

function runtimeMemberName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return literalText(unwrapRuntimeExpression(node.argumentExpression));
  return null;
}

function isGlobalObjectReference(node) {
  const target = unwrapRuntimeExpression(node);
  return ts.isIdentifier(target) && ['globalThis', 'global', 'window', 'self'].includes(target.text);
}

// Recognize the process object through parentheses, assertions, and element access, so
// `(process as any).env` and `globalThis['process']['env']` cannot bypass the text comparison.
function isProcessReference(node) {
  const target = unwrapRuntimeExpression(node);
  if (ts.isIdentifier(target)) return target.text === 'process';
  if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
    return runtimeMemberName(target) === 'process' && isGlobalObjectReference(target.expression);
  }
  return false;
}

function isForbiddenRuntimePattern(node) {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const target = node.expression.getText();
    const member = runtimeMemberName(node);
    if (member === 'env' && isProcessReference(node.expression)) {
      return 'process.env';
    }
    if (member === 'fetch' && ['globalThis', 'global', 'window', 'self'].includes(target)) return 'global fetch';
    if (member === 'argv' && isProcessReference(node.expression)) {
      return 'process.argv';
    }
    if (member === 'sendBeacon' && target === 'navigator') return 'navigator.sendBeacon';
    if (member === 'cookie' && target === 'document') return 'document.cookie';
    if (member === 'localStorage' || member === 'sessionStorage' || member === 'indexedDB') {
      if (['globalThis', 'global', 'window', 'self'].includes(target)) return `global ${member}`;
    }
  }
  if (ts.isIdentifier(node)) {
    if (['XMLHttpRequest', 'WebSocket', 'EventSource'].includes(node.text)) return node.text;
    if (['fetch', 'localStorage', 'sessionStorage', 'indexedDB'].includes(node.text)) return node.text;
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isIdentifier(callee) && callee.text === 'fetch') return 'fetch()';
  }
  return null;
}

// Module/contracts runtime boundary: environment reads, network globals, storage.
function findForbiddenRuntimeAccess(relToRoot, sourceFile) {
  const violations = [];
  const visit = node => {
    const hit = isForbiddenRuntimePattern(node);
    if (hit) {
      violations.push(`${relToRoot}:${lineOf(sourceFile, node)}: forbidden runtime access "${hit}"`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

function lineCount(source) {
  if (source.length === 0) return 0;
  return source.split('\n').length - (source.endsWith('\n') ? 1 : 0);
}

function isExecutableStatement(statement) {
  return ts.isVariableStatement(statement) || ts.isExpressionStatement(statement) || ts.isIfStatement(statement) ||
    ts.isDoStatement(statement) || ts.isWhileStatement(statement) || ts.isForStatement(statement) ||
    ts.isForInStatement(statement) || ts.isForOfStatement(statement) || ts.isWithStatement(statement) ||
    ts.isSwitchStatement(statement) || ts.isTryStatement(statement) || ts.isReturnStatement(statement) ||
    ts.isThrowStatement(statement) || ts.isBreakStatement(statement) || ts.isContinueStatement(statement) ||
    ts.isDebuggerStatement(statement) || ts.isLabeledStatement(statement);
}

// MAN-206: aggregate executable statements across the whole file in one AST pass so
// container boundaries cannot split a packed line. Aggregation stays within one execution
// context: function bodies, loop bodies, and mutually exclusive branches (if/else,
// try/catch/finally, switch cases) are separate contexts, because a deferred callback or a
// not-taken branch does not execute alongside the enclosing line. Anonymous sibling/nested
// blocks and class static blocks share their parent context, which is what closes the
// nested-Block bypass. A comma expression contributes one statement per comma (`a(), b()` is
// 2, `a(), b(), c()` is 3). A variable statement contributes one per declarator, but only
// once the line already carries another executable unit: a lone idiomatic multi-declarator
// (`let a = 0, b = 0, c = 0;`) is one statement, not a packed line. Method declarations
// themselves stay out of scope (P2); their bodies are still audited as function contexts.
const PACKED_FUNCTION_SCOPES = new Set([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression,
  ts.SyntaxKind.ArrowFunction,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.Constructor,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
]);

function findPackedExecutableStatements(relToRoot, sourceFile) {
  const packed = [];
  const contexts = [];
  const lineOfNode = node => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
  const addStatement = (context, node) => {
    const line = lineOfNode(node);
    if (ts.isVariableStatement(node)) {
      const declarationsOnLine = node.declarationList.declarations
        .filter(declaration => lineOfNode(declaration) === line).length;
      context.push({ line, extra: Math.max(0, declarationsOnLine - 1) });
    } else {
      context.push({ line, extra: 0 });
    }
  };
  function visitBranch(branch) {
    if (!branch) return;
    const context = [];
    contexts.push(context);
    visit(branch, context);
  }
  function visit(node, context) {
    if (isExecutableStatement(node)) addStatement(context, node);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.CommaToken) {
      context.push({ line: lineOfNode(node), extra: 0 });
    }
    if (PACKED_FUNCTION_SCOPES.has(node.kind)) {
      const inner = [];
      contexts.push(inner);
      ts.forEachChild(node, child => visit(child, inner));
      return;
    }
    if (ts.isIfStatement(node)) {
      visit(node.expression, context);
      visitBranch(node.thenStatement);
      visitBranch(node.elseStatement);
      return;
    }
    if (ts.isTryStatement(node)) {
      visitBranch(node.tryBlock);
      if (node.catchClause) visitBranch(node.catchClause.block);
      visitBranch(node.finallyBlock);
      return;
    }
    if (ts.isSwitchStatement(node)) {
      visit(node.expression, context);
      for (const clause of node.caseBlock.clauses) visitBranch(clause);
      return;
    }
    if (
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isWithStatement(node)
    ) {
      ts.forEachChild(node, child => {
        if (child === node.statement) visitBranch(child);
        else visit(child, context);
      });
      return;
    }
    if (ts.isLabeledStatement(node)) {
      visitBranch(node.statement);
      return;
    }
    ts.forEachChild(node, child => visit(child, context));
  }
  const root = [];
  contexts.push(root);
  visit(sourceFile, root);

  for (const context of contexts) {
    const byLine = new Map();
    for (const entry of context) {
      const bucket = byLine.get(entry.line) ?? { units: 0, extra: 0 };
      bucket.units += 1;
      bucket.extra += entry.extra;
      byLine.set(entry.line, bucket);
    }
    for (const [line, bucket] of byLine) {
      const count = bucket.units + (bucket.units > 1 ? bucket.extra : 0);
      if (count >= 3) packed.push(`${relToRoot}:${line + 1}: ${count} executable statements share one line`);
    }
  }
  return packed;
}

// MAN-174 P3 / MAN-237: raw HTML injection is gated to audited presentation paths.
// Detect JSX attributes, object-literal props (literal, shorthand, or computed names),
// property reads, and element-access reads named dangerouslySetInnerHTML.
const DANGEROUS_HTML_PROP = 'dangerouslySetInnerHTML';

function isDangerousHtmlName(node) {
  if (ts.isIdentifier(node)) return node.text === DANGEROUS_HTML_PROP;
  return literalText(node) === DANGEROUS_HTML_PROP;
}

function findDangerousHtml(relToRoot, sourceFile) {
  const hits = [];
  const report = node => hits.push(`${relToRoot}:${lineOf(sourceFile, node)}: ${DANGEROUS_HTML_PROP}`);
  const visit = node => {
    if (ts.isJsxAttribute(node)) {
      if (node.name.getText(sourceFile) === DANGEROUS_HTML_PROP) report(node);
    } else if (ts.isPropertyAssignment(node)) {
      if (!ts.isComputedPropertyName(node.name) && isDangerousHtmlName(node.name)) report(node);
    } else if (ts.isShorthandPropertyAssignment(node)) {
      if (node.name.text === DANGEROUS_HTML_PROP) report(node);
    } else if (ts.isComputedPropertyName(node)) {
      if (isDangerousHtmlName(node.expression)) report(node);
    } else if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === DANGEROUS_HTML_PROP) report(node);
    } else if (ts.isElementAccessExpression(node)) {
      if (isDangerousHtmlName(node.argumentExpression)) report(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return hits;
}

// ADR-0037 zero-allowlist milestone: no production file is exempted from text-level HTML sink checks.
const HTML_SINK_WRITE_PATTERN =
  /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment)\b/g;

function findHtmlSinkWrites(relToRoot, source) {
  const normalized = normalizeRel(relToRoot);
  const hits = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    for (const match of lines[i].matchAll(HTML_SINK_WRITE_PATTERN)) {
      hits.push(`${normalized}:${i + 1}: raw HTML sink write "${match[0]}"`);
    }
  }
  return hits;
}

function collectExportTargets(value, out) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) collectExportTargets(child, out);
  }
}

// A five-construct export key is canonical only when `..` cannot climb out of its own
// construct directory. Returns the construct directory and whether the key stays inside it.
function constructExportKeyInfo(exportKey) {
  const prefix = MODULE_FIVE_CONSTRUCT_EXPORT_PREFIXES.find(candidate => exportKey.startsWith(candidate));
  if (!prefix) return null;
  const expectedDir = prefix.slice(2, -1);
  return {
    expectedDir,
    keyStaysInside: path.posix.normalize(exportKey).startsWith(`${expectedDir}/`),
  };
}

// MAN-218 is a prohibition, independent of whether the five-construct export is real.
// Decode before normalizing so an encoded separator or traversal cannot hide the target.
function constructPath(value) {
  const raw = value.split(/[?#]/, 1)[0].replaceAll('\\', '/');
  try {
    return decodeURIComponent(raw).replaceAll('\\', '/');
  } catch {
    return raw;
  }
}

function privateConstruct(value) {
  const subpath = value.replace(/^modules\/[^/]+\//, '');
  return /^(?:(?:commands|derivers)(?:\/|$)|(?:facts|slots)\/[^/]+\/.)/i.test(path.posix.normalize(subpath))
    || /(?:^|\/)(?:commands|derivers)\//i.test(subpath);
}

function moduleTarget(file, specifier, modulePackageNames) {
  const spec = constructPath(specifier);
  const name = packageNameOf(spec);
  const dir = modulePackageNames.get(name) ?? /^@mangekyo\/module-(.+)$/.exec(name)?.[1];
  if (dir) return path.posix.normalize(`modules/${dir}/${subpathOf(spec, name)}`);
  const target = spec.startsWith('.') ? path.posix.join(path.posix.dirname(file), spec) : spec;
  const installed = target.match(/(?:^|\/)@mangekyo\/module-([^/]+\/.*)$/)?.[1];
  const resolved = installed ? `modules/${installed}` : target.match(/(?:^|\/)(modules\/[^/]+\/.*)$/)?.[1];
  return resolved && path.posix.normalize(resolved);
}

function aliasTargets(spec, aliases) {
  const targets = [];
  for (const [pattern, value] of Object.entries(aliases ?? {})) {
    const [prefix, suffix] = pattern.split('*');
    if (suffix === undefined ? pattern !== spec : !spec.startsWith(prefix) || !spec.endsWith(suffix)) continue;
    const match = spec.slice(prefix.length, spec.length - (suffix?.length ?? 0));
    const mapped = [];
    collectExportTargets(value, mapped);
    for (const target of mapped) targets.push(target.replaceAll('*', match));
  }
  return targets;
}

function checkConstructExports(name, field, violations) {
  if (!field) return;
  const entries = Object.keys(field).some(key => key.startsWith('.')) ? Object.entries(field) : [['.', field]];
  for (const [key, value] of entries) {
    const targets = [];
    collectExportTargets(value, targets);
    if ([key, ...targets].some(item => {
      const rel = constructPath(item);
      return privateConstruct(rel) || path.posix.normalize(rel).split('/')[0].includes('*');
    })) {
      violations.push(`modules/${name}/package.json: private construct export "${key}" -> ${JSON.stringify(value)}`);
    }
  }
}

const isPlus = node => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

function foldString(raw, resolve, unknown = null) {
  const node = unwrapRuntimeExpression(raw);
  if (isPlus(node)) {
    const left = foldString(node.left, resolve, unknown);
    const right = foldString(node.right, resolve, unknown);
    return left === null || right === null ? null : left + right;
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const value = foldString(span.expression, resolve, unknown);
      if (value === null) return null;
      text += value + span.literal.text;
    }
    return text;
  }
  return literalText(node) ?? resolve?.(node) ?? unknown;
}

function staticKey(node) {
  if (ts.isComputedPropertyName(node)) return staticKey(node.expression);
  return ts.isIdentifier(node) ? node.text : foldString(node);
}

// Inspect the constructed value, never the spelling of the variable holding it.
// The host also has command arrays and deriver filters, neither is a module registry.
function checkLoadedModuleConstruction(file, source, violations) {
  const aliases = new Set(['LoadedModule']);
  const isModule = type => type && ts.isTypeReferenceNode(type)
    && aliases.has(ts.isQualifiedName(type.typeName) ? type.typeName.right.text : type.typeName.text);
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const item of bindings.elements) {
          if (item.propertyName?.text === 'LoadedModule') aliases.add(item.name.text);
        }
      }
    }
    if (ts.isTypeAliasDeclaration(statement) && isModule(statement.type)) aliases.add(statement.name.text);
  }
  const visit = node => {
    if (ts.isObjectLiteralExpression(node)) {
      const fields = new Set();
      let registry = false;
      let spread = false;
      for (const prop of node.properties) {
        if (ts.isSpreadAssignment(prop)) {
          if (!ts.isConditionalExpression(unwrapRuntimeExpression(prop.expression))) spread = true;
          continue;
        }
        const key = staticKey(prop.name);
        fields.add(key);
        if ((key === 'commands' || key === 'derivers') && ts.isPropertyAssignment(prop)) {
          const value = unwrapRuntimeExpression(prop.initializer);
          if (ts.isNewExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === 'Map') {
            registry = true;
          }
        }
      }
      const command = fields.has('commands');
      const deriver = fields.has('derivers');
      const call = node.parent;
      const assigning = ts.isCallExpression(call) && runtimeMemberName(call.expression) === 'assign'
        && call.arguments.length > 1;
      const shape = (command || deriver) && (assigning || spread || (command && deriver)
        || fields.has('definition') || fields.has('facts') || fields.has('slots'));
      let current = node;
      while (current.parent && unwrapRuntimeExpression(current.parent) === node) {
        current = current.parent;
        if (isModule(current.type)) registry = true;
      }
      if (shape || registry || isModule(current.parent.type)) {
        violations.push(`${file}:${lineOf(source, node)}: hand-built LoadedModule; use the loaded module`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

// The loader enumerates only top-level .ts files. Existing shared writes retain
// their stronger per-function proof in addition to the general ownership rule.
const SHARED_COMMAND_WRITES = new Set([
  'modules/content/commands/knowledge-edge/writes.ts',
  'modules/content/commands/knowledge-entity/writes.ts',
  'modules/content/commands/question/writes.ts',
  'modules/content/commands/textbook/writes.ts',
]);
const LOADED_CONSTRUCTS = new Map([
  ['facts', 'defineFact'],
  ['slots', 'defineSlot'],
  ['commands', 'defineCommand'],
  ['derivers', 'defineDeriver'],
]);

const PRIVATE_IMPLEMENTATION = /^modules\/[^/]+\/(?:commands|derivers|facts|slots)\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.ts$/;

function canImportPrivate(file, target, test) {
  const [group, owner, section] = file.split('/');
  const [, domain, construct, , implementation] = target.split('/');
  if (group !== 'modules' || owner !== domain) return false;
  if (test || section === construct) return true;
  return implementation && (construct === 'facts' || construct === 'slots'
    || (construct === 'derivers' && section === 'views'));
}

function defaultExport(node) {
  return node.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)
    || ((ts.isExportSpecifier(node) || ts.isNamespaceExport(node)) && node.name.text === 'default');
}

function checkModuleLocation(file, source, violations) {
  const parts = file.split('/');
  const section = parts[2];
  const top = parts.length === 4 && file.endsWith('.ts');
  const loader = top ? LOADED_CONSTRUCTS.get(section) : undefined;
  const ordinary = parts.length === 4 && (loader || section === 'views' || section === 'blocks');
  const helper = PRIVATE_IMPLEMENTATION.test(file) && !isTestFilePath(file);
  // Keep the existing test scaffold classification outside the constructs.
  // Production edges to these files are checked separately below.
  const scaffold = isTestFilePath(file) && !MODULE_FIVE_CONSTRUCT_EXPORT_PREFIXES.includes(`./${section}/`);
  if (parts.length > 3 && !ordinary && !helper && !scaffold) {
    violations.push(`${file}: source outside top-level module constructs or private implementation layout`);
  }

  // Inspect the original imported name, including aliases, property access and
  // namespace destructuring. A factory in a helper escapes the loader's index.
  const expected = parts.length === 3 && section === 'module.ts' ? 'defineModule' : loader;
  const hidden = node => {
    if (ts.isTypeNode(node) || (ts.isImportDeclaration(node) && pureImport(node))) return;
    if (helper && (ts.isExportAssignment(node) || defaultExport(node))) return node;
    const name = ts.isIdentifier(node) || (ts.isStringLiteral(node) && ts.isImportSpecifier(node.parent)) ? node.text
      : ts.isElementAccessExpression(node) ? staticKey(node.argumentExpression) : null;
    if (name && name !== expected && /^define(?:Command|Deriver|Fact|Slot|Module)$/.test(name)) return node;
    return ts.forEachChild(node, hidden);
  };
  const hit = hidden(source);
  if (hit) violations.push(`${file}:${lineOf(source, hit)}: misplaced module declaration outside its loader entry`);
  if (helper) checkLoadedModuleConstruction(file, source, violations);
}

function privateImportBindings(source, targets) {
  const bindings = new Map();
  for (const statement of source.statements) {
    if (ts.isTypeAliasDeclaration(statement) && ts.isImportTypeNode(statement.type)) {
      const target = targets.get(importTypeSpecifierText(statement.type));
      if (target) bindings.set(statement, { target, name: '*' });
    }
    if (!ts.isImportDeclaration(statement)) continue;
    const target = targets.get(statement.moduleSpecifier.text);
    const clause = statement.importClause;
    if (!target || !clause) continue;
    if (clause.name) bindings.set(clause, { target, name: 'default' });
    const named = clause.namedBindings;
    if (!named) continue;
    if (ts.isNamespaceImport(named)) bindings.set(named, { target, name: '*' });
    else for (const item of named.elements) {
      bindings.set(item, { target, name: (item.propertyName ?? item.name).text });
    }
  }
  return bindings;
}

function resolvedExpression(expression, checker) {
  let node = unwrapRuntimeExpression(expression);
  const seen = new Set();
  while (ts.isIdentifier(node) && !seen.has(node)) {
    seen.add(node);
    const decl = checker.getSymbolAtLocation(node)?.declarations?.[0];
    if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) break;
    if (!(decl.parent.flags & ts.NodeFlags.Const)) break;
    node = unwrapRuntimeExpression(decl.initializer);
  }
  return node;
}

// MAN-679. Protect the entire SDK (including readAttemptRefs), and follow references
// from model-facing functions in files that also implement unrelated workflows.
const authorizedBoundaries = new Map([
  ['core/outbound-read', true],
  ['knowledge/authoring', true],
  ['knowledge/discussion-history', true],
  ['companion/original-answer', true],
  ['companion/learning-sdk', true],
  ['research/research-shared', ['recheckFactBasis', 'runBudgetedFacultyEffect']],
  ['research/playbook-lift-runner', ['collectDistillSources']],
]);
const rawBodyReaders = new Set([
  'createCommandReadContext', 'createAuthorizedFactReader', 'snapshotFactReaders', 'guardAccess',
  'purposeReader', 'factReader', 'teachingRead', 'storageRead', 'busFactReader', 'readLiveFact', 'listLiveFacts',
  'readCommandsLog', 'readCurrentFactValues', 'readFactCollection', 'readFactCommandBirth',
  'readFactRevHistory', 'readValueRevisions', 'openFactWith', 'readFact', 'readSlot', 'readRange',
  'readTurnStreamEvents', 'searchFactsLexical', 'readEffectiveSlotVersion',
  'listLiveFactRows', 'readFactsWithRevs', 'listActiveFactsByTypes', 'listCurrentSlotFacts', 'readSlotDerivations',
  'readCurrentSlotOutcome', 'readCurrentValueDerivations', 'readEffectiveDerivation', 'parseLiveFacts',
]);
const directWriters = new Set(['applyFactWrites', 'applyFactWritesNextTick', 'queryOne', 'queryRows']);
const authMethods = new Set(['fact', 'slot', 'range']);
const revisionKinds = new Set(['set_purpose', 'correct', 'restore', 'revise', 'retract']);

function referenceSymbol(node, checker) {
  if (ts.isShorthandPropertyAssignment(node.parent)) return checker.getShorthandAssignmentValueSymbol(node.parent);
  if (ts.isExportSpecifier(node.parent)) return checker.getExportSpecifierLocalTargetSymbol(node.parent);
  return checker.getSymbolAtLocation(node);
}

function guardedDeclarations(source, boundary, checker) {
  const guarded = new Set();
  if (!Array.isArray(boundary)) return guarded;
  const assignments = new Map();
  function index(node) {
    if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node) || ts.isExportSpecifier(node)) &&
        node.name && boundary.includes(staticKey(node.name))) guarded.add(node);
    if (ts.isBinaryExpression(node) && ts.isAssignmentOperator(node.operatorToken.kind)) {
      const record = target => {
        if (ts.isIdentifier(target)) {
          const symbol = referenceSymbol(target, checker);
          if (!symbol) return;
          if (!assignments.has(symbol)) assignments.set(symbol, []);
          assignments.get(symbol).push(node);
        } else ts.forEachChild(target, record);
      };
      record(node.left);
    }
    ts.forEachChild(node, index);
  }
  index(source);
  const seen = new Set();
  function follow(node) {
    if (seen.has(node) || ts.isTypeNode(node)) return;
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const symbol = referenceSymbol(node, checker);
      for (let decl of symbol?.declarations ?? []) {
        if (decl.getSourceFile() !== source) continue;
        while (ts.isBindingElement(decl)) decl = decl.parent.parent;
        if (ts.isFunctionLike(decl) || ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl) ||
            ts.isClassDeclaration(decl) || ts.isPropertyDeclaration(decl)) {
          guarded.add(decl);
        }
      }
      for (const assignment of assignments.get(symbol) ?? []) guarded.add(assignment);
    }
    ts.forEachChild(node, follow);
  }
  // Set iteration includes newly discovered helpers. Cycles are visited just once.
  for (const decl of guarded) follow(decl);
  return guarded;
}

function unsafeAuthReadAndGrantWrites(root, authoritySources) {
  const sources = [...authoritySources];
  const hits = [], sqlHits = [];
  if (!sources.length) return { hits, sqlHits };
  const unitName = file => file.slice('runtime/host/'.length, file.lastIndexOf('.'));
  const paths = {
    '@mangekyo/kernel': ['kernel/src/index.ts'],
    '@mangekyo/kernel/host-api': ['kernel/src/host-api.ts'],
  };
  const program = ts.createProgram(sources.map(([, s]) => s.fileName), {
    noEmit: true, types: [], allowJs: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext,
    baseUrl: root, paths, allowImportingTsExtensions: true,
    noLib: !sources.some(([file]) => authorizedBoundaries.has(unitName(file))),
  });
  const checker = program.getTypeChecker();
  const brandFile = path.join(root, 'kernel/src/declarations/types.ts');
  const brandedType = type => type?.getProperties().some(property =>
    property.declarations?.some(d => d.getSourceFile().fileName === brandFile &&
      ts.isPropertySignature(d) && ts.isComputedPropertyName(d.name) && staticKey(d.name) === 'authorizedReadBrand'));
  const branded = node => brandedType(checker.getTypeAtLocation(node));
  // Receivers need their own brand. Forgery checks must also see brands nested in a value.
  function containsBrand(type, seen = new Set()) {
    if (!type || seen.has(type)) return false;
    seen.add(type);
    const contains = child => containsBrand(child, seen);
    if (type.aliasTypeArguments?.some(contains)) return true;
    if (type.isUnionOrIntersection()) return type.types.some(contains);
    if (!(type.flags & ts.TypeFlags.Object)) return false;
    if (brandedType(type)) return true;
    if (type.objectFlags & ts.ObjectFlags.Reference && checker.getTypeArguments(type).some(contains)) return true;
    return type.getProperties().some(property => contains(checker.getTypeOfSymbol(property))) ||
      checker.getIndexInfosOfType(type).some(index => contains(index.type));
  }
  function unbrandedInput(node) {
    if (!containsBrand(checker.getContextualType(node))) return false;
    const actual = checker.getTypeAtLocation(node);
    return Boolean(actual.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) || !containsBrand(actual);
  }
  const referenceName = target => {
    if (ts.isElementAccessExpression(target)) return staticKey(resolvedExpression(target.argumentExpression, checker));
    if (ts.isPropertyAccessExpression(target)) return target.name.text;
    if (!ts.isIdentifier(target)) return;
    const symbol = referenceSymbol(target, checker);
    const decl = symbol?.declarations?.[0];
    if (decl && (ts.isImportSpecifier(decl) || ts.isBindingElement(decl))) {
      const actual = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol).name : undefined;
      return actual && actual !== 'unknown' ? actual : staticKey(decl.propertyName ?? decl.name);
    }
    return target.text;
  };
  const nameOf = node => referenceName(resolvedExpression(node, checker));
  const busFile = path.join(root, 'packages/contracts/pipeline.ts');
  function busReceiver(node) {
    const receiver = resolvedExpression(node, checker);
    if (ts.isCallExpression(receiver) && nameOf(receiver.expression) === 'createBusScope') return true;
    // Reassignment from any can preserve an inferred PipelineBus type while replacing the receiver.
    if (ts.isIdentifier(receiver)) {
      const decl = referenceSymbol(receiver, checker)?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl) && !(decl.parent.flags & ts.NodeFlags.Const)) return false;
    }
    return checker.getTypeAtLocation(receiver).getProperty('query')?.declarations?.some(decl =>
      decl.getSourceFile().fileName === busFile && decl.parent.parent.name?.text === 'PipelineBus') === true;
  }
  function couldBeMethod(node) {
    const type = checker.getTypeAtLocation(node);
    return Boolean(type.flags & ts.TypeFlags.Any) || type.getCallSignatures().length > 0;
  }
  for (const [file, original] of sources) {
    const source = program.getSourceFile(original.fileName);
    const host = file.startsWith('runtime/host/');
    const unit = host ? unitName(file) : undefined;
    const boundary = authorizedBoundaries.get(unit);
    const protectedNodes = guardedDeclarations(source, boundary, checker);
    const fail = (node, why) => hits.push(`${file}:${lineOf(source, node)}: unsafeAuthReadAndGrantWrites: ${why}`);
    const visit = (node, guarded) => {
      if (!host && !ts.isCallExpression(node)) {
        ts.forEachChild(node, child => visit(child, false));
        return;
      }
      guarded ||= protectedNodes.has(node);
      const binding = ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent);
      const identifier = ts.isIdentifier(node) && (ts.isShorthandPropertyAssignment(node.parent) ||
        (ts.isInExpressionContext(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)));
      if (binding || identifier || ts.isAccessExpression(node)) {
        const name = binding ? staticKey(node.propertyName ?? node.name) : referenceName(node);
        if (directWriters.has(name)) fail(node, 'direct storage write or SQL outside the command boundary');
        const modelFactory = name === 'openAuthorizedRead' &&
          !['core/outbound-read', 'companion/original-answer'].includes(unit);
        if (guarded && (rawBodyReaders.has(name) || modelFactory)) {
          fail(node, `${name} bypasses AuthorizedReadContext`);
        }
        const member = ts.isAccessExpression(node);
        const called = member && ts.isCallExpression(node.parent) && node.parent.expression === node;
        if ((binding || member) && !called && (authMethods.has(name) || ['insert', 'query', 'read'].includes(name)) &&
            couldBeMethod(binding ? node.name : node)) {
          const input = member ? node.expression : node.parent;
          if (name === 'insert' || name === 'query') {
            fail(node, 'raw storage method reference outside the command boundary');
          }
          if (guarded && (name === 'read' || (authMethods.has(name) && !branded(input)))) {
            fail(node, `${name} requires an AuthorizedReadContext receiver`);
          }
        }
      }
      if (ts.isObjectLiteralExpression(node)) {
        if (ts.isAssignmentTarget(node)) {
          for (const property of node.properties) {
            if (!property.name) continue;
            const name = staticKey(property.name);
            if (directWriters.has(name) || name === 'insert' || name === 'query') {
              fail(property, 'raw storage method extracted by assignment');
            }
            if (guarded && (authMethods.has(name) || rawBodyReaders.has(name) || name === 'read')) {
              fail(property, `${name} extracted by assignment without an authorized receiver`);
            }
          }
        }
        const kind = node.properties.find(p => ts.isPropertyAssignment(p) && staticKey(p.name) === 'kind');
        if (kind && revisionKinds.has(literalText(resolvedExpression(kind.initializer, checker)))) {
          fail(kind, 'fact revisions and grants must be emitted by a module command');
        }
      }
      if (ts.isCallExpression(node)) {
        let callee = resolvedExpression(node.expression, checker);
        if (['bind', 'call', 'apply'].includes(nameOf(callee)) && callee.expression) {
          callee = resolvedExpression(callee.expression, checker);
        }
        const name = nameOf(callee);
        const first = node.arguments[0];
        const target = first && literalText(resolvedExpression(first, checker));
        const legacySlot = (unit === 'companion/sessions' && target === 'slot_state') ||
          (unit === 'research/retention' && ['slot_state', 'derivations'].includes(target));
        const busQuery = name === 'query' && callee.expression &&
          busReceiver(callee.expression) && hasBusFilter(node);
        if (name === 'query' && !busQuery) sqlHits.push(`${file}:${lineOf(source, node)}`);
        if (host && ((name === 'insert' && !legacySlot) || (name === 'query' && !busQuery))) {
          fail(node, 'direct storage write or SQL outside the command boundary');
        }
        if (guarded && name === 'read') fail(node, 'read bypasses AuthorizedReadContext');
        if (guarded && authMethods.has(name)) {
          const binding = ts.isIdentifier(callee) && checker.getSymbolAtLocation(callee)?.valueDeclaration;
          // Destructured methods were checked at the binding site.
          if (!(binding && ts.isBindingElement(binding)) && (!callee.expression || !branded(callee.expression))) {
            fail(node, `${name} requires an AuthorizedReadContext receiver`);
          }
        }
      }
      if (guarded && ts.isTypeReferenceNode(node) && ['ReadContext', 'FactReader'].includes(staticKey(node.typeName))) {
        fail(node, 'unbranded input reader');
      }
      if (guarded && (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
          node.typeArguments?.some(arg => containsBrand(checker.getTypeFromTypeNode(arg)))) {
        fail(node, 'explicit authorization brand in generic arguments');
      }
      if (guarded && (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
          !(ts.isTypeReferenceNode(node.type) && node.type.typeName.text === 'const') &&
          containsBrand(checker.getTypeFromTypeNode(node.type))) {
        fail(node, 'open a context instead of asserting an authorization brand');
      } else if (guarded && ts.isExpression(node) && !ts.isAsExpression(node.parent) &&
          !ts.isTypeAssertionExpression(node.parent) && unbrandedInput(node)) {
        fail(node, 'unbranded value supplied as an AuthorizedReadContext');
      }
      ts.forEachChild(node, child => visit(child, guarded));
    };
    visit(source, boundary === true);
  }
  return { hits, sqlHits };
}

function kernelNamespace(expression, checker) {
  if (!expression) return false;
  const base = resolvedExpression(expression, checker);
  const decl = ts.isIdentifier(base) && checker.getSymbolAtLocation(base)?.declarations?.[0];
  return decl && ts.isNamespaceImport(decl) && decl.parent.parent.moduleSpecifier.text === KERNEL_PACKAGE;
}

function factoryName(expression, checker) {
  const callee = resolvedExpression(expression, checker);
  if (ts.isIdentifier(callee)) {
    const decl = checker.getSymbolAtLocation(callee)?.declarations?.[0];
    if (!decl) return callee.text;
    if (ts.isImportSpecifier(decl) && decl.parent.parent.parent.moduleSpecifier.text === KERNEL_PACKAGE
      && !decl.isTypeOnly && !decl.parent.parent.isTypeOnly) return (decl.propertyName ?? decl.name).text;
    if (ts.isBindingElement(decl) && kernelNamespace(decl.parent.parent.initializer, checker)) {
      return staticKey(decl.propertyName ?? decl.name);
    }
  } else if (kernelNamespace(callee.expression, checker)) {
    if (ts.isElementAccessExpression(callee)) return staticKey(resolvedExpression(callee.argumentExpression, checker));
    return runtimeMemberName(callee);
  }
}

function declarationRoot(file, source, checker, required, violations) {
  const section = file.split('/')[2];
  const expected = LOADED_CONSTRUCTS.get(section);
  if (!expected) return;
  const entries = source.statements.filter(ts.isExportAssignment);
  const calls = [];
  let otherDefault = false;
  const find = node => {
    if (defaultExport(node)) otherDefault = true;
    if (ts.isCallExpression(node) && factoryName(node.expression, checker) === expected) calls.push(node);
    ts.forEachChild(node, find);
  };
  find(source);
  const entry = entries[0];
  if (calls.length === 1 && entries.length === 1 && !otherDefault && !entry.isExportEquals
    && resolvedExpression(entry.expression, checker) === calls[0]) return calls[0];
  if (required || calls.length || entries.length || otherDefault) {
    violations.push(`${file}: expected a single default ${expected} declaration in its loader entry`);
  }
}

function hasImplementation(fn) {
  if (!ts.isFunctionLike(fn) || !fn.body) return false;
  const meaningful = node => node && !(ts.isIdentifier(node) && node.text === 'undefined')
    && !ts.isVoidExpression(node) && !ts.isEmptyStatement(node);
  return ts.isBlock(fn.body)
    ? fn.body.statements.some(statement => meaningful(ts.isReturnStatement(statement) ? statement.expression : statement))
    : meaningful(unwrapRuntimeExpression(fn.body));
}

// Only an invocation or a transformation can expose a result from a private
// import. Track identity through local aliases, namespace access and containers.
function forwardsPrivate(node, bindings, checker, seen = new Set()) {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  const follows = child => forwardsPrivate(child, bindings, checker, seen);
  if (bindings.has(node)) return true;
  if (ts.isIdentifier(node) || ts.isShorthandPropertyAssignment(node) || ts.isExportSpecifier(node)) {
    const symbol = ts.isExportSpecifier(node) ? checker.getExportSpecifierLocalTargetSymbol(node)
      : ts.isIdentifier(node) ? checker.getSymbolAtLocation(node) : checker.getShorthandAssignmentValueSymbol(node);
    return symbol?.declarations?.some(follows);
  }
  if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) return follows(node.initializer);
  if (ts.isBindingElement(node)) return follows(node.parent.parent);
  if (ts.isObjectLiteralExpression(node)) return node.properties.some(follows);
  if (ts.isArrayLiteralExpression(node)) return node.elements.some(follows);
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
    || ts.isSpreadAssignment(node) || ts.isSpreadElement(node)) {
    const base = resolvedExpression(node.expression, checker);
    if (ts.isObjectLiteralExpression(base) || ts.isArrayLiteralExpression(base)) return follows(base);
    // Reading a field or merging a record projects data. A namespace exposes the module itself.
    return ts.isIdentifier(base) && checker.getSymbolAtLocation(base)?.declarations
      ?.some(decl => ts.isNamespaceImport(decl) && bindings.has(decl));
  }
  if (ts.isExportAssignment(node)) return follows(node.expression);
  if (ts.isCallExpression(node) && runtimeMemberName(node.expression) === 'bind') return follows(node.expression.expression);
  if (ts.isConditionalExpression(node)) return follows(node.whenTrue) || follows(node.whenFalse);
  if (ts.isTypeAliasDeclaration(node) && ts.isTypeReferenceNode(node.type)) return follows(node.type.typeName);
  if (ts.isTypeAliasDeclaration(node) && ts.isTypeQueryNode(node.type)) return follows(node.type.exprName);
  if (ts.isQualifiedName(node)) return follows(node.left);
  if (ts.isFunctionLike(node) && node.body) {
    const returnsPrivate = child => {
      if (ts.isFunctionLike(child)) return false;
      if (ts.isReturnStatement(child)) return follows(child.expression);
      return ts.forEachChild(child, returnsPrivate);
    };
    return ts.isBlock(node.body) ? returnsPrivate(node.body) : follows(node.body);
  }
  return follows(unwrapRuntimeExpression(node));
}

function exportedDeclarations(source) {
  const roots = [];
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (!statement.moduleSpecifier && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        roots.push(...statement.exportClause.elements);
      }
    } else if (ts.isExportAssignment(statement) || statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isVariableStatement(statement)) roots.push(...statement.declarationList.declarations);
      else roots.push(statement);
    }
  }
  return roots;
}

function hasExecutionContext(node, checker, seen = new Set()) {
  if (seen.has(node)) return false;
  seen.add(node);
  if (ts.isIdentifier(node)) {
    const decl = checker.getSymbolAtLocation(node)?.declarations?.[0];
    const name = decl && ts.isImportSpecifier(decl) ? (decl.propertyName ?? decl.name).text : node.text;
    if (/^(?:GatherContext|CommandContext|ReadContext|FactWrite|DeriverDefinition)$/.test(name)) return true;
    if (decl && ts.isTypeAliasDeclaration(decl)) return hasExecutionContext(decl.type, checker, seen);
  }
  return ts.forEachChild(node, child => hasExecutionContext(child, checker, seen));
}

const isValueReference = node => ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);

// Index local implementations by declaration identity, including local export
// aliases. A forwarded value cannot stand in for a shared implementation.
function privateExports(file, source, checker, violations) {
  const local = new Map();
  const names = new Map();
  const hiddenFactory = node => {
    if (ts.isElementAccessExpression(node) && kernelNamespace(node.expression, checker)) {
      const member = resolvedExpression(node.argumentExpression, checker);
      const name = staticKey(member);
      if (!name || ts.isIdentifier(member) || /^define(?:Command|Deriver|Fact|Slot|Module)$/.test(name)) return node;
    }
    return ts.forEachChild(node, hiddenFactory);
  };
  const factory = hiddenFactory(source);
  if (factory) violations.push(`${file}:${lineOf(source, factory)}: hidden module declaration in private implementation`);
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (pureExport(statement)) continue;
      if (statement.moduleSpecifier) {
        violations.push(`${file}:${lineOf(source, statement)}: private implementation may not re-export values`);
      } else for (const item of statement.exportClause.elements) {
        if (!item.isTypeOnly) names.set(item.name.text, (item.propertyName ?? item.name).text);
      }
      continue;
    }
    const exported = statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
    const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations : [statement];
    for (const decl of declarations) {
      const fn = ts.isFunctionDeclaration(decl) ? decl : decl.initializer && unwrapRuntimeExpression(decl.initializer);
      if (!fn || !decl.name || !ts.isIdentifier(decl.name)) continue;
      const name = decl.name.text;
      if (hasImplementation(fn)) local.set(name, decl);
      else if (!isValueReference(fn)) {
        if (exported && ts.isFunctionLike(fn) && fn.body) {
          violations.push(`${file}:${lineOf(source, decl)}: empty private implementation "${name}"`);
        }
        continue;
      }
      if (exported) names.set(name, ts.isIdentifier(fn) ? fn.text : name);
    }
  }
  const values = new Map();
  for (const [name, original] of names) {
    const decl = local.get(original);
    if (!decl) {
      violations.push(`${file}: private implementation may not re-export "${name}"`);
      continue;
    }
    values.set(name, decl);
  }
  if (!values.size) violations.push(`${file}: private implementation has no exported function for production consumers`);
  return values;
}

function checkPrivateImplementations(candidates, violations) {
  if (!candidates.size) return;
  // Bind only loaders, implementations and their importers. No package resolution, ambient
  // types or global project build is needed for lexical identity and shadowing.
  const files = [...candidates.values()].map(item => item.filename);
  const program = ts.createProgram(files, { noResolve: true, noLib: true, types: [], allowJs: true, noEmit: true });
  const checker = program.getTypeChecker();
  const imports = new Map();
  const roots = [];
  const helpers = new Map();
  const consumers = new Map();
  const deriverSources = new Map();
  const callbacks = new Set();
  for (const [file, { filename, targets }] of candidates) {
    const source = program.getSourceFile(filename);
    const bindings = privateImportBindings(source, targets);
    const [, owner, section] = file.split('/');
    const exports = exportedDeclarations(source);
    if (bindings.size) {
      for (const node of exports) {
        if (forwardsPrivate(node, bindings, checker)) {
          violations.push(`${file}:${lineOf(source, node)}: may not forward a private construct`);
        }
      }
    }
    for (const [decl, binding] of bindings) {
      if (ts.isTypeAliasDeclaration(decl) || decl.isTypeOnly || ts.findAncestor(decl, n => ts.isImportClause(n) && n.isTypeOnly)) continue;
      imports.set(decl, binding);
    }
    if (PRIVATE_IMPLEMENTATION.test(file)) {
      const values = privateExports(file, source, checker, violations);
      for (const [name, decl] of values) consumers.set(decl, { file, name, count: 0 });
      helpers.set(file, values);
      if (section === 'derivers') deriverSources.set(source, file);
      continue;
    }
    // A real module and every private consumer require the loader default.
    // Isolated export-map fixtures have no module entry or registration calls.
    const entry = candidates.get(`modules/${owner}/module.ts`);
    const loaded = entry && program.getSourceFile(entry.filename).statements.some(ts.isExportAssignment);
    const declaration = declarationRoot(file, source, checker, loaded || targets.size, violations);
    if (!bindings.size) continue;
    const nodes = declaration ? [declaration] : [];
    if (['views', 'blocks', 'facts', 'slots'].includes(section)) {
      for (const node of exports) {
        if (ts.isExportSpecifier(node)) {
          if (node.isTypeOnly || node.parent.parent.isTypeOnly) continue;
          nodes.push(...(checker.getExportSpecifierLocalTargetSymbol(node)?.declarations ?? []));
        } else if (!ts.isTypeAliasDeclaration(node) && !ts.isInterfaceDeclaration(node)) nodes.push(node);
      }
    }
    roots.push({ file, section, nodes });
  }

  const namespaceValue = (object, name) => {
    if (!object || !name) return;
    const target = resolvedExpression(object, checker);
    if (!ts.isIdentifier(target)) return;
    const binding = imports.get(checker.getSymbolAtLocation(target)?.declarations?.[0]);
    if (binding?.name === '*') return helpers.get(binding.target)?.get(name);
  };
  const references = node => {
    const symbol = ts.isShorthandPropertyAssignment(node) ? checker.getShorthandAssignmentValueSymbol(node)
      : checker.getSymbolAtLocation(node);
    const values = [];
    if (node.parent.expression === node) {
      const member = namespaceValue(node, runtimeMemberName(node.parent));
      if (member) values.push(member);
    }
    for (const decl of symbol?.declarations ?? []) {
      if (ts.isFunctionDeclaration(decl) || ts.isVariableDeclaration(decl)) values.push(decl);
      if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
        const member = namespaceValue(decl.parent.parent.initializer, (decl.propertyName ?? decl.name).text);
        if (member) values.push(member);
      }
      const binding = imports.get(decl);
      if (!binding || binding.name === '*') continue;
      const value = helpers.get(binding.target)?.get(binding.name);
      if (value) values.push(value);
    }
    return values;
  };

  // A context-free function used directly as the gather/derive callback is
  // still execution logic. Follow its binding, not the name chosen by a view.
  for (const { section, nodes } of roots) {
    if (section !== 'derivers' || !nodes.length) continue;
    const definition = nodes[0].arguments[0];
    if (!definition) continue;
    const options = resolvedExpression(definition, checker);
    if (!ts.isObjectLiteralExpression(options)) continue;
    for (const prop of options.properties) {
      if (!prop.name || !['gather', 'derive'].includes(staticKey(prop.name))) continue;
      const value = ts.isPropertyAssignment(prop) ? resolvedExpression(prop.initializer, checker) : prop;
      const ref = ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value) ? value.expression : value;
      for (const decl of references(ref)) {
        callbacks.add(decl);
        if (ts.isVariableDeclaration(decl) && decl.initializer) {
          const target = resolvedExpression(decl.initializer, checker);
          if (isValueReference(target)) for (const binding of references(target)) callbacks.add(binding);
        }
      }
    }
  }

  // Start at loader defaults or exported projections and follow only bindings
  // reached from those roots. A cycle cannot make itself live.
  const seen = new Set();
  const restricted = new Set();
  const visit = node => {
    if (seen.has(node) || ts.isVoidExpression(node) || ts.isExportDeclaration(node)) return;
    const deriver = deriverSources.get(node.getSourceFile());
    if (ts.isTypeNode(node)) {
      if (deriver && hasExecutionContext(node, checker)) restricted.add(deriver);
      return;
    }
    seen.add(node);
    if (deriver && (callbacks.has(node) || /^(?:gather|derive|execute)$/.test(consumers.get(node)?.name)
      || (runtimeMemberName(node) === 'read' && /^(ctx|context)$/.test(node.expression.text)))) restricted.add(deriver);
    if (ts.isBlock(node)) {
      for (const statement of node.statements) {
        if (!ts.isFunctionDeclaration(statement)) visit(statement);
        if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) break;
      }
      return;
    }
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
      const test = unwrapRuntimeExpression(ts.isIfStatement(node) ? node.expression : node.condition);
      if (test.kind === ts.SyntaxKind.TrueKeyword || test.kind === ts.SyntaxKind.FalseKeyword) {
        const yes = test.kind === ts.SyntaxKind.TrueKeyword;
        const branch = ts.isIfStatement(node) ? (yes ? node.thenStatement : node.elseStatement)
          : (yes ? node.whenTrue : node.whenFalse);
        if (branch) visit(branch);
        return;
      }
    }
    if (ts.isBinaryExpression(node)) {
      const left = unwrapRuntimeExpression(node.left).kind;
      if (left === ts.SyntaxKind.FalseKeyword && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return;
      if (left === ts.SyntaxKind.TrueKeyword && node.operatorToken.kind === ts.SyntaxKind.BarBarToken) return;
    }
    if (ts.isExpressionStatement(node) && isValueReference(unwrapRuntimeExpression(node.expression))) return;
    if (ts.isIdentifier(node) || ts.isShorthandPropertyAssignment(node)) {
      for (const value of references(node)) visit(value);
      return;
    }
    ts.forEachChild(node, child => {
      // Follow nested functions and aliases only when their bindings are used.
      if (ts.isFunctionDeclaration(child)) return;
      if (ts.isVariableDeclaration(child) && child.initializer) {
        const value = unwrapRuntimeExpression(child.initializer);
        if (ts.isFunctionLike(value) || isValueReference(value)) return;
      }
      visit(child);
    });
  };
  const reached = new Set();
  for (const { file, section, nodes } of roots) {
    seen.clear();
    restricted.clear();
    for (const root of nodes) visit(root);
    if (section === 'views') {
      for (const target of restricted) {
        violations.push(`${file}: private construct ${target} contains deriver execution logic`);
      }
    }
    for (const node of seen) {
      const usage = consumers.get(node);
      if (!usage) continue;
      if (section === 'commands') usage.count++;
      reached.add(usage.file);
    }
  }
  for (const [file, values] of helpers) {
    if (!SHARED_COMMAND_WRITES.has(file) && values.size && !reached.has(file)) {
      violations.push(`${file}: private implementation has no production value consumer`);
    }
  }
  for (const { file, name, count } of consumers.values()) {
    if (SHARED_COMMAND_WRITES.has(file) && count < 2) {
      violations.push(`${file}: "${name}" has ${count} production command consumer(s), expected at least 2`);
    }
  }
}

async function scanFakeModuleExports(moduleDirs, violations) {
  const hits = [];
  for (const { dir, name } of moduleDirs) {
    const manifest = await readPackageManifest(dir);
    const exportsField = manifest?.exports;
    checkConstructExports(name, exportsField, violations);
    if (manifest && exportsField?.['.'] !== './module.ts' && await fileExists(path.join(dir, 'module.ts'))) {
      violations.push(`modules/${name}/package.json: module package must export "." as "./module.ts"`);
    }
    checkExplicitExports(name, exportsField, violations);
    if (!exportsField || typeof exportsField !== 'object') continue;
    const files = (await listSourceFiles(dir, dir, isBudgetSourceFile)).map(file => './' + normalizeRel(path.relative(dir, file)));
    for (const [exportKey, exportVal] of Object.entries(exportsField)) {
      const targets = [];
      collectExportTargets(exportVal, targets);
      // MAN-206: the root entry point must not hide the package's public surface in tests.
      if (exportKey === '.') {
        if (targets.some(target => isTestSupportTarget(target))) {
          hits.push(`modules/${name}/package.json: export "." -> ${JSON.stringify(exportVal)} points at test support`);
        }
        continue;
      }
      const info = constructExportKeyInfo(exportKey);
      if (!info) continue;
      const valid = info.keyStaysInside && targets.length > 0 && targets.every(target => (
        target.startsWith('./') && path.posix.normalize(target).startsWith(`${info.expectedDir}/`) &&
        !isTestSupportTarget(target) && files.some(file => {
          if (!target.includes('*')) return target === file;
          const [before, after, extra] = target.split('*');
          return extra === undefined && file.startsWith(before) && file.endsWith(after) && file.length > before.length + after.length;
        })
      ));
      if (!valid) {
        hits.push(`modules/${name}/package.json: export "${exportKey}" -> ${JSON.stringify(exportVal)}`);
      }
    }
  }
  return hits;
}

async function scanModuleRootSubpathExports(moduleDirs) {
  const hits = [];
  for (const { dir, name } of moduleDirs) {
    const pkgPath = path.join(dir, 'package.json');
    let manifest;
    try {
      manifest = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
    } catch {
      continue;
    }
    const exportsField = manifest?.exports;
    if (!exportsField || typeof exportsField !== 'object') continue;
    for (const exportKey of Object.keys(exportsField)) {
      if (exportKey === '.') continue;
      if (constructExportKeyInfo(exportKey)?.keyStaysInside) continue;
      hits.push(`modules/${name}/package.json: non-five-construct export "${exportKey}"`);
    }
  }
  return hits;
}

function packageEntryPoint(manifest) {
  const root = manifest?.exports?.['.'];
  if (typeof root === 'string') return root;
  if (root && typeof root === 'object') {
    for (const key of ['import', 'default', 'require', 'module']) {
      if (typeof root[key] === 'string') return root[key];
    }
  }
  return null;
}

// moduleRootFiles (MAN-176): production source files sitting at a module's depth-1 root
// instead of the five constructs. Package entries (manifest "." target, module.ts/index.*)
// and test/fixture/generated files are not debt; everything else is counted per module.
async function scanModuleRootFiles(moduleDirs) {
  const filesByModule = {};
  for (const { dir, name } of moduleDirs) {
    let manifest;
    try {
      manifest = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
    } catch {
      manifest = null;
    }
    const entryPoint = packageEntryPoint(manifest);
    const entryRel = typeof entryPoint === 'string' ? normalizeRel(entryPoint).replace(/^\.\//, '') : null;
    const files = [];
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (MODULE_ENTRY_FILENAMES.has(entry.name) || entry.name === entryRel) continue;
      const relToRoot = normalizeRel(path.join('modules', name, entry.name));
      if (isSourceFile(relToRoot)) files.push(relToRoot);
    }
    filesByModule[name] = files.sort();
  }
  return filesByModule;
}

const WEB_TRANSPORT_API = 'surfaces/web/src/api.ts';
const WEB_TRANSPORT_GLOBALS = new Set(['globalThis', 'window', 'self', 'global']);
const WEB_TRANSPORT_NAMES = new Set(['fetch', 'XMLHttpRequest', 'EventSource', 'sendBeacon', 'WebSocket']);
// Each approved source line can be used once. See ADR-0034.
const WEB_TRANSPORT_ALLOWED_LINES = [
  'const response = await fetch(input, init);',
  'return new EventSource(mountQuery(`/api${sessionPath(id)}/events${q}`, known));',
  'const xhr = new XMLHttpRequest();',
];

function unwrapWebTransportExpression(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) {
    node = node.expression;
  }
  return node;
}

function webTransportMember(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return literalText(node.argumentExpression);
  return null;
}

function isWebTransportGlobal(node) {
  const receiver = unwrapWebTransportExpression(node);
  return ts.isIdentifier(receiver) && WEB_TRANSPORT_GLOBALS.has(receiver.text);
}

function isWebNavigator(node) {
  const receiver = unwrapWebTransportExpression(node);
  if (ts.isIdentifier(receiver)) return receiver.text === 'navigator';
  return (ts.isPropertyAccessExpression(receiver) || ts.isElementAccessExpression(receiver))
    && webTransportMember(receiver) === 'navigator' && isWebTransportGlobal(receiver.expression);
}

function webTransportName(expression) {
  const node = unwrapWebTransportExpression(expression);
  if (ts.isIdentifier(node)) return WEB_TRANSPORT_NAMES.has(node.text) ? node.text : null;
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return null;
  const member = webTransportMember(node);
  if (member === 'call' || member === 'apply' || member === 'bind') return webTransportName(node.expression);
  if (member === 'sendBeacon' && isWebNavigator(node.expression)) return member;
  return WEB_TRANSPORT_NAMES.has(member) && isWebTransportGlobal(node.expression) ? member : null;
}

function reportWebTransportBinding(node, report) {
  const transport = webTransportName(node.initializer);
  if (transport) report(node, transport, true);
  if (!ts.isObjectBindingPattern(node.name)) return;
  const fromGlobal = isWebTransportGlobal(node.initializer);
  const fromNavigator = isWebNavigator(node.initializer);
  for (const element of node.name.elements) {
    const property = element.propertyName ?? element.name;
    const member = ts.isIdentifier(property) ? property.text : literalText(property);
    if ((fromGlobal && WEB_TRANSPORT_NAMES.has(member)) || (fromNavigator && member === 'sendBeacon')) {
      report(element, member, true);
    }
  }
}

function findWebTransportCalls(relToRoot, sourceFile) {
  const rawFetch = [];
  const alternatives = [];
  if (!relToRoot.startsWith('surfaces/web/src/')) return { rawFetch, alternatives };
  const allowed = new Set(relToRoot === WEB_TRANSPORT_API ? WEB_TRANSPORT_ALLOWED_LINES : []);
  const lines = allowed.size > 0 ? sourceFile.text.split(/\r?\n/) : [];

  const report = (node, transport, alias = false) => {
    const line = lineOf(sourceFile, node);
    if (!alias && allowed.delete(lines[line - 1]?.trim())) return;
    const hits = transport === 'fetch' && !alias ? rawFetch : alternatives;
    const use = alias ? `alias for ${transport}` : `direct ${transport}()`;
    hits.push(`${relToRoot}:${line}: ${use}; use an approved transport in ${WEB_TRANSPORT_API}`);
  };
  const inspect = node => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const transport = webTransportName(node.expression);
      if (transport) report(node, transport);
      return;
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      reportWebTransportBinding(node, report);
      return;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const transport = webTransportName(node.right);
      if (transport) report(node, transport, true);
    }
  };
  const visit = node => {
    inspect(node);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { rawFetch, alternatives };
}

// MAN-183: runtime/host/package.json exposes its own subpaths ("./core/*" ... "./companion/*").
// A self-package import like "@mangekyo/runtime-host/core/x" is a bare specifier but still targets
// an internal host file, so the layer DAG must resolve it exactly like "./core/x". Exact package
// name matching keeps external "@mangekyo/runtime-*" packages out of this DAG.
function resolveRuntimeHostSelfSpecifier(specifier) {
  if (specifier !== RUNTIME_HOST_PACKAGE && !specifier.startsWith(`${RUNTIME_HOST_PACKAGE}/`)) return null;
  const subpath = specifier === RUNTIME_HOST_PACKAGE ? '' : specifier.slice(RUNTIME_HOST_PACKAGE.length + 1);
  if (subpath === '' || subpath === 'server') return 'runtime/host/server.ts';
  const layer = subpath.split('/')[0];
  if (!(layer in RUNTIME_HOST_LAYER_RANK) || subpath === layer) return null;
  const withExtension = /\.[cm]?[jt]sx?$/.test(subpath) ? subpath : `${subpath}.ts`;
  const resolved = path.posix.normalize(`runtime/host/${withExtension}`);
  return resolved.startsWith('runtime/host/') ? resolved : null;
}

// Nearest named function owner of a dynamic specifier; used only to pin the runtime host's
// single exempt plugin hook. Returns null when the specifier is not inside a named function.
function enclosingFunctionName(node) {
  let current = node.parent;
  while (current) {
    if (ts.isArrowFunction(current)) {
      const parent = current.parent;
      return ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : null;
    }
    if (ts.isFunctionDeclaration(current) || ts.isFunctionExpression(current)) return current.name?.text ?? null;
    if (ts.isMethodDeclaration(current) || ts.isConstructorDeclaration(current) || ts.isSourceFile(current)) return null;
    current = current.parent;
  }
  return null;
}

// MAN-174: runtime must stay statically analyzable. The one exception is
// runtime/host/server.ts's loadHostModule, which resolves operator-supplied plugin modules at
// boot; a second non-literal import inside that hook is not exempt.
function unexemptRuntimeDynamicUnknown(relToRoot, dynamicUnknownNodes) {
  let exempt = 0;
  let unexempt = 0;
  for (const node of dynamicUnknownNodes) {
    const allowed = relToRoot === RUNTIME_HOST_ROOT_FILE
      && exempt < RUNTIME_HOST_DYNAMIC_IMPORT_ALLOWANCE
      && enclosingFunctionName(node) === 'loadHostModule';
    if (allowed) exempt += 1;
    else unexempt += 1;
  }
  return unexempt;
}

// Scope: production source only. Test, fixture, and generated files are filtered out by
// isSourceFile before this runs and are explicitly exempt from the layer DAG: runtime/host tests
// legitimately import across layers to assemble scenarios, and counting them would require a
// separate test-layer ratchet with its own baseline. See docs/ARCHITECTURE.md §6.1 item 8.
// MAN-174: the host root (runtime/host/*.ts, depth 3) is not a layer, so it used to escape this
// DAG entirely. Only the explicit entry point may stay there; any other root file is rejected
// instead of being silently skipped.
function findRuntimeHostLayerViolations(relToRoot, filePath, rootDir, specifiers) {
  const srcParts = relToRoot.split('/');
  if (srcParts[0] !== 'runtime' || srcParts[1] !== 'host') return [];
  if (srcParts.length === 3) {
    if (relToRoot === RUNTIME_HOST_ROOT_FILE) return [];
    return [
      `${relToRoot}: runtime/host root file escapes the layer DAG; only ${RUNTIME_HOST_ROOT_FILE} may live at the host root (move orchestration into runtime/host/<layer>/)`,
    ];
  }
  if (srcParts.length < 4) return [];
  const srcLayer = srcParts[2];
  if (!(srcLayer in RUNTIME_HOST_LAYER_RANK)) return [];
  const srcRank = RUNTIME_HOST_LAYER_RANK[srcLayer];

  const hits = [];
  for (const spec of specifiers) {
    const selfTarget = resolveRuntimeHostSelfSpecifier(spec);
    let dstRel;
    if (selfTarget !== null) {
      dstRel = selfTarget;
    } else if (spec.startsWith('./') || spec.startsWith('../')) {
      dstRel = normalizeRel(path.relative(rootDir, path.resolve(path.dirname(filePath), spec)));
    } else {
      continue;
    }
    const dstParts = dstRel.split('/');
    if (dstParts[0] !== 'runtime' || dstParts[1] !== 'host' || dstParts.length < 4) continue;
    const dstLayer = dstParts[2];
    if (!(dstLayer in RUNTIME_HOST_LAYER_RANK) || dstLayer === srcLayer) continue;
    const dstRank = RUNTIME_HOST_LAYER_RANK[dstLayer];
    if (srcRank <= dstRank) {
      hits.push(`${relToRoot}: illegal runtime/host layer import "${srcLayer}" -> "${dstLayer}" ("${spec}")`);
    }
  }
  return hits;
}

// hostDeepInternalImports (ADR-0018): count one hit per literal import/export/require
// specifier that starts with "./" or "../" and resolves into modules/, executors/, or
// kernel/. Type-only imports and type-position import('x').T are counted too; relative paths
// are the debt even when the target file is otherwise public, because the package specifier is
// the only legal form. Bare package specifiers, imports inside runtime/host itself, non-literal
// dynamic specifiers, and test/fixture/generated files are out of scope. Callers pass only
// listSourceFiles() output, so the scan covers every SOURCE_EXTENSIONS file, not just `.ts`.
function findHostDeepInternalImports(relToRoot, filePath, rootDir, sourceFile) {
  const hits = [];
  const record = (node, specifier) => {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) return;
    const resolved = path.resolve(path.dirname(filePath), specifier);
    const relToTarget = normalizeRel(path.relative(rootDir, resolved));
    if (relToTarget.startsWith('..') || path.isAbsolute(relToTarget)) return;
    const tree = relToTarget.split('/')[0];
    if (!HOST_DEEP_IMPORT_TREES.includes(tree)) return;
    hits.push({
      tree,
      message: `${relToRoot}:${lineOf(sourceFile, node)}: deep relative import "${specifier}" into ${tree}/`,
    });
  };
  const visit = node => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier ? literalText(node.moduleSpecifier) : null;
      if (specifier !== null) record(node, specifier);
    } else if (ts.isImportTypeNode(node)) {
      const specifier = importTypeSpecifierText(node);
      if (specifier !== null) record(node, specifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const specifier = literalText(node.moduleReference.expression);
      if (specifier !== null) record(node, specifier);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const firstArg = node.arguments[0];
      const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
      if (isDynamicImport || isRequire) {
        const specifier = firstArg ? literalText(firstArg) : null;
        if (specifier !== null) record(node, specifier);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return hits;
}

function hasBusFilter(callNode) {
  const firstArg = callNode.arguments[0];
  if (!firstArg) return false;
  if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg) || ts.isTemplateExpression(firstArg)) {
    return false;
  }
  if (ts.isObjectLiteralExpression(firstArg)) {
    const hasSqlKey = firstArg.properties.some(prop => {
      if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) return false;
      const propName = ts.isIdentifier(prop.name) ? prop.name.text : literalText(prop.name);
      return propName === 'text' || propName === 'sql';
    });
    return !hasSqlKey;
  }
  return true;
}

function hasQueryCall(node) {
  if (ts.isCallExpression(node) && runtimeMemberName(node.expression) === 'query') return true;
  return ts.forEachChild(node, hasQueryCall);
}

// ADR-0051. These are schema owners, not a blanket exception for kernel code.
const schemaOwners = new Set([
  'schema', 'lifecycle', 'durable-jobs', 'agent-checkpoints', 'retrieval-index', 'retrieval-utilization',
  'projections/schema', 'work/todos',
].map(name => `kernel/src/${name}.ts`));

// Pin each exception to one declaration. A second cache in the same file is still a violation.
const existingCollections = new Map([
  // Cancellation, in-flight operations, process-local registries and transient audio.
  ['runtime/host/core/session-effects.ts', ['activeTurnControllers', 'cancelledTurnIds']],
  ['runtime/host/core/stream-kit.ts', ['subscriptions']], // Active SSE subscribers per notification bus.
  ['runtime/host/core/identity.ts', ['loadedModules']],
  ['runtime/host/classroom-workbook/rubric-recovery.ts', ['rejectedDigests']],
  ['runtime/host/core/tts-cache.ts', ['memory', 'knownCacheDirs']],
  ['runtime/host/companion/sessions.ts', ['titleInFlight', 'titleFailedAt']],
  ['runtime/host/knowledge/bus-assets.ts', ['byType']],
  ['runtime/host/research/playbook-lift-runner.ts', ['inFlight']],
  // Connector lifetimes, temporary file cleanup and executable metadata.
  ['executors/connectors/mcp-transport.ts', ['mcpCircuits']],
  ['executors/connectors/notion/oauth.ts', ['pendingMcp', 'pendingRest']],
  ['executors/document-extraction/anki.ts', ['stagingSweeps']],
  ['executors/document-extraction/original.ts', ['ephemeralSweeps']],
  ['executors/python-deriver/schema.ts', ['regexCache']],
  ['executors/agent-platform/tool-registry.ts', ['vectorCache']],
  ['executors/teaching/companion-receipts.ts', ['labels', 'prefixes']],
  ['executors/teaching/learning-tools.ts', ['workspaceDefinitionByName', 'PASSTHROUGH_CODES']],
  ['executors/teaching/teaching-skills.ts', ['skillById']],
  ['executors/teaching/skills/living-mine-skill.ts', ['allowedSlots']],
  ['executors/memory-engine/retrieval-graph.ts', ['kindSet', 'adjacencyCache']], // P5 retires adjacencyCache.
]);

const fsWrites = new Set([
  'writeFile', 'appendFile', 'open', 'createWriteStream', 'write', 'writev', 'rename', 'copyFile', 'cp',
  'truncate', 'ftruncate', 'mkdir', 'mkdtemp', 'unlink', 'rm', 'rmdir', 'link', 'symlink',
]);

// Only the existing audio path and cleanup operations, once each.
const existingWrites = new Map([
  ['runtime/host/knowledge/tts-route.ts', [
    'mkdir(cacheDir, { recursive: true, mode: 0o700 })',
    'writeFile(join(cacheDir, key), audio.bytes, { mode: 0o600 })',
  ]],
  ['runtime/host/core/tts-cache.ts', ['rm(dir, { recursive: true, force: true })']],
  ['runtime/host/core/settings.ts', ['rm(legacyFile, { force: true })']],
]);

// Bind the already parsed file on demand. Local declarations (including later function
// declarations) and shorthand values must respect shadowing without resolving dependencies.
function localDeclarations(source) {
  let checker;
  return node => {
    if (!checker) {
      const options = { noLib: true, noResolve: true, types: [], allowJs: true, noEmit: true };
      const host = ts.createCompilerHost(options);
      host.getSourceFile = name => name === source.fileName ? source : undefined;
      checker = ts.createProgram([source.fileName], options, host).getTypeChecker();
    }
    const symbol = ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : ts.isExportSpecifier(node.parent) ? checker.getExportSpecifierLocalTargetSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  };
}

function literalPropertyName(name) {
  return ts.isComputedPropertyName(name) ? foldString(name.expression) : staticKey(name);
}

function literalMember(base, key) {
  if (!base || key === null) return;
  if (Array.isArray(base)) {
    // An unknown spread leaves earlier indices intact.
    if (/^\d+$/.test(key) && !base.slice(0, Number(key)).some(ts.isSpreadElement)) return base[Number(key)];
    return;
  }
  if (ts.isArrayLiteralExpression(base) && /^\d+$/.test(key)) return base.elements[Number(key)];
  if (!ts.isObjectLiteralExpression(base)) return;
  const prop = base.properties.findLast(p => p.name && literalPropertyName(p.name) === String(key));
  if (prop && (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop))) {
    return prop.initializer ?? prop.name;
  }
}

function bindingKey(decl) {
  return ts.isArrayBindingPattern(decl.parent)
    ? decl.parent.elements.indexOf(decl) : literalPropertyName(decl.propertyName ?? decl.name);
}

function constantStrings(declaration) {
  const strings = new Map();
  const folding = new Set();
  function fold(node) {
    if (!node || Array.isArray(node) || folding.has(node)) return null;
    folding.add(node);
    const value = foldString(node, resolve);
    folding.delete(node);
    return value;
  }
  function binding(decl, seen) {
    if (!decl) return;
    if (ts.isVariableDeclaration(decl) && decl.initializer && (decl.parent.flags & ts.NodeFlags.Const)) {
      return literal(decl.initializer, seen);
    }
    if (ts.isBindingElement(decl) && !decl.dotDotDotToken) {
      const member = literalMember(binding(decl.parent.parent, seen), bindingKey(decl));
      if (member) return literal(member, seen);
    }
  }
  // Keep the element expressions until join or a member read needs their values.
  function elements(items, seen) {
    return items.flatMap(item => {
      if (!ts.isSpreadElement(item)) return item;
      const spread = literal(item.expression, new Set(seen));
      return Array.isArray(spread) ? spread : item;
    });
  }
  function literal(raw, seen = new Set()) {
    const node = unwrapRuntimeExpression(raw);
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isIdentifier(node)) return binding(declaration(node), seen);
    if (ts.isArrayLiteralExpression(node)) return elements(node.elements, seen);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : fold(node.argumentExpression);
      const member = literalMember(literal(node.expression, seen), key);
      if (member) return literal(member, seen);
      return;
    }
    if (ts.isCallExpression(node)) {
      const method = runtimeMemberName(node.expression);
      if (method === 'of') {
        const ctor = unwrapRuntimeExpression(node.expression.expression);
        if (ts.isIdentifier(ctor) && ctor.text === 'Array' && !declaration(ctor)) return elements(node.arguments, seen);
      }
      if (method === 'concat') {
        const base = literal(node.expression.expression, new Set(seen));
        if (!Array.isArray(base)) return node;
        return base.concat(elements(node.arguments, seen).flatMap(arg => {
          const value = literal(arg, new Set(seen));
          return Array.isArray(value) ? value : arg;
        }));
      }
    }
    return node;
  }
  function resolve(node) {
    if (ts.isNumericLiteral(node)) return node.text;
    if (ts.isIdentifier(node)) {
      const decl = declaration(node);
      if (decl && ts.isBindingElement(decl)) return fold(literal(node));
      if (!decl || !ts.isVariableDeclaration(decl)) return null;
      if (!strings.has(decl) && decl.initializer) {
        strings.set(decl, null); // Break cycles.
        strings.set(decl, fold(decl.initializer));
      }
      return strings.get(decl);
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      return fold(literal(node));
    }
    if (!ts.isCallExpression(node)) return null;
    const method = runtimeMemberName(node.expression);
    if (method === 'concat') {
      const parts = [node.expression.expression, ...node.arguments].map(fold);
      return parts.includes(null) ? null : parts.join('');
    }
    if (method === 'join') {
      const array = literal(node.expression.expression);
      if (!Array.isArray(array)) return null;
      const separator = node.arguments.length ? fold(node.arguments[0]) : ',';
      const parts = array.map(fold);
      return separator === null || parts.includes(null) ? null : parts.join(separator);
    }
    return null;
  }
  function update(node) {
    const kind = node.operatorToken.kind;
    if (kind !== ts.SyntaxKind.PlusEqualsToken && kind !== ts.SyntaxKind.EqualsToken) return;
    const left = unwrapRuntimeExpression(node.left);
    if (!ts.isIdentifier(left)) return;
    const decl = declaration(left);
    if (!decl || !ts.isVariableDeclaration(decl) || !(decl.parent.flags & ts.NodeFlags.Let)) return;
    const before = kind === ts.SyntaxKind.PlusEqualsToken ? fold(left) : '';
    const right = fold(node.right);
    const value = before === null || right === null ? null : before + right;
    strings.set(decl, value);
    if (kind !== ts.SyntaxKind.PlusEqualsToken || !before || !right) return;
    // A later append of the table name or column list does not create a second table.
    let complete = false;
    checkDdl(before, () => { complete = true; });
    if (!complete) return value;
  }
  return { resolve, update };
}

function mayOverwrite(raw, key) {
  const node = unwrapRuntimeExpression(raw);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return mayOverwrite(node.right, key);
  }
  if (ts.isConditionalExpression(node)) return mayOverwrite(node.whenTrue, key) || mayOverwrite(node.whenFalse, key);
  if (!ts.isObjectLiteralExpression(node)) return true;
  return node.properties.some(p => {
    if (ts.isSpreadAssignment(p)) return mayOverwrite(p.expression, key);
    const name = literalPropertyName(p.name);
    return name === null || name === key;
  });
}

function positiveLimit(raw, target) {
  let value = target(raw);
  if (value && ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.PlusToken) {
    value = target(value.operand);
  }
  // Keep runtime parameters distinct from the known unbounded JS numeric constants.
  if (typeof value === 'string') {
    return !['undefined', 'Infinity', 'NaN', 'POSITIVE_INFINITY', 'NEGATIVE_INFINITY'].includes(value);
  }
  if (!value || !ts.isNumericLiteral(value)) return false;
  const number = Number(value.text);
  return Number.isFinite(number) && number > 0;
}

function boundedFactRead(query, target) {
  const options = query && unwrapRuntimeExpression(query);
  if (!options || !ts.isObjectLiteralExpression(options)) return false;
  // The last possible writer wins, independently for each bound.
  return ['ids', 'limit'].some(key => {
    for (let i = options.properties.length - 1; i >= 0; i--) {
      const p = options.properties[i];
      if (ts.isSpreadAssignment(p)) {
        if (mayOverwrite(p.expression, key)) return false;
        continue;
      }
      const name = literalPropertyName(p.name);
      if (name === null) return false;
      if (name !== key) continue;
      if (!ts.isShorthandPropertyAssignment(p) && !ts.isPropertyAssignment(p)) return false;
      const value = p.initializer ?? p.name;
      return key === 'limit' ? positiveLimit(value, target) : target(value) !== 'undefined';
    }
    return false;
  });
}

// Keep allocation nodes as identities for mutation checks. Only API names cross
// import boundaries. An unknown fs property may be a writer.
function kagamiTargets(source, declaration, constant) {
  const fileApi = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);
  const aliases = new Map();
  const fsMember = name => name === 'promises' || name === 'default' ? 'node:fs' : 'fs.' + (name ?? '*');
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause) continue;
    const fs = fileApi.has(statement.moduleSpecifier.text);
    const { name, namedBindings } = statement.importClause;
    if (fs && name) aliases.set(statement.importClause, 'node:fs');
    if (!namedBindings) continue;
    if (ts.isNamespaceImport(namedBindings)) {
      if (fs) aliases.set(namedBindings, 'node:fs');
    } else for (const el of namedBindings.elements) {
      const key = (el.propertyName ?? el.name).text;
      aliases.set(el, fs ? fsMember(key) : key);
    }
  }
  function member(base, key, seen) {
    if (base === 'node:fs') return fsMember(key);
    const value = literalMember(base, key);
    return value ? target(value, seen) : key;
  }
  function target(raw, seen = new Set()) {
    const node = unwrapRuntimeExpression(raw);
    if (seen.has(node)) return null;
    seen.add(node);
    if (node.kind === ts.SyntaxKind.NullKeyword || ts.isVoidExpression(node)) return 'undefined';
    if (ts.isIdentifier(node)) {
      const decl = declaration(node);
      if (!decl || seen.has(decl)) return node.text;
      if (aliases.has(decl)) return aliases.get(decl);
      seen.add(decl);
      if (ts.isFunctionDeclaration(decl)) return decl;
      if (ts.isVariableDeclaration(decl) && decl.initializer) return target(decl.initializer, seen);
      if (ts.isBindingElement(decl) && decl.parent.parent.initializer) {
        const base = target(decl.parent.parent.initializer, seen);
        return member(base, bindingKey(decl), seen);
      }
      return node.text;
    }
    if (ts.isAwaitExpression(node)) return target(node.expression, seen);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      return fileApi.has(node.arguments[0]?.text) ? 'node:fs' : null;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text
        : ts.isNumericLiteral(node.argumentExpression) ? Number(node.argumentExpression.text)
        : foldString(node.argumentExpression, constant);
      return member(target(node.expression, seen), key, seen);
    }
    return node;
  }
  function assign(left, value) {
    if (ts.isArrayLiteralExpression(left)) {
      left.elements.forEach((item, i) => assign(item, member(value, i, new Set())));
      return;
    }
    if (!ts.isIdentifier(left)) return;
    const decl = declaration(left);
    if (decl) aliases.set(decl, value);
  }
  return { target, assign };
}

const collections = new Set(['Map', 'Set', 'WeakMap', 'WeakSet']);
const mutators = new Set([
  'set', 'add', 'delete', 'clear', 'push', 'pop', 'shift', 'unshift', 'splice', 'fill', 'sort', 'reverse', 'copyWithin',
]);
const objectWrites = new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf']);
const reflectWrites = new Set(['set', 'defineProperty', 'deleteProperty', 'setPrototypeOf']);
const containerAssignments = new Set([
  ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken,
]);
const logicalOperators = new Set([
  ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken,
]);

function writesFirstArgument(callee, method, target) {
  if (objectWrites.has(method) && target(callee.expression) === 'Object') return true;
  if (reflectWrites.has(method) && target(callee.expression) === 'Reflect') return true;
  if (method !== 'call' && method !== 'apply') return false;
  const fn = unwrapRuntimeExpression(callee.expression);
  if (!mutators.has(runtimeMemberName(fn))) return false;
  const owner = unwrapRuntimeExpression(fn.expression);
  return runtimeMemberName(owner) === 'prototype' && target(owner.expression) === 'Array';
}

function moduleVariable(decl) {
  return decl && ts.isVariableDeclaration(decl) && ts.isVariableStatement(decl.parent.parent)
    && ts.isSourceFile(decl.parent.parent.parent);
}

function literalContainer(node, target) {
  return ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)
    || (ts.isNewExpression(node) && ['Array', 'Object'].includes(target(node.expression)));
}

function writableEmptyLiteral(raw) {
  const literal = unwrapRuntimeExpression(raw);
  for (let node = raw; node !== literal; node = node.expression) {
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && ts.isConstTypeReference(node.type)) {
      return false;
    }
  }
  if (ts.isArrayLiteralExpression(literal)) return literal.elements.every(writableEmptyLiteral);
  return ts.isObjectLiteralExpression(literal) && literal.properties.every(prop =>
    ts.isPropertyAssignment(prop) && writableEmptyLiteral(prop.initializer));
}

function valueExport(node) {
  return ts.isExportSpecifier(node) && !node.isTypeOnly && !node.parent.parent.isTypeOnly;
}

function localAllocation(node) {
  return ts.findAncestor(node, n => {
    if (ts.isFunctionLike(n)) {
      let fn = n;
      while (ts.isParenthesizedExpression(fn.parent)) fn = fn.parent;
      return !(ts.isCallExpression(fn.parent) && fn.parent.expression === fn);
    }
    return ts.isPropertyDeclaration(n) && !n.modifiers?.some(m => m.kind === ts.SyntaxKind.StaticKeyword);
  });
}

function returnsContainer(call, target) {
  const callee = unwrapRuntimeExpression(call.expression);
  const fn = target(callee);
  if (fn === 'Array' || fn === 'Object') return true;
  if (callee.expression && (fn === 'create' || fn === 'fromEntries') && target(callee.expression) === 'Object') {
    return true;
  }
  if (callee.expression && (fn === 'of' || fn === 'from') && target(callee.expression) === 'Array') return true;
  if (!fn || !ts.isFunctionLike(fn) || !fn.body) return false;
  function container(expr) {
    const result = target(expr);
    if (!result) return false;
    if (literalContainer(result, target)) return true;
    // Only top-level IIFEs already have their collection checked as a module allocation.
    return ts.isNewExpression(result) && collections.has(target(result.expression))
      && (fn !== callee || localAllocation(result));
  }
  function returned(node) {
    if (ts.isFunctionLike(node)) return false;
    if (ts.isReturnStatement(node)) return node.expression && container(node.expression);
    return ts.forEachChild(node, returned);
  }
  return ts.isBlock(fn.body) ? returned(fn.body) : container(fn.body);
}

function apiName(value) {
  if (!value || !ts.isFunctionLike(value)) return value;
  return ts.isVariableDeclaration(value.parent) ? value.parent.name.text : value.name?.text;
}

const scanApi = name => typeof name === 'string'
  && (name === 'listLiveFactRows' || /^load\w*RecordFlowSnapshot$/.test(name));

function resolveApi(raw, target, consumed) {
  const path = new Set();
  const name = apiName(target(raw, path));
  // The final use owns the count. Do not count the same reference again at
  // every intermediate alias, or classify an alias of a bounded read as a scan.
  if (scanApi(name)) {
    for (const part of path) if (part !== raw) consumed.add(part);
  }
  return name;
}

function forwardedCall(node, target, consumed) {
  const callee = unwrapRuntimeExpression(node.expression);
  const method = runtimeMemberName(callee);
  const forwarded = method === 'call' || method === 'apply' || method === 'bind';
  const fn = forwarded ? callee.expression : callee;
  const name = resolveApi(fn, target, consumed);
  if (scanApi(name)) consumed.add(fn);
  let query = node.arguments[forwarded ? 2 : 1];
  if (method === 'apply') {
    const args = node.arguments[1] && unwrapRuntimeExpression(node.arguments[1]);
    query = args && ts.isArrayLiteralExpression(args) ? args.elements[1] : undefined;
  }
  return { name, query };
}

function scanReference(node, target, consumed) {
  if (valueExport(node)) {
    const original = node.propertyName ?? node.name;
    return node.parent.parent.moduleSpecifier ? original.text : resolveApi(original, target, consumed);
  }
  if (!isValueReference(node)) return;
  const parent = node.parent;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isBindingElement(parent)
    || (parent.name === node && !ts.isShorthandPropertyAssignment(parent))) return;
  if (!ts.findAncestor(node, ts.isTypeNode)) return resolveApi(node, target, consumed);
}

function sqlFragment(node, constant) {
  if (!ts.isStringLiteralLike(node) && !isPlus(node) && !ts.isTemplateExpression(node)
    && !(ts.isCallExpression(node) && ['concat', 'join'].includes(runtimeMemberName(node.expression)))) return null;
  let outer = node;
  while (unwrapRuntimeExpression(outer.parent) === node) outer = outer.parent;
  if (isPlus(outer.parent) || ts.isTemplateSpan(outer.parent)) return null;
  return foldString(node, constant, ' ');
}

function checkKagami(file, source, hits) {
  const host = file.startsWith('runtime/host/');
  const checkCache = host || file.startsWith('executors/');
  const checkSchema = !schemaOwners.has(file);
  if (!checkSchema && !checkCache) return;
  const caches = new Set(existingCollections.get(file));
  const writes = new Set(existingWrites.get(file));
  const declaration = localDeclarations(source);
  const { resolve: constant, update } = constantStrings(declaration);
  const { target, assign } = kagamiTargets(source, declaration, constant);
  let streamTransport = file === 'kernel/src/work/work-queries.ts';
  const mutated = new Set();
  const reassigned = new Set();
  const assignedCollections = new Set();
  const exposed = new Set();
  const pending = [];
  const references = new Map();
  const consumed = new Set();
  // Follow receivers as well as their values. Resolving c.items alone loses the owner c
  // when the field is a separate allocation or has not been initialized yet.
  function mutate(raw) {
    const path = new Set();
    mutated.add(target(raw, path));
    for (const part of path) mutated.add(part);
  }
  function recordAssignment(decl, raw) {
    const value = unwrapRuntimeExpression(raw);
    if (ts.isConditionalExpression(value)) {
      recordAssignment(decl, value.whenTrue);
      recordAssignment(decl, value.whenFalse);
    } else if (ts.isBinaryExpression(value) && logicalOperators.has(value.operatorToken.kind)) {
      recordAssignment(decl, value.left);
      recordAssignment(decl, value.right);
    } else if (ts.isNewExpression(value) && collections.has(target(value.expression))) {
      // Let the allocation check count this node once, even inside a function.
      assignedCollections.add(value);
    } else if (literalContainer(value, target) || (ts.isCallExpression(value) && returnsContainer(value, target))) {
      reassigned.add(decl);
    }
  }
  function signerCall(node) {
    return node && ts.isCallExpression(node) && node.expression.getText(source) === 'createCitationSigner';
  }
  function write(raw, value) {
    const left = unwrapRuntimeExpression(raw);
    if (ts.isArrayLiteralExpression(left)) {
      for (const item of left.elements) write(item);
    } else if (ts.isObjectLiteralExpression(left)) {
      for (const prop of left.properties) {
        if (ts.isPropertyAssignment(prop)) write(prop.initializer);
        else if (ts.isShorthandPropertyAssignment(prop)) write(prop.name);
        else if (ts.isSpreadAssignment(prop)) write(prop.expression);
      }
    } else if (ts.isSpreadElement(left)) {
      write(left.expression);
    } else if (ts.isBinaryExpression(left) && left.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      write(left.left);
    } else if (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) {
      mutate(left.expression);
    } else if (ts.isIdentifier(left)) {
      let decl = declaration(left);
      const init = decl?.initializer && unwrapRuntimeExpression(decl.initializer);
      // Startup can replace the citation signing service. Writes to its fields still count.
      const signer = file === 'runtime/host/core/settings.ts' && left.text === 'activeSigner' && signerCall(init);
      if (signer && signerCall(value)) return;
      if (init && !signer) mutated.add(init);
      while (decl && ts.isBindingElement(decl)) decl = decl.parent.parent;
      if (value && moduleVariable(decl)) recordAssignment(decl, value);
    }
  }
  function visit(node) {
    const report = (key, reason) => hits[key].push(`${file}:${lineOf(source, node)}: ${reason}`);
    let text = checkSchema && ((ts.isBinaryExpression(node) && update(node)) || sqlFragment(node, constant));
    if (text) {
      // Only the existing volatile stream table, once. New UNLOGGED tables must also use a schema owner.
      if (streamTransport && /^CREATE UNLOGGED TABLE IF NOT EXISTS studio_turn_stream \(/.test(text)) {
        streamTransport = false;
        text = text.slice('CREATE'.length);
      }
      checkDdl(text, reason => report('kagamiSingleSchemaOwnership', reason));
    }
    if (checkCache && ts.isNewExpression(node) && collections.has(target(node.expression))) {
      const arg = node.arguments?.[0] && unwrapRuntimeExpression(node.arguments[0]);
      const name = ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(source) : '';
      const assigned = assignedCollections.has(node);
      if (assigned || (!localAllocation(node) && !caches.delete(name))) {
        const flag = () => report('noAdHocDataCaches', 'module collection ' + node.expression.getText(source));
        if (!assigned && arg && ts.isArrayLiteralExpression(arg) && arg.elements.length) {
          pending.push(() => { if (mutated.has(node)) flag(); });
        } else flag();
      }
    }
    if (checkCache && moduleVariable(node)) {
      const init = node.initializer && unwrapRuntimeExpression(node.initializer);
      if (init && node.parent.parent.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
        exposed.add(target(init));
      }
      const candidate = init && (literalContainer(init, target) || ts.isCallExpression(init));
      if (candidate || !(node.parent.flags & ts.NodeFlags.Const)) {
        pending.push(() => {
          // Nonempty tables of metadata are legal until written. An exported empty
          // container can be populated by consumers without any local write.
          const writable = candidate && (mutated.has(init)
            || (exposed.has(init) && writableEmptyLiteral(node.initializer)));
          if (reassigned.has(node) || (writable && (!ts.isCallExpression(init) || returnsContainer(init, target)))) {
            report('noAdHocDataCaches', 'mutable module container ' + node.name.getText(source));
          }
        });
      }
    }
    if (checkCache && valueExport(node) && !node.parent.parent.moduleSpecifier) {
      exposed.add(target(node.propertyName ?? node.name));
    }
    if (checkCache && ts.isExportAssignment(node)) {
      exposed.add(target(node.expression));
      if (writableEmptyLiteral(node.expression)) report('noAdHocDataCaches', 'mutable default export');
    }
    if (checkCache && ts.isBinaryExpression(node)) {
      const { kind } = node.operatorToken;
      const left = unwrapRuntimeExpression(node.left);
      if (kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment) {
        write(left, containerAssignments.has(kind) ? node.right : undefined);
      }
      if (kind === ts.SyntaxKind.EqualsToken) assign(left, target(node.right));
    }
    if (checkCache && (ts.isForInStatement(node) || ts.isForOfStatement(node))) write(node.initializer);
    if (checkCache && ts.isDeleteExpression(node)) write(node.expression);
    if (checkCache && (ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node))
      && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      write(node.operand);
    }
    if (checkCache && ts.isCallExpression(node)) {
      const callee = unwrapRuntimeExpression(node.expression);
      const method = runtimeMemberName(callee);
      if (mutators.has(method)) mutate(callee.expression);
      if (node.arguments.length && writesFirstArgument(callee, method, target)) {
        mutate(node.arguments[0]);
      }
    }
    if (host && ts.isCallExpression(node)) {
      const { name, query } = forwardedCall(node, target, consumed);
      if (scanApi(name) && !(name === 'listLiveFactRows' && boundedFactRead(query, target))) {
        report('noBypassKagamiFullScan', name);
      }
      if (name === 'fs.*' || (typeof name === 'string' && name.startsWith('fs.')
        && fsWrites.has(name.slice(3).replace(/Sync$/, '')))) {
        const call = node.getText(source);
        if (!writes.delete(call)) report('noAdHocDataCaches', name);
      }
    }
    if (host && !consumed.has(node)) {
      const name = scanReference(node, target, consumed);
      if (scanApi(name)) references.set(node, () => report('noBypassKagamiFullScan', name));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  for (const [reference, flag] of references) if (!consumed.has(reference)) flag();
  for (const check of pending) check();
}

const tableKind = /(?:(?:global|local)\s+)?temp(?:orary)?|unlogged|foreign/;
const createObject = new RegExp(
  String.raw`\bcreate\s+(?:(?:(?:${tableKind.source})\s+)?table|materialized\s+view)\b`, 'gi',
);
const quotedSql = /\b[Ee]'(?:\\[^]|''|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|(\$(?:[A-Za-z_]\w*)?\$)[^]*?\1/;

function stripSqlComments(text) {
  if (!text.includes('--') && !text.includes('/*')) return text;
  // Quoted SQL (including procedural bodies) stays intact. Only nested comment
  // delimiters have meaning inside PostgreSQL block comments.
  const tokens = new RegExp(String.raw`${quotedSql.source}|--[^\r\n]*|/\*`, 'g');
  const delimiters = /\/\*|\*\//g;
  let start = 0;
  let sql = '';
  for (let token; (token = tokens.exec(text));) {
    if (!token[0].startsWith('--') && token[0] !== '/*') continue;
    sql += text.slice(start, token.index) + ' ';
    if (token[0] === '/*') {
      delimiters.lastIndex = tokens.lastIndex;
      let depth = 1;
      while (depth) {
        const part = delimiters.exec(text);
        if (!part) return sql;
        depth += part[0] === '/*' ? 1 : -1;
      }
      tokens.lastIndex = delimiters.lastIndex;
    }
    start = tokens.lastIndex;
  }
  return sql + text.slice(start);
}

function checkDdl(text, report) {
  const sql = stripSqlComments(text);
  for (const match of sql.matchAll(createObject)) report(match[0]);
  if (!/\binto\b/i.test(sql)) return;
  // INTO belongs to a SELECT list at the same nesting level. A SELECT in a
  // preceding CTE must not turn INSERT INTO in another CTE into a schema write.
  const unquoted = sql.replace(new RegExp(quotedSql.source, 'g'), 'quoted');
  const selecting = [false];
  for (const [token] of unquoted.toLowerCase().matchAll(/\b(?:select|from|insert|merge|into(?=\s+\w))\b|[();]/g)) {
    if (token === '(') selecting.push(false);
    else if (token === ')') {
      if (selecting.length > 1) selecting.pop();
    } else if (token === ';') selecting.splice(0, selecting.length, false);
    else {
      if (token === 'into' && selecting.at(-1)) report('SELECT INTO');
      selecting[selecting.length - 1] = token === 'select';
    }
  }
}

function findCoreDmlWrites(relToRoot, sourceFile) {
  const hits = [];
  const visit = node => {
    let text = null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      text = node.text;
    } else if (ts.isTemplateExpression(node)) {
      text = node.head.text + node.templateSpans.map(span => '${...}' + span.literal.text).join('');
    }
    if (text !== null) {
      for (const match of text.matchAll(CORE_DML_PATTERN)) {
        hits.push(`${relToRoot}:${lineOf(sourceFile, node)}: ${match[0]}`);
      }
      if (ts.isTemplateExpression(node)) {
        for (const span of node.templateSpans) visit(span.expression);
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return hits;
}

// Expand local fragments when composing a shape, not at every use of a named parameter.
function bagMembers(type, declarations, seen = new Set(), expand = false) {
  if (!type || seen.has(type)) return [];
  seen.add(type);
  if (ts.isTypeLiteralNode(type)) return type.members;
  if (ts.isInterfaceDeclaration(type)) {
    const bases = type.heritageClauses?.flatMap(clause => clause.types) ?? [];
    return [...type.members, ...bases.flatMap(base => bagMembers(declarations.get(base.expression.text), declarations, seen))];
  }
  if (ts.isTypeAliasDeclaration(type)) return bagMembers(type.type, declarations, seen, true);
  if (ts.isParenthesizedTypeNode(type)) return bagMembers(type.type, declarations, seen, expand);
  if (ts.isIntersectionTypeNode(type)) return type.types.flatMap(part => bagMembers(part, declarations, seen, true));
  if (ts.isTypeReferenceNode(type)) {
    if (['Readonly', 'Partial', 'Required'].includes(type.typeName.text)) {
      return bagMembers(type.typeArguments?.[0], declarations, seen, expand);
    }
    if (expand) return bagMembers(declarations.get(type.typeName.text), declarations, seen, true);
  }
  return [];
}

function isReadCapability(type, declarations, seen = new Set()) {
  if (!type || !ts.isTypeReferenceNode(type) || seen.has(type)) return false;
  seen.add(type);
  const name = type.typeName.text;
  if (['Pick', 'Omit', 'Readonly'].includes(name)) return isReadCapability(type.typeArguments?.[0], declarations, seen);
  return name === 'ReadContext' || isReadCapability(declarations.get(name)?.type, declarations, seen);
}

function callbackSlots(node, members, declarations) {
  const callbacks = new Map();
  for (const member of members) {
    const signature = ts.isMethodSignature(member) ? member :
      ts.isPropertySignature(member) && callbackSignature(member.type, declarations);
    if (!signature) continue;
    const { type, parameters } = signature;
    const asynchronous = type && ts.isTypeReferenceNode(type) && type.typeName.text === 'Promise';
    callbacks.set(member.name.getText(), {
      declaredHere: signature.pos >= node.pos && signature.end <= node.end,
      required: !member.questionToken,
      noInputs: !parameters.length,
      primitiveInputs: parameters.every(p => !p.type || ts.isToken(p.type)),
      asynchronous,
      returnsVoid: (asynchronous ? type.typeArguments?.[0] : type)?.kind === ts.SyntaxKind.VoidKeyword,
    });
  }
  return [...callbacks.values()];
}

function isServiceBag(slots, members, declarations) {
  if (slots.length < 2) return false;
  const required = slots.filter(s => s.required);
  // Keep the original three-callback rule for direct declarations. Expanding aliases can
  // also surface optional observers on a typed domain protocol; don't count those as services.
  if (slots.filter(s => s.declaredHere).length >= 3 || required.length >= 3) return true;
  const callbacksOnly = slots.length === members.length;
  if (required.length >= 2 && required.some(s => s.asynchronous)) {
    // A scoped reader carrying extra services, or a standalone reader and failure policy.
    if (members.some(m => isReadCapability(m.type, declarations))) return true;
    if (required.some(s => !s.asynchronous && s.primitiveInputs) && (callbacksOnly || required.every(s => s.primitiveInputs))) return true;
  }
  // Two ambient operations or a read/write pair. Keep plain domain getters and typed observers legal.
  const operations = slots.filter(s => s.asynchronous || s.noInputs || (s.required && s.returnsVoid));
  if (operations.length < 2) return false;
  if (operations.some(s => s.returnsVoid) && operations.some(s => s.asynchronous)) return true;
  return operations.every(s => s.primitiveInputs) && (callbacksOnly || operations.some(s => s.returnsVoid || s.asynchronous));
}

// A string-indexed any parameter can supply arbitrarily many callbacks without declaring a single one.
function untypedDictionary(type, declarations, seen = new Set()) {
  if (!type || seen.has(type)) return false;
  seen.add(type);
  if (ts.isParenthesizedTypeNode(type)) return untypedDictionary(type.type, declarations, seen);
  if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) {
    return type.types.some(part => untypedDictionary(part, declarations, seen));
  }
  if (ts.isTypeReferenceNode(type)) {
    const name = type.typeName.text;
    const [key, value] = type.typeArguments ?? [];
    if (name === 'Record') return key?.kind === ts.SyntaxKind.StringKeyword && value?.kind === ts.SyntaxKind.AnyKeyword;
    if (['Readonly', 'Required', 'Partial'].includes(name)) return untypedDictionary(key, declarations, seen);
    return untypedDictionary(declarations.get(name), declarations, seen);
  }
  if (ts.isTypeAliasDeclaration(type)) return untypedDictionary(type.type, declarations, seen);
  return bagMembers(type, declarations).some(m => ts.isIndexSignatureDeclaration(m) &&
    m.parameters[0]?.type?.kind === ts.SyntaxKind.StringKeyword && m.type?.kind === ts.SyntaxKind.AnyKeyword);
}

function findModulePortsBags(relToRoot, sourceFile) {
  const hits = [];
  const declarations = localTypeDeclarations(sourceFile);
  const visit = node => {
    const iface = ts.isInterfaceDeclaration(node);
    const inline = ts.isParameter(node);
    if (iface || ts.isTypeAliasDeclaration(node) || (inline && node.type)) {
      const name = inline ? '' : node.name.text;
      const type = iface ? node : node.type;
      if (inline && untypedDictionary(type, declarations)) {
        hits.push(`${relToRoot}:${lineOf(sourceFile, node)}: untyped parameter dictionary`);
        return;
      }
      // Different union alternatives never supply services to one another.
      for (const part of ts.isUnionTypeNode(type) ? type.types : [type]) {
        const members = bagMembers(part, declarations);
        const slots = callbackSlots(node, members, declarations);
        if (!/(?:Ports|Deps)$/.test(name) && !isServiceBag(slots, members, declarations)) continue;
        const label = inline ? 'inline parameter bag' : `${iface ? 'interface' : 'type'} ${name}`;
        hits.push(`${relToRoot}:${lineOf(sourceFile, node)}: ${label} (${slots.length} fns)`);
        break;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return hits;
}

const SERVICE_LOCATOR_NAMES = new Set(['registerStudioService', 'requireService', 'createExternalSourceGuard']);

// Match top-level mutable slots published through separate public functions, independent of naming.
function mutableServiceSlots(sourceFile) {
  const slots = new Map(), setters = new Map(), getters = new Map();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement) || statement.declarationList.flags & ts.NodeFlags.Const) continue;
    for (const decl of statement.declarationList.declarations)
      if (ts.isIdentifier(decl.name)) slots.set(decl.name.text, decl);
  }
  if (!slots.size) return [];
  for (const statement of sourceFile.statements) {
    if (!statement.modifiers?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword)) continue;
    const functions = ts.isFunctionDeclaration(statement) ? [[statement.name, statement]]
      : ts.isVariableStatement(statement) ? statement.declarationList.declarations.map(d => [d.name, d.initializer]) : [];
    for (const [name, fn] of functions) {
      if (!name || !ts.isIdentifier(name) || !fn || !ts.isFunctionLike(fn) || !fn.body) continue;
      const params = new Set(fn.parameters.filter(p => ts.isIdentifier(p.name)).map(p => p.name.text));
      const visit = node => {
        if (ts.isFunctionLike(node)) return;
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isIdentifier(node.left) && ts.isIdentifier(node.right) && params.has(node.right.text))
          setters.set(node.left.text, name.text);
        const returned = ts.isReturnStatement(node) ? node.expression : node === fn.body && ts.isArrowFunction(fn) ? node : null;
        if (returned && ts.isIdentifier(unwrapRuntimeExpression(returned))) getters.set(unwrapRuntimeExpression(returned).text, name.text);
        ts.forEachChild(node, visit);
      };
      visit(fn.body);
    }
  }
  return [...slots.keys()].filter(key => setters.has(key) && getters.has(key))
    .map(key => ({ key, setter: setters.get(key), getter: getters.get(key) }));
}

function findServiceLocatorCalls(relToRoot, sourceFile, providers) {
  const hits = [];
  const importAliases = new Map();
  const collectImportAliases = node => {
    if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
      const bindings = node.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const importedName = (element.propertyName ?? element.name).text;
          importAliases.set(element.name.text, importedName);
        }
      }
    }
    ts.forEachChild(node, collectImportAliases);
  };
  collectImportAliases(sourceFile);
  const visit = node => {
    if (ts.isCallExpression(node)) {
      let calleeName = null;
      if (ts.isIdentifier(node.expression)) {
        calleeName = importAliases.get(node.expression.text) ?? node.expression.text;
      } else if (ts.isPropertyAccessExpression(node.expression)) calleeName = node.expression.name.text;
      else if (ts.isElementAccessExpression(node.expression)) {
        calleeName = literalText(node.expression.argumentExpression);
      }
      const provider = providers.get(calleeName);
      // A frozen declaration alone does not install a provider. Reject every install
      // (even in the declaring module), every external lookup and the old DB factory.
      if (SERVICE_LOCATOR_NAMES.has(calleeName) || (provider && (provider.setter === calleeName || provider.file !== relToRoot))) {
        const detail = provider ? ` uses mutable service slot "${provider.key}"` : '';
        hits.push(`${relToRoot}:${lineOf(sourceFile, node)}: ${calleeName}()${detail}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return hits;
}

function legacyWebImportAllowed(relToRoot, specifier, typeOnly) {
  if (!typeOnly) return false;
  const key = `${relToRoot}|${specifier}`;
  const typeOnlyAllowed = new Set([
    'surfaces/web/src/bank-question.tsx|../../../modules/activity/views/assessment-values',
    'surfaces/web/src/bank-question.tsx|../../../modules/activity/views/workbook-values',
    'surfaces/web/src/retention-posttests.tsx|../../../modules/activity/views/workbook-values',
    'surfaces/web/src/retention-posttests.tsx|../../../modules/learner/views/retention',
    'surfaces/web/src/reading-drawer.tsx|../../../modules/activity/views/workbook-values',
    'surfaces/web/src/textbook/contract.ts|../../../../modules/content/views/textbook-page.ts',
    'surfaces/web/src/textbook/contract.ts|../../../../modules/content/views/textbook-edits.ts',
  ]);
  return typeOnlyAllowed.has(key);
}

function webBoundaryViolations(filePath, sourceFile, rootDir, contractsNames, presentationRuntimeNames) {
  const relToRoot = normalizeRel(path.relative(rootDir, filePath));
  const violations = [];
  const report = (node, message) => {
    violations.push(`${relToRoot}:${lineOf(sourceFile, node)}: ${message}`);
  };
  const webSafeKernelSubpaths = new Set(['presentation-contract', 'sse-parser']);
  const packageViolation = (node, specifier, typeOnly) => {
    const packageName = packageNameOf(specifier);
    if (contractsNames.has(packageName) || presentationRuntimeNames.has(packageName)) return;
    const subpath = subpathOf(specifier, KERNEL_PACKAGE);
    if (packageName === KERNEL_PACKAGE && !webSafeKernelSubpaths.has(subpath) && (!typeOnly || subpath !== '')) {
      report(node, `web may only use a pure type import/export from "${KERNEL_PACKAGE}" (or value imports from web-safe subpaths)`);
    }
    if (
      packageName.startsWith('@mangekyo/module-') ||
      packageName.startsWith('@mangekyo/executor-') ||
      packageName.startsWith('@mangekyo/runtime-')
    ) {
      report(node, `web must not depend directly on "${specifier}"`);
    }
  };
  const relativeViolation = (node, specifier, typeOnly) => {
    if (!specifier.startsWith('.')) return;
    const resolved = path.resolve(path.dirname(filePath), specifier);
    const relParts = normalizeRel(path.relative(rootDir, resolved)).split('/');
    if (relParts[0] === 'packages' && (relParts[1] === 'contracts' || relParts[1] === 'presentation-runtime')) return;
    if (
      ['kernel', 'modules', 'executors', 'runtime'].includes(relParts[0])
      && !legacyWebImportAllowed(relToRoot, specifier, typeOnly)
    ) {
      report(node, `web must not depend directly on "${specifier}"`);
    }
  };
  const visit = node => {
    if (ts.isImportDeclaration(node)) {
      const specifier = literalText(node.moduleSpecifier);
      if (specifier !== null) {
        const typeOnly = pureImport(node);
        packageViolation(node, specifier, typeOnly);
        relativeViolation(node, specifier, typeOnly);
      }
    } else if (ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier ? literalText(node.moduleSpecifier) : null;
      if (specifier !== null) {
        const typeOnly = pureExport(node);
        packageViolation(node, specifier, typeOnly);
        relativeViolation(node, specifier, typeOnly);
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const specifier = literalText(node.moduleReference.expression);
      if (specifier !== null) {
        packageViolation(node, specifier, false);
        relativeViolation(node, specifier, false);
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        const specifier = node.arguments[0] ? literalText(node.arguments[0]) : null;
        if (specifier !== null) {
          packageViolation(node, specifier, false);
          relativeViolation(node, specifier, false);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

function lineBudgetHeadroom(actual) {
  return Math.max(MIN_LINE_BUDGET_HEADROOM, Math.ceil(actual * LINE_BUDGET_HEADROOM_RATIO));
}

// Release tightening target: never above the current ceiling (no raises), and never
// demanding more than actual + headroom, so a shrunk bucket keeps room for one release
// cycle of normal work. A tighter existing ceiling is always preserved.
function nextLineCeiling(ceiling, actual) {
  return Math.min(ceiling, actual + lineBudgetHeadroom(actual));
}

function formatRatchetBreach(metricName, actual, limit, hits) {
  const sample = hits.slice(0, 8).join('; ');
  const suffix = hits.length > 8 ? `; ... (+${hits.length - 8} more)` : '';
  return `ratchet [${metricName}]: ${actual} exceeds shrink-only ceiling ${limit}${sample ? ` (${sample}${suffix})` : ''}`;
}

export async function checkStructure(root, { baseRef } = {}) {
  const rootDir = path.resolve(root);
  const violations = [];
  const advisories = [];
  const ratchetFile = await loadRatchetBaselines(rootDir);
  const baselines = ratchetFile.data;
  const advisoryLineBudgets = baselines?.lineBudgetsMode === 'advisory';
  const packageLineSink = advisoryLineBudgets ? advisories : violations;
  let checkWidth;
  try {
    const checkout = await fileExists(path.join(rootDir, '.git'));
    checkWidth = await createWidthCheck(rootDir, { baseRef, checkout });
  } catch (error) {
    violations.push(`cannot verify production code width: ${error.message}`);
    checkWidth = () => [];
  }

  if (!ratchetFile.exists && await fileExists(path.join(rootDir, 'pnpm-workspace.yaml'))) {
    violations.push(`missing ${RATCHET_REL_PATH}: workspace root requires shrink-only ratchet baselines`);
  }

  const lineBudgets = baselines?.lineBudgets ?? {};
  const singleFileMax = lineBudgets.singleFileMax ?? DEFAULT_MAX_SOURCE_LINES;
  const webFileMax = lineBudgets.surfacesWebFileMax ?? DEFAULT_MAX_WEB_FILE_LINES;
  const kernelLimit = lineBudgets.kernel ?? DEFAULT_MAX_SOURCE_LINES;
  const runtimeTotalLimit = lineBudgets.runtimeTotal ?? DEFAULT_MAX_RUNTIME_LINES;
  const sharedLimit = lineBudgets.surfacesShared ?? DEFAULT_MAX_SHARED_LINES;
  const webLimit = lineBudgets.surfacesWeb ?? DEFAULT_MAX_WEB_LINES;
  const contractsLimit = lineBudgets.packagesContracts ?? DEFAULT_MAX_CONTRACTS_LINES;
  const presentationRuntimeLimit = lineBudgets.packagesPresentationRuntime ?? DEFAULT_MAX_PRESENTATION_RUNTIME_LINES;

  const stats = {
    kernelFiles: 0,
    kernelLines: 0,
    contractsFiles: 0,
    contractsLines: 0,
    presentationRuntimeFiles: 0,
    presentationRuntimeLines: 0,
    moduleFiles: 0,
    viewFiles: 0,
    viewLines: {},
    hostLayerLines: {},
    executorFiles: 0,
    runtimeFiles: 0,
    runtimeLines: 0,
    sharedFiles: 0,
    sharedLines: 0,
    webFiles: 0,
    webCodeLines: 0,
    webCssLines: 0,
    webLines: 0,
    moduleLines: {},
    executorLines: {},
    existingPackages: {},
    semanticRatchets: {
      kagamiSingleSchemaOwnership: 0,
      noAdHocDataCaches: 0,
      noBypassKagamiFullScan: 0,
      fakeModuleExports: 0,
      nonKernelRawSqlCalls: 0,
      nonKernelCoreDmlWrites: 0,
      smuggledHostFiles: 0,
      modulePortsBags: 0,
      studioServiceLocatorCalls: 0,
      overlongCodeLines: 0,
      runtimeHostLayerViolations: 0,
      moduleRootSubpathExports: 0,
      moduleRootFiles: {},
      webRawFetchCalls: 0,
      webAltTransportCalls: 0,
      hostDeepInternalImports: emptyHostDeepImportCounts(),
      dangerousHtml: 0,
      htmlSinkWrites: 0,
    },
    auditedCommands: 0,
    auditedDerivers: 0,
    auditedBlocks: 0,
    auditedTools: 0,
    auditedRoutes: 0,
    testFilesAudited: 0,
    testLayerInversions: 0,
    testSupportImports: 0,
  };

  const kernelDir = path.join(rootDir, 'kernel');
  const modulesDir = path.join(rootDir, 'modules');
  const executorsDir = path.join(rootDir, 'executors');
  const runtimeDir = path.join(rootDir, 'runtime');
  const surfacesDir = path.join(rootDir, 'surfaces');
  const packagesDir = path.join(rootDir, 'packages');
  const sharedDir = path.join(surfacesDir, 'shared');
  const contractsDir = path.join(packagesDir, 'contracts');
  const presentationRuntimeDir = path.join(packagesDir, 'presentation-runtime');

  const [moduleDirs, executorDirs, runtimeDirs, surfaceDirs, packageDirs] = await Promise.all([
    listSubdirectories(modulesDir),
    listSubdirectories(executorsDir),
    listSubdirectories(runtimeDir),
    listSubdirectories(surfacesDir),
    listSubdirectories(packagesDir),
  ]);

  const discoveredPackages = {
    modules: moduleDirs.map(entry => entry.name),
    executors: executorDirs.map(entry => entry.name),
    runtime: runtimeDirs.map(entry => entry.name),
    surfaces: surfaceDirs.map(entry => entry.name),
    packages: packageDirs.map(entry => entry.name),
  };
  stats.existingPackages = discoveredPackages;

  if (baselines?.approvedPackages) {
    for (const category of WORKSPACE_CATEGORIES) {
      const approved = new Set(baselines.approvedPackages[category] ?? []);
      for (const name of discoveredPackages[category]) {
        if (!approved.has(name)) {
          violations.push(
            `unauthorized workspace package "${category}/${name}": not in ${RATCHET_REL_PATH} approvedPackages.${category}`,
          );
        }
      }
    }
  }

  const [runtimeNames, surfaceNames, kernelPackageName, contractsPackageName, presentationRuntimePackageName] = await Promise.all([
    workspacePackageNames(runtimeDir),
    workspacePackageNames(surfacesDir),
    readPackageName(kernelDir),
    readPackageName(contractsDir),
    readPackageName(presentationRuntimeDir),
  ]);
  const kernelNames = new Set([KERNEL_PACKAGE, kernelPackageName].filter(Boolean));
  const contractsNames = new Set([CONTRACTS_PACKAGE, contractsPackageName].filter(Boolean));
  const presentationRuntimeNames = new Set([PRESENTATION_RUNTIME_PACKAGE, presentationRuntimePackageName].filter(Boolean));

  const modulePackages = new Map();
  const modulePackageNames = new Map();
  for (const { dir, name } of moduleDirs) {
    const packageName = await readPackageName(dir);
    modulePackages.set(name, packageName);
    if (packageName) modulePackageNames.set(packageName, name);
  }

  const executorPackages = new Map();
  const executorPackageNames = new Map();
  for (const { dir, name } of executorDirs) {
    const packageName = await readPackageName(dir);
    executorPackages.set(name, packageName);
    if (packageName) executorPackageNames.set(packageName, name);
  }

  const groups = [];
  if (await fileExists(kernelDir)) {
    groups.push({ dir: kernelDir, kind: 'kernel', name: 'kernel', label: 'kernel/' });
  }
  if (await fileExists(contractsDir)) {
    groups.push({ dir: contractsDir, kind: 'contracts', name: 'contracts', label: 'packages/contracts/' });
  }
  if (await fileExists(presentationRuntimeDir)) {
    groups.push({
      dir: presentationRuntimeDir,
      kind: 'presentationRuntime',
      name: 'presentation-runtime',
      label: 'packages/presentation-runtime/',
    });
  }
  for (const { dir, name } of moduleDirs) {
    groups.push({ dir, kind: 'module', name, label: `modules/${name}/`, packageName: modulePackages.get(name) });
  }
  for (const { dir, name } of executorDirs) {
    groups.push({ dir, kind: 'executor', name, label: `executors/${name}/`, packageName: executorPackages.get(name) });
  }
  // Include runtime root files even when runtime/host or another subpackage exists.
  if (await fileExists(runtimeDir)) {
    groups.push({ dir: runtimeDir, kind: 'runtime', name: 'runtime', label: 'runtime/' });
  }
  groups.push({ dir: sharedDir, kind: 'shared', name: 'shared', label: 'surfaces/shared/' });

  const audited = new Set();
  const semanticHits = {
    kagamiSingleSchemaOwnership: [],
    noAdHocDataCaches: [],
    noBypassKagamiFullScan: [],
    fakeModuleExports: await scanFakeModuleExports(moduleDirs, violations),
    nonKernelRawSqlCalls: [],
    nonKernelCoreDmlWrites: [],
    smuggledHostFiles: [],
    modulePortsBags: [],
    studioServiceLocatorCalls: [],
    overlongCodeLines: [],
    runtimeHostLayerViolations: [],
    moduleRootSubpathExports: await scanModuleRootSubpathExports(moduleDirs),
    moduleRootFiles: await scanModuleRootFiles(moduleDirs),
    webRawFetchCalls: [],
    webAltTransportCalls: [],
    hostDeepInternalImports: emptyHostDeepImportHits(),
    dangerousHtml: [],
    htmlSinkWrites: [],
  };

  const runtimeSources = new Map(), providers = new Map();
  const authoritySources = new Map();
  const constructCandidates = new Map();
  const packageAliases = new Map();
  for (const { dir } of [...moduleDirs, ...runtimeDirs, ...surfaceDirs, ...executorDirs, ...packageDirs]) {
    const aliases = (await readPackageManifest(dir))?.imports;
    if (aliases) packageAliases.set(normalizeRel(path.relative(rootDir, dir)), aliases);
  }
  const paths = ts.readConfigFile(path.join(rootDir, 'tsconfig.json'), ts.sys.readFile).config?.compilerOptions?.paths;
  const checkConstructImports = (file, locations, test = false) => {
    const targets = new Map();
    const pkg = file.split('/').slice(0, 2).join('/');
    for (const { text, line, node } of locations) {
      const aliases = aliasTargets(text, paths).map(target => path.posix.normalize(target));
      for (const target of aliasTargets(text, packageAliases.get(pkg))) {
        aliases.push(target.startsWith('.') ? path.posix.join(pkg, target) : target);
      }
      for (const spec of [text, ...aliases]) {
        const target = moduleTarget(file, spec, modulePackageNames);
        if (!target || !privateConstruct(target)) continue;
        const nested = target.split('/').length > 4;
        if (test && !nested) continue;
        const relative = spec === text && /^\.\.?\//.test(text) && path.posix.join(path.posix.dirname(file), text) === target;
        if (!test && file.startsWith('runtime/')) {
          violations.push(`${file}:${line}: runtime may not import a private construct "${text}"`);
        } else if (!relative || !canImportPrivate(file, target, test)
          || (nested && !test && !ts.isImportDeclaration(node.parent) && !ts.isImportTypeNode(node))) {
          violations.push(`${file}:${line}: private construct import or re-export "${text}"`);
        } else if (nested && !test) {
          const source = target.replace(/\.js$/, '.ts');
          targets.set(text, path.posix.extname(source) ? source : source + '.ts');
        }
      }
    }
    return targets;
  };
  for (const group of groups) {
    const files = await listSourceFiles(group.dir);
    let totalLines = 0;

    for (const file of files) {
      const relToRoot = normalizeRel(path.relative(rootDir, file));
      const source = await fs.readFile(file, 'utf8');
      const lines = lineCount(source);
      const budgeted = isBudgetSourceFile(relToRoot);
      if (budgeted) {
        totalLines += lines;
        stats[`${group.kind}Files`] += 1;
        if (group.kind === 'module' && relToRoot.startsWith(`modules/${group.name}/views/`)) {
          stats.viewFiles++;
          stats.viewLines[group.name] = (stats.viewLines[group.name] ?? 0) + lines;
        }
        if (group.kind === 'runtime' && relToRoot.startsWith('runtime/host/')) {
          const parts = relToRoot.split('/');
          const layer = parts.length > 3 ? parts[2] : 'entry';
          stats.hostLayerLines[layer] = (stats.hostLayerLines[layer] ?? 0) + lines;
        }
      }

      if (lines > singleFileMax) {
        violations.push(`${relToRoot}: ${lines} lines exceeds ${singleFileMax} line limit`);
      }

      if (group.kind === 'module' || (group.kind === 'kernel' && relToRoot.startsWith('kernel/src/'))) {
        if (HOST_FILE_PATTERN.test(relToRoot)) {
          violations.push(
            `${relToRoot}: new *-host file forbidden in ${group.kind} per ADR-0012/0013; place orchestration in runtime/<domain>/ or pure projection in modules/<mod>/views/`,
          );
        }
        if (SMUGGLED_HOST_FILE_PATTERN.test(relToRoot)) {
          semanticHits.smuggledHostFiles.push(relToRoot);
        }
      }

      const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file));
      audited.add(file);
      checkKagami(relToRoot, sourceFile, semanticHits);
      if (budgeted && group.kind === 'module' && relToRoot.startsWith(`modules/${group.name}/views/`)) {
        checkViewBoundaries(sourceFile, relToRoot, violations);
      }
      if (budgeted) checkInteractionBoundaries(relToRoot, sourceFile, violations);
      const { specifiers, locations, dynamicUnknown, dynamicUnknownNodes } = scanSpecifiers(sourceFile);
      const testSupportHits = checkTestSupportImport({
        relToRoot,
        sourceFile,
        fromFile: file,
        rootDir,
        modulePackageNames,
        executorPackageNames,
        runtimeNames,
        surfaceNames,
      });
      stats.testSupportImports += testSupportHits.length;
      for (const hit of testSupportHits) violations.push(hit);
      semanticHits.dangerousHtml.push(...findDangerousHtml(relToRoot, sourceFile));
      semanticHits.htmlSinkWrites.push(...findHtmlSinkWrites(relToRoot, source));

      if ((group.kind === 'module' || group.kind === 'contracts' || group.kind === 'presentationRuntime') && dynamicUnknown > 0) {
        violations.push(
          `${relToRoot}: ${dynamicUnknown} dynamic import/require call(s) with non-literal specifier; ${group.kind} must use static literal specifiers`,
        );
      }
      const targets = budgeted ? checkConstructImports(relToRoot, locations) : new Map();
      if (group.kind === 'runtime') {
        checkLoadedModuleConstruction(relToRoot, sourceFile, violations);
        const unexempt = unexemptRuntimeDynamicUnknown(relToRoot, dynamicUnknownNodes);
        if (unexempt > 0) {
          violations.push(
            `${relToRoot}: ${unexempt} dynamic import/require call(s) with non-literal specifier; runtime must use static literal specifiers (only ${RUNTIME_HOST_ROOT_FILE} loadHostModule may load dynamically)`,
          );
        }
      }
      if (group.kind === 'module' || group.kind === 'contracts' || group.kind === 'presentationRuntime') {
        for (const v of findForbiddenRuntimeAccess(relToRoot, sourceFile)) violations.push(v);
      }
      if (['kernel', 'contracts', 'presentationRuntime', 'module', 'executor', 'runtime', 'shared'].includes(group.kind)) {
        for (const v of findPackedExecutableStatements(relToRoot, sourceFile)) violations.push(v);
        semanticHits.overlongCodeLines.push(...checkWidth(relToRoot, sourceFile));
      }

      if (['module', 'runtime', 'executor'].includes(group.kind) &&
          (relToRoot.startsWith('runtime/host/') || hasQueryCall(sourceFile))) {
        authoritySources.set(relToRoot, sourceFile);
      }
      if (group.kind !== 'kernel') {
        semanticHits.nonKernelCoreDmlWrites.push(...findCoreDmlWrites(relToRoot, sourceFile));
      }
      if (group.kind === 'module') {
        checkModuleLocation(relToRoot, sourceFile, violations);
        for (const spec of specifiers) {
          const target = moduleTarget(relToRoot, spec, modulePackageNames);
          if (target && isTestFilePath(target) && !isTestFilePath(relToRoot) && !isTestSupportTarget(target)) {
            violations.push(`${relToRoot}: production import outside constructs from test scaffold "${spec}"`);
          }
        }
        const section = relToRoot.split('/')[2];
        if (budgeted && (targets.size || LOADED_CONSTRUCTS.has(section) || section === 'module.ts')) {
          constructCandidates.set(relToRoot, { filename: file, targets });
        }
        semanticHits.modulePortsBags.push(...findModulePortsBags(relToRoot, sourceFile));
      }
      if (group.kind === 'runtime') {
        runtimeSources.set(relToRoot, sourceFile);
        for (const pair of mutableServiceSlots(sourceFile)) {
          providers.set(pair.setter, { ...pair, file: relToRoot });
          providers.set(pair.getter, { ...pair, file: relToRoot });
        }
        semanticHits.runtimeHostLayerViolations.push(
          ...findRuntimeHostLayerViolations(relToRoot, file, rootDir, specifiers),
        );
        // `files` already comes from listSourceFiles(), so every SOURCE_EXTENSIONS production
        // file is scanned. A `.ts`-only suffix here let .tsx/.mts/.cts imports escape the
        // hostDeep accounting (MAN-175), so the loop trusts the shared extension filter instead.
        if (relToRoot.startsWith('runtime/host/')) {
          for (const hit of findHostDeepInternalImports(relToRoot, file, rootDir, sourceFile)) {
            semanticHits.hostDeepInternalImports[hit.tree].push(hit.message);
          }
        }
      }

      for (const spec of specifiers) {
        const error = checkImport({
          kind: group.kind,
          specifier: spec,
          fromFile: file,
          rootDir,
          groupDir: group.dir,
          kernelNames,
          contractsNames,
          presentationRuntimeNames,
          modulePackageNames,
          executorPackageNames,
          runtimeNames,
          surfaceNames,
        });
        if (error) violations.push(`${relToRoot}: ${error}`);
      }
    }

    if (group.kind === 'kernel') {
      stats.kernelLines = totalLines;
      if (totalLines > kernelLimit) {
        packageLineSink.push(`kernel/ total ${totalLines} lines exceeds shrink-only ceiling ${kernelLimit}`);
      }
    } else if (group.kind === 'contracts') {
      stats.contractsLines = totalLines;
      if (totalLines > contractsLimit) {
        packageLineSink.push(`packages/contracts/ total ${totalLines} lines exceeds ceiling ${contractsLimit}`);
      }
    } else if (group.kind === 'presentationRuntime') {
      stats.presentationRuntimeLines = totalLines;
      if (totalLines > presentationRuntimeLimit) {
        packageLineSink.push(
          `packages/presentation-runtime/ total ${totalLines} lines exceeds ceiling ${presentationRuntimeLimit}`,
        );
      }
    } else if (group.kind === 'module') {
      stats.moduleLines[group.name] = totalLines;
      const moduleLimit = lineBudgets.modules?.[group.name] ?? DEFAULT_MAX_SOURCE_LINES;
      if (totalLines > moduleLimit) {
        packageLineSink.push(`modules/${group.name}/ total ${totalLines} lines exceeds shrink-only ceiling ${moduleLimit}`);
      }
    } else if (group.kind === 'executor') {
      stats.executorLines[group.name] = totalLines;
      const executorLimit = lineBudgets.executors?.[group.name] ?? DEFAULT_MAX_SOURCE_LINES;
      if (totalLines > executorLimit) {
        packageLineSink.push(`executors/${group.name}/ total ${totalLines} lines exceeds shrink-only ceiling ${executorLimit}`);
      }
    } else if (group.kind === 'runtime') {
      stats.runtimeLines += totalLines;
    } else if (group.kind === 'shared') {
      stats.sharedLines = totalLines;
      if (totalLines > sharedLimit) {
        packageLineSink.push(`surfaces/shared/ total ${totalLines} lines exceeds shrink-only ceiling ${sharedLimit}`);
      }
    }
  }

  checkPrivateImplementations(constructCandidates, violations);
  const { hits: authHits, sqlHits } = unsafeAuthReadAndGrantWrites(rootDir, authoritySources);
  semanticHits.nonKernelRawSqlCalls.push(...sqlHits);
  stats.unsafeAuthReadAndGrantWrites = authHits.length;
  violations.push(...authHits);
  for (const [file, source] of runtimeSources)
    semanticHits.studioServiceLocatorCalls.push(...findServiceLocatorCalls(file, source, providers));

  // Merged runtime/ ceiling across ALL runtime subpackages (eliminates per-subpackage splitting loophole).
  if (stats.runtimeLines > runtimeTotalLimit) {
    packageLineSink.push(`runtime/ merged total ${stats.runtimeLines} lines exceeds shrink-only ceiling ${runtimeTotalLimit}`);
  }

  // surfaces/web/ includes both code (.ts/.tsx/.js/.jsx) and stylesheets (.css).
  const webRootDir = path.join(surfacesDir, 'web');
  const webFiles = await listSourceFiles(webRootDir, webRootDir, isWebSourceFile);
  for (const file of webFiles) {
    const relToRoot = normalizeRel(path.relative(rootDir, file));
    const ext = path.extname(file).toLowerCase();
    const source = await fs.readFile(file, 'utf8');
    const lines = lineCount(source);
    if (isBudgetWebSourceFile(relToRoot)) {
      stats.webFiles += 1;
      stats.webLines += lines;
      if (ext === '.css') {
        stats.webCssLines += lines;
      } else {
        stats.webCodeLines += lines;
      }
    }
    if (lines > webFileMax) {
      violations.push(`${relToRoot}: ${lines} lines exceeds ${webFileMax} line limit`);
    }
    if (WEB_JS_EXTENSIONS.has(ext)) {
      const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file));
      audited.add(file);
      checkKagami(relToRoot, sourceFile, semanticHits);
      if (isBudgetWebSourceFile(relToRoot)) checkConstructImports(relToRoot, scanSpecifiers(sourceFile).locations);
      const testSupportHits = checkTestSupportImport({
        relToRoot,
        sourceFile,
        fromFile: file,
        rootDir,
        modulePackageNames,
        executorPackageNames,
        runtimeNames,
        surfaceNames,
      });
      stats.testSupportImports += testSupportHits.length;
      for (const hit of testSupportHits) violations.push(hit);
      semanticHits.dangerousHtml.push(...findDangerousHtml(relToRoot, sourceFile));
      semanticHits.htmlSinkWrites.push(...findHtmlSinkWrites(relToRoot, source));
      for (const v of findPackedExecutableStatements(relToRoot, sourceFile)) {
        violations.push(v);
      }
      semanticHits.overlongCodeLines.push(...checkWidth(relToRoot, sourceFile));
      for (const v of webBoundaryViolations(file, sourceFile, rootDir, contractsNames, presentationRuntimeNames)) {
        violations.push(v);
      }
      semanticHits.nonKernelCoreDmlWrites.push(...findCoreDmlWrites(relToRoot, sourceFile));
      const webTransport = findWebTransportCalls(relToRoot, sourceFile);
      semanticHits.webRawFetchCalls.push(...webTransport.rawFetch);
      semanticHits.webAltTransportCalls.push(...webTransport.alternatives);
    }
  }
  if (stats.webLines > webLimit) {
    packageLineSink.push(
      `surfaces/web/ total ${stats.webLines} lines (${stats.webCodeLines} code + ${stats.webCssLines} css) ` +
        `exceeds shrink-only ceiling ${webLimit}`,
    );
  }

  // Cover scripts, ops, root files, Python and SQL outside the package passes above.
  const remaining = await listSourceFiles(rootDir, rootDir, rel => {
    const file = normalizeRel(rel);
    return !audited.has(path.join(rootDir, rel)) && !GENERATED_DIR_PATTERN.test(file)
      && !TEST_SUPPORT_FILE_PATTERN.test(file) && !isTestSource(file)
      && (isSourceFile(file) || /\.(?:py|sql|sh)$/i.test(file));
  });
  for (const file of remaining) {
    const rel = normalizeRel(path.relative(rootDir, file));
    const text = await fs.readFile(file, 'utf8');
    if (isSourceFile(rel)) {
      const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file));
      checkKagami(rel, parsed, semanticHits);
    } else {
      checkDdl(text.replace(/^\s*#.*$/gm, ''), reason => {
        semanticHits.kagamiSingleSchemaOwnership.push(rel + ': ' + reason);
      });
    }
  }

  // Enforce all semantic Anti-Goodhart ratchets (default ceiling 0 for scalars and for
  // every hostDeepInternalImports sub-tree when no ratchet file exists).
  violations.push(...kagamiCeilingViolations(baselines));
  const ratchetCeilings = {
    ...baselines?.semanticRatchets,
    kagamiSingleSchemaOwnership: 0,
    noAdHocDataCaches: 0,
  };
  for (const key of SEMANTIC_RATCHET_KEYS) {
    const subKeys = SEMANTIC_RATCHET_SUBKEYS.get(key);
    if (subKeys) {
      const ceilings = ratchetCeilings[key];
      for (const subKey of subKeys) {
        const hits = semanticHits[key][subKey];
        const actual = hits.length;
        stats.semanticRatchets[key][subKey] = actual;
        const limit = typeof ceilings?.[subKey] === 'number' ? ceilings[subKey] : 0;
        if (actual > limit) {
          violations.push(formatRatchetBreach(`${key}.${subKey}`, actual, limit, hits));
        }
      }
      continue;
    }
    if (key === 'moduleRootFiles') {
      const ceilings = ratchetCeilings[key] ?? {};
      for (const [name, hits] of Object.entries(semanticHits[key])) {
        const actual = hits.length;
        stats.semanticRatchets[key][name] = actual;
        const limit = typeof ceilings[name] === 'number' ? ceilings[name] : 0;
        if (actual > limit) {
          violations.push(formatRatchetBreach(`${key}.${name}`, actual, limit, hits));
        }
      }
      continue;
    }
    const hits = semanticHits[key];
    const actual = hits.length;
    stats.semanticRatchets[key] = actual;
    const limit = typeof ratchetCeilings[key] === 'number' ? ratchetCeilings[key] : 0;
    if (actual > limit) {
      violations.push(formatRatchetBreach(key, actual, limit, hits));
    }
  }

  const wiring = await checkNoOrphanWiring(rootDir);
  for (const v of wiring.violations) violations.push(v);
  stats.auditedCommands = wiring.stats.commands;
  stats.auditedDerivers = wiring.stats.derivers;
  stats.auditedBlocks = wiring.stats.blocks;
  stats.auditedTools = wiring.stats.tools;
  stats.auditedRoutes = wiring.stats.routes;

  const testLayers = await scanTests({
    rootDir,
    checkWidth,
    modulePackageNames,
    checkConstructImports,
    executorPackageNames,
    runtimeNames,
    surfaceNames,
  });
  stats.testFilesAudited = testLayers.files;
  stats.testLayerInversions = testLayers.hits.length;
  stats.overlongTestLines = testLayers.widthHits.length;
  stats.fixtureCallers = testLayers.fixtureCallers;
  stats.underusedFixtures = testLayers.fixtureHits.length;
  violations.push(...testLayers.hits, ...testLayers.widthHits, ...testLayers.fixtureHits);

  return { ok: violations.length === 0, violations, advisories, stats };
}

function checkImport({
  kind,
  specifier,
  fromFile,
  rootDir,
  groupDir,
  kernelNames,
  contractsNames,
  presentationRuntimeNames,
  modulePackageNames,
  executorPackageNames,
  runtimeNames,
  surfaceNames,
}) {
  const isRelative = specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..';
  if (isRelative) {
    const resolved = path.resolve(path.dirname(fromFile), specifier);
    const relToRoot = path.relative(rootDir, resolved);
    if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
      return `relative import escapes repository root: "${specifier}"`;
    }
    const relParts = normalizeRel(relToRoot).split('/');
    if (kind === 'contracts') {
      const insideOwn = groupDir && resolved.startsWith(groupDir + path.sep);
      if (insideOwn) return null;
      return `packages/contracts must be zero-dependency and stay inside packages/contracts; got "${specifier}"`;
    }
    if (kind === 'presentationRuntime') {
      const insideOwn = groupDir && resolved.startsWith(groupDir + path.sep);
      if (insideOwn) return null;
      if (relParts[0] === 'packages' && relParts[1] === 'contracts') {
        return `packages/presentation-runtime must import contracts via package specifier "${CONTRACTS_PACKAGE}"; got relative "${specifier}"`;
      }
      return `packages/presentation-runtime may only depend on "${CONTRACTS_PACKAGE}" and stay inside packages/presentation-runtime; got "${specifier}"`;
    }
    if (relParts[0] === 'runtime' && kind !== 'runtime') {
      return `${kind} must not depend on runtime; got "${specifier}"`;
    }
    if (
      kind === 'runtime' &&
      ((relParts[0] === 'surfaces' && relParts[1] !== 'shared') || ['scripts', 'docs'].includes(relParts[0]))
    ) {
      return `runtime may only compose production packages and shared presentation; got "${specifier}"`;
    }
    if (kind === 'module') {
      const insideOwn = groupDir && resolved.startsWith(groupDir + path.sep);
      if (insideOwn) return null;
      if (relParts[0] === 'kernel') {
        return `module must import kernel via package specifier "${KERNEL_PACKAGE}"; got relative "${specifier}"`;
      }
      if (relParts[0] === 'packages' && relParts[1] === 'contracts') {
        return `module must import contracts via package specifier "${CONTRACTS_PACKAGE}"; got relative "${specifier}"`;
      }
      if (relParts[0] === 'packages' && relParts[1] === 'presentation-runtime') {
        return `module must import presentation runtime via package specifier "${PRESENTATION_RUNTIME_PACKAGE}"; got relative "${specifier}"`;
      }
      if (relParts[0] === 'modules' && relParts.length >= 3) {
        return `module must not use relative imports across module boundaries; use the target module's package "./facts/*", "./slots/*", or "./views/*" export instead: "${specifier}"`;
      }
      if (relParts[0] === 'modules') {
        return `module relative import must stay inside its own package or target another module's package exports: "${specifier}"`;
      }
      if (['executors', 'surfaces', 'scripts', 'docs'].includes(relParts[0])) {
        return `module may not depend on "${relParts[0]}"; got "${specifier}"`;
      }
      return `module relative import must stay inside its own package; got "${specifier}"`;
    }
    if (kind === 'kernel') {
      if (relParts[0] === 'packages' && relParts[1] === 'contracts') return null;
      if (relParts[0] === 'packages' && relParts[1] === 'presentation-runtime') {
        return `kernel must not depend on packages/presentation-runtime; got "${specifier}"`;
      }
      if (relParts[0] === 'modules' || relParts[0] === 'executors' || relParts[0] === 'surfaces') {
        return `kernel must not depend on modules, executors, or surfaces; got "${specifier}"`;
      }
      return null;
    }
    if (kind === 'executor') {
      const insideOwn = groupDir && resolved.startsWith(groupDir + path.sep);
      if (insideOwn) return null;
      if (relParts[0] === 'packages' && relParts[1] === 'contracts') {
        return `executor must import contracts via package specifier "${CONTRACTS_PACKAGE}"; got relative "${specifier}"`;
      }
      if (relParts[0] === 'packages' && relParts[1] === 'presentation-runtime') {
        return `executor must import presentation runtime via package specifier "${PRESENTATION_RUNTIME_PACKAGE}"; got relative "${specifier}"`;
      }
      if (relParts[0] === 'modules' || relParts[0] === 'executors' || relParts[0] === 'surfaces') {
        return `executors may only depend on kernel and contracts; got "${specifier}"`;
      }
      return `executor relative import must stay inside its own package; got "${specifier}"`;
    }
    if (kind === 'shared') {
      if (
        (relParts[0] === 'surfaces' && relParts[1] === 'shared') ||
        (relParts[0] === 'packages' && (relParts[1] === 'contracts' || relParts[1] === 'presentation-runtime'))
      ) {
        return null;
      }
      if (relParts[0] === 'kernel') {
        return `shared must import kernel via package specifier "${KERNEL_PACKAGE}"; got relative "${specifier}"`;
      }
      if (relParts[0] === 'surfaces') return `shared must not depend on other surfaces; got "${specifier}"`;
      if (['modules', 'executors', 'scripts', 'docs'].includes(relParts[0])) {
        return `shared must not depend on "${relParts[0]}"; got "${specifier}"`;
      }
      return `shared relative import must stay inside surfaces/shared or packages/{contracts,presentation-runtime}; import kernel via package specifier; got "${specifier}"`;
    }
    return null;
  }

  const packageName = packageNameOf(specifier);
  const subpath = subpathOf(specifier, packageName);

  if (kind === 'contracts') {
    return `packages/contracts must be zero-dependency; got "${specifier}"`;
  }
  if (kind === 'presentationRuntime') {
    if (contractsNames.has(packageName)) return null;
    return `packages/presentation-runtime may only depend on "${CONTRACTS_PACKAGE}"; got "${specifier}"`;
  }
  if (contractsNames.has(packageName)) {
    return null;
  }
  if (presentationRuntimeNames.has(packageName)) {
    if (kind === 'kernel') {
      return `kernel must not depend on "${PRESENTATION_RUNTIME_PACKAGE}"; got "${specifier}"`;
    }
    return null;
  }
  if (kind !== 'runtime' && (runtimeNames.has(packageName) || packageName.startsWith('@mangekyo/runtime-'))) {
    return `${kind} must not depend on runtime; got "${specifier}"`;
  }
  if (kind === 'runtime' && surfaceNames.has(packageName)) {
    return `runtime must not depend on a surface package; got "${specifier}"`;
  }
  if (kind === 'shared') {
    if (surfaceNames.has(packageName) || packageName === '@mangekyo/web') {
      return `shared must not depend on a surface package; got "${specifier}"`;
    }
    if (
      modulePackageNames.has(packageName) ||
      executorPackageNames.has(packageName) ||
      packageName.startsWith('@mangekyo/module-') ||
      packageName.startsWith('@mangekyo/executor-')
    ) {
      return `shared must not depend on modules or executors; got "${specifier}"`;
    }
    if (kernelNames.has(packageName) && subpath !== '') {
      return `shared may only import kernel package root "${KERNEL_PACKAGE}"; got "${specifier}"`;
    }
    return null;
  }
  if (kind === 'module') {
    if (kernelNames.has(packageName)) {
      if (subpath !== '') {
        return `module may only import kernel package root "${KERNEL_PACKAGE}"; got "${specifier}"`;
      }
      return null;
    }
    const targetDir = modulePackageNames.get(packageName);
    if (targetDir !== undefined) {
      if (subpath === '' || (!subpath.startsWith('facts/') && !subpath.startsWith('slots/') && !subpath.startsWith('views/'))) {
        return `module may only import other modules' "./facts/*", "./slots/*", or "./views/*" exports; got "${specifier}"`;
      }
      return null;
    }
    return `module may only depend on "${KERNEL_PACKAGE}", "${CONTRACTS_PACKAGE}", and other modules' facts/slots/views exports; got "${specifier}"`;
  }
  if (kind === 'kernel') {
    if (
      modulePackageNames.has(packageName) ||
      executorPackageNames.has(packageName) ||
      packageName.startsWith('@mangekyo/module-') ||
      packageName.startsWith('@mangekyo/executor-')
    ) {
      return `kernel must not depend on modules or executors; got "${specifier}"`;
    }
    return null;
  }
  if (kind === 'executor') {
    if (kernelNames.has(packageName)) {
      if (subpath === '') return null;
      return `executor may only import kernel package root "${KERNEL_PACKAGE}"; got "${specifier}"`;
    }
    if (modulePackageNames.has(packageName) || packageName.startsWith('@mangekyo/module-')) {
      return `executors may only depend on kernel and contracts; got "${specifier}"`;
    }
    return null;
  }
  if (kind === 'runtime' && kernelNames.has(packageName) && subpath !== '' && subpath !== 'host-api') {
    return `runtime/host may only import kernel package root or "${KERNEL_PACKAGE}/host-api"; got "${specifier}"`;
  }
  return null;
}

// ADR-0020 (MAN-180) split:
// - default (`release: false`): only `semanticRatchets` may shrink; `lineBudgets` and
//   `approvedPackages` stay untouched, so a default run can never recreate the mirror ratchet.
// - `release: true` (CLI `--release`): additionally shrink
//   `approvedPackages` and `lineBudgets`, keeping max(50, ceil(actual * 5%)) headroom per
//   line bucket so ceilings never mirror actuals. Release preparation only.
export async function updateRatchetBaselines(root, { release = false, reopen = [] } = {}) {
  const rootDir = path.resolve(root);
  const ratchetFile = await loadRatchetBaselines(rootDir);
  if (!ratchetFile.exists || !ratchetFile.data) {
    return {
      ok: false,
      changed: false,
      changes: [],
      violations: [`cannot update ratchet: missing ${RATCHET_REL_PATH}`],
    };
  }

  const checkResult = await checkStructure(rootDir);
  if (!checkResult.ok) {
    return {
      ok: false,
      changed: false,
      changes: [],
      violations: [
        'refusing to update ratchet baselines while structure checks fail (ratchets may only shrink, never rise)',
        ...checkResult.violations,
      ],
    };
  }

  const current = structuredClone(ratchetFile.data);
  const changes = [];
  const violations = [];
  const { stats } = checkResult;

  // Monotonically shrink approvedPackages (only drop removed packages; never add new ones).
  // Release-only: default updates are semantic-only.
  if (release && current.approvedPackages) {
    for (const category of WORKSPACE_CATEGORIES) {
      const oldList = Array.isArray(current.approvedPackages[category]) ? current.approvedPackages[category] : [];
      const existing = new Set(stats.existingPackages[category] ?? []);
      // Keep reserved optional packages/* entry when packages/ does not exist yet.
      if (category === 'packages' && existing.size === 0) continue;
      const nextList = oldList.filter(name => existing.has(name));
      if (nextList.length < oldList.length) {
        const removed = oldList.filter(name => !existing.has(name));
        current.approvedPackages[category] = nextList;
        changes.push(`approvedPackages.${category}: removed ${removed.join(', ')}`);
      }
    }
  }

  // Monotonically shrink lineBudgets (release-only) while keeping max(50, 5%) headroom,
  // so release tightening never recreates the mirror ratchet (ADR-0020). The default
  // semantic-only path must leave this block byte-identical.
  if (release && current.lineBudgetsMode !== 'advisory' && !current.lineBudgets) {
    violations.push(`cannot update ratchet: missing lineBudgets in ${RATCHET_REL_PATH}`);
  }
  let history;
  if (reopen.length && !release) violations.push('--reopen requires --release');
  if (release && current.lineBudgets && current.lineBudgetsMode !== 'advisory') {
    const actual = {};
    const buckets = [];
    const measure = (group, field, lines, key = field) => {
      if (typeof group[field] !== 'number') {
        violations.push(`cannot update ratchet: missing lineBudgets.${key} in ${RATCHET_REL_PATH}`);
        return;
      }
      actual[key] = lines;
      buckets.push({ group, field, key });
    };
    const limits = current.lineBudgets;
    measure(limits, 'kernel', stats.kernelLines);
    measure(limits, 'packagesContracts', stats.contractsLines);
    measure(limits, 'packagesPresentationRuntime', stats.presentationRuntimeLines);
    measure(limits, 'runtimeTotal', stats.runtimeLines);
    measure(limits, 'surfacesShared', stats.sharedLines);
    measure(limits, 'surfacesWeb', stats.webLines);
    for (const [prefix, counts] of [['modules', stats.moduleLines], ['executors', stats.executorLines]]) {
      const group = limits[prefix];
      for (const name of Object.keys(group ?? {})) {
        const key = `${prefix}.${name}`;
        if (Object.hasOwn(counts, name)) measure(group, name, counts[name], key);
        else {
          changes.push(`lineBudgets.${key}: removed (${group[name]} -> deleted)`);
          delete group[name];
        }
      }
    }
    if (!violations.length) {
      try {
        history = await planReleaseHistory(rootDir, actual, reopen);
      } catch (error) {
        violations.push(`cannot update release history: ${error.message}`);
      }
    }
    if (history) {
      for (const { group, field, key } of buckets) {
        if (history.settled.has(key)) continue;
        const ceiling = group[field];
        const next = nextLineCeiling(ceiling, actual[key]);
        if (next < ceiling) {
          changes.push(`lineBudgets.${key}: ${ceiling} -> ${next}`);
          group[field] = next;
        }
      }
    }
  }

  // Monotonically shrink all semanticRatchets; nested ratchets shrink each sub-key.
  if (current.semanticRatchets && typeof current.semanticRatchets === 'object') {
    for (const key of SEMANTIC_RATCHET_KEYS) {
      const subKeys = SEMANTIC_RATCHET_SUBKEYS.get(key);
      if (subKeys) {
        const bucket = current.semanticRatchets[key];
        if (!bucket || typeof bucket !== 'object') continue;
        for (const subKey of subKeys) {
          const ceiling = bucket[subKey];
          const actual = stats.semanticRatchets[key][subKey];
          if (typeof ceiling === 'number' && actual < ceiling) {
            changes.push(`semanticRatchets.${key}.${subKey}: ${ceiling} -> ${actual}`);
            bucket[subKey] = actual;
          }
        }
        continue;
      }
      if (key === 'moduleRootFiles') {
        const bucket = current.semanticRatchets[key];
        if (!bucket || typeof bucket !== 'object') continue;
        for (const [name, actual] of Object.entries(stats.semanticRatchets[key])) {
          const ceiling = bucket[name];
          if (typeof ceiling === 'number' && actual < ceiling) {
            changes.push(`semanticRatchets.${key}.${name}: ${ceiling} -> ${actual}`);
            bucket[name] = actual;
          }
        }
        continue;
      }
      const ceiling = current.semanticRatchets[key];
      const actual = stats.semanticRatchets[key];
      if (typeof ceiling === 'number' && actual < ceiling) {
        changes.push(`semanticRatchets.${key}: ${ceiling} -> ${actual}`);
        current.semanticRatchets[key] = actual;
      }
    }
  }

  if (violations.length > 0) {
    return { ok: false, changed: false, changes: [], baselines: current, violations };
  }

  if (changes.length > 0) {
    await fs.writeFile(ratchetFile.path, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  }

  if (history?.changed) {
    await fs.writeFile(history.file, history.text, 'utf8');
    changes.push(`recorded release ${history.version} in scripts/ratchet-release-history.json`);
  }
  const settled = [...(history?.settled ?? [])];
  return { ok: true, changed: changes.length > 0, changes, baselines: current, violations: [], settled };
}

const USAGE = 'Usage: node scripts/check-structure.mjs [root]\n' +
  '       node scripts/check-structure.mjs [root] --update-ratchet (--release | --semantic-only) [--reopen=bucket:MAN-123]';

async function main() {
  const args = process.argv.slice(2);
  const updateRatchet = args.includes('--update-ratchet');
  const release = args.includes('--release');
  const semanticOnly = args.includes('--semantic-only');
  if (args.includes('--help')) {
    console.log(USAGE);
    return;
  }
  const reopen = args.filter(arg => arg.startsWith('--reopen=')).map(arg => arg.slice('--reopen='.length));
  if (args.includes('--reopen') || (reopen.length && (!release || !updateRatchet))) {
    console.error(USAGE);
    process.exit(1);
  }
  if (updateRatchet && release === semanticOnly) {
    console.error('check-structure: --update-ratchet requires exactly one of --release or --semantic-only');
    console.error(USAGE);
    process.exit(1);
  }
  const positional = args.filter(arg => !arg.startsWith('--'));
  const root = positional[0]
    ? path.resolve(positional[0])
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  if (updateRatchet) {
    const mode = release ? '--update-ratchet --release' : '--update-ratchet --semantic-only';
    const updated = await updateRatchetBaselines(root, { release, reopen });
    if (!updated.ok) {
      console.error(`check-structure ${mode}: FAIL`);
      for (const violation of updated.violations) console.error(`  ${violation}`);
      process.exit(1);
    }
    if (release) console.log(`  settled: ${updated.settled.join(', ') || 'none'}`);
    if (updated.changed) {
      console.log(`check-structure ${mode}: RATCHETED DOWN`);
      for (const change of updated.changes) console.log(`  ${change}`);
    } else {
      console.log(`check-structure ${mode}: OK (already at current floor)`);
    }
    if (!release) {
      console.log('  lineBudgets untouched; pass --release at release prep to tighten them');
    }
    process.exit(0);
  }

  const result = await checkStructure(root);
  if (result.ok) {
    const r = result.stats.semanticRatchets;
    const { viewFiles, viewLines, hostLayerLines } = result.stats;
    const totals = groups => Object.values(groups).reduce((sum, lines) => sum + lines, 0);
    const breakdown = groups => Object.entries(groups).sort().map(([name, count]) => `${name}=${count}`).join(' ');
    console.log(`check-structure: views ${viewFiles} files / ${totals(viewLines)}L  ${breakdown(viewLines)}`);
    console.log(`check-structure: host ${totals(hostLayerLines)}L  ${breakdown(hostLayerLines)}`);
    if (result.advisories?.length) {
      console.log(`check-structure: advisory (${result.advisories.length})`);
      for (const advisory of result.advisories) console.log(`  ${advisory}`);
    }
    console.log(
      `check-structure: OK (${result.stats.kernelFiles} kernel / ${result.stats.kernelLines}L, ` +
      `${result.stats.contractsFiles} contracts / ${result.stats.contractsLines}L, ` +
      `${result.stats.presentationRuntimeFiles} presentation-runtime / ${result.stats.presentationRuntimeLines}L, ` +
      `${result.stats.moduleFiles} module files, ${result.stats.executorFiles} executor files, ` +
      `${result.stats.runtimeFiles} runtime / ${result.stats.runtimeLines}L merged, ` +
      `${result.stats.sharedFiles} shared / ${result.stats.sharedLines}L, ` +
      `${result.stats.webFiles} web / ${result.stats.webLines}L [${result.stats.webCodeLines} code + ${result.stats.webCssLines} css]; ` +
      `kagamiSingleSchemaOwnership=${r.kagamiSingleSchemaOwnership}, noAdHocDataCaches=${r.noAdHocDataCaches}, ` +
      `noBypassKagamiFullScan=${r.noBypassKagamiFullScan}, ` +
      `ratchets: fakeExports=${r.fakeModuleExports}, rawSql=${r.nonKernelRawSqlCalls}, coreDml=${r.nonKernelCoreDmlWrites}, ` +
      `smuggledHost=${r.smuggledHostFiles}, portsBags=${r.modulePortsBags}, serviceLocator=${r.studioServiceLocatorCalls}, ` +
      `overlong=${r.overlongCodeLines}, hostLayers=${r.runtimeHostLayerViolations}, rootExports=${r.moduleRootSubpathExports}, ` +
      `rootFiles=${Object.values(r.moduleRootFiles).reduce((sum, count) => sum + count, 0)}, ` +
      `webRawFetch=${r.webRawFetchCalls}, webAltTransportCalls=${r.webAltTransportCalls}, ` +
      `dangerousHtml=${r.dangerousHtml}, ` +
      `htmlSinkWrites=${r.htmlSinkWrites}, ` +
      `hostDeep(m/e/k)=${r.hostDeepInternalImports.modules}/` +
      `${r.hostDeepInternalImports.executors}/${r.hostDeepInternalImports.kernel}, ` +
      `testLayers=${result.stats.testLayerInversions}/${result.stats.testFilesAudited}; ` +
      `unsafeAuthReadAndGrantWrites=${result.stats.unsafeAuthReadAndGrantWrites}; ` +
      `overlongTestLines=${result.stats.overlongTestLines}; underusedFixtures=${result.stats.underusedFixtures}; ` +
      `testSupportImports=${result.stats.testSupportImports}; ` +
      `no-orphan-wiring: ${result.stats.auditedCommands} cmds, ${result.stats.auditedDerivers} derivers, ${result.stats.auditedBlocks} blocks, ` +
      `${result.stats.auditedTools} tools, ${result.stats.auditedRoutes} routes)`,
    );
    process.exit(0);
  }
  console.error('check-structure: FAIL');
  for (const violation of result.violations) console.error(`  ${violation}`);
  process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(error => {
    console.error(error);
    process.exit(2);
  });
}
