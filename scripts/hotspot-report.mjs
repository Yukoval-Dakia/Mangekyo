#!/usr/bin/env node
// Read-only architecture hotspot report. Information only: never a gate, never writes.
//
// Two independent signals, cross-checked on purpose:
//   1. Own cyclomatic complexity (McCabe) per function. "Own" = nested functions are NOT
//      descended into, so a parent is not charged for its closures' branches.
//   2. Change frequency x size (CodeScene hotspot definition: the overlap of two proxies).
//      Plus change coupling: files that keep changing in the same commit.
//
// Neither signal is a verdict. A hotspot is where refactoring pays off most, not proof of a
// defect; high coupling between a test and its subject is expected (Tornhill).
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SOURCE_PATTERN = /^(?:modules|executors|runtime|kernel|surfaces|packages)\/.*\.(?:ts|tsx|mts|cts)$/;
const TEST_OR_GENERATED_PATTERN =
  /(?:^|\/)(?:tests?|__tests__|fixtures)(?:\/|$)|\.(?:test|spec|contract)\.[cm]?[jt]sx?$|\.d\.ts$|(?:^|\/)(?:dist|build|out|coverage|node_modules)(?:\/|$)/i;
const LOGICAL_OPERATOR_KINDS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.BarBarToken,
]);
const DEFAULT_TOP = 20;
const MIN_COUPLING_REVISIONS = 4;

const isFunctionWithBody = node =>  (ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessor(node) ||
    ts.isSetAccessor(node)) &&
  Boolean(node.body);

export function ownCyclomaticComplexity(fn) {
  let complexity = 1;
  const visit = node => {
    if (isFunctionWithBody(node) && node !== fn) return;
    if (
      ts.isIfStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCatchClause(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCaseClause(node)
    ) {
      complexity += 1;
    }
    if (ts.isBinaryExpression(node) && LOGICAL_OPERATOR_KINDS.has(node.operatorToken.kind)) {
      complexity += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return complexity;
}

export function collectFunctionComplexity(sourceText, fileName) {
  const sourceFile = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const functions = [];
  const visit = node => {
    if (isFunctionWithBody(node)) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      // `const g = () => {}` has no node.name: fall back to the variable that holds it.
      const declaredAs =
        ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name) ? node.parent.name.text : null;
      functions.push({
        file: fileName,
        line: line + 1,
        name: node.name?.getText(sourceFile) ?? declaredAs ?? '<anonymous>',
        complexity: ownCyclomaticComplexity(node),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return functions;
}

// A move out of views still counts towards the same module's production code.
// Subtract the entry point of each function so extracting helpers cannot hide branches.
export function ownershipSummary(lines, functions) {
  const empty = () => ({ files: 0, lines: 0, functions: 0, branches: 0, maximum: 0, atLeast30: 0 });
  const result = { host: empty(), views: empty(), otherModuleCode: empty() };
  const owners = new Map();
  for (const [file, count] of lines) {
    if (!SOURCE_PATTERN.test(file) || TEST_OR_GENERATED_PATTERN.test(file)) continue;
    const owner = file.startsWith('runtime/host/') ? result.host
      : /^modules\/[^/]+\/views\//.test(file) ? result.views
      : file.startsWith('modules/') ? result.otherModuleCode : undefined;
    if (!owner) continue;
    owner.files++;
    owner.lines += count;
    owners.set(file, owner);
  }
  for (const { file, complexity } of functions) {
    const owner = owners.get(file);
    if (!owner) continue;
    owner.functions++;
    owner.branches += complexity - 1;
    owner.maximum = Math.max(owner.maximum, complexity);
    if (complexity >= 30) owner.atLeast30++;
  }
  return result;
}

export function bucketByComplexity(functions) {
  const buckets = { '<=5': 0, '6-10': 0, '11-19': 0, '20-29': 0, '30+': 0 };
  for (const fn of functions) {
    if (fn.complexity >= 30) buckets['30+'] += 1;
    else if (fn.complexity >= 20) buckets['20-29'] += 1;
    else if (fn.complexity >= 11) buckets['11-19'] += 1;
    else if (fn.complexity >= 6) buckets['6-10'] += 1;
    else buckets['<=5'] += 1;
  }
  return buckets;
}

// "entity, coupled, degree, average-revs" rows in the shape of `code-maat -a coupling`.
export function changeCoupling(commits) {
  const revisions = new Map();
  const pairs = new Map();
  for (const files of commits) {
    for (const file of files) revisions.set(file, (revisions.get(file) ?? 0) + 1);
    const sorted = [...files].sort();
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        const key = `${sorted[i]}|${sorted[j]}`;
        pairs.set(key, (pairs.get(key) ?? 0) + 1);
      }
    }
  }
  return [...pairs.entries()]
    .map(([key, revisionsTogether]) => {
      const [left, right] = key.split('|');
      const leftRevisions = revisions.get(left);
      const rightRevisions = revisions.get(right);
      return {
        left,
        right,
        revisionsTogether,
        leftRevisions,
        rightRevisions,
        // Share of the LESS-CHANGED file's commits in which the other one changed too.
        // Saturates at 100% whenever one side never changes alone, so it cannot rank
        // strength on its own: read it next to revisionsTogether and both revision counts.
        couplingPercent: Math.round((revisionsTogether / Math.min(leftRevisions, rightRevisions)) * 100),
      };
    })
    .filter(pair => pair.revisionsTogether >= MIN_COUPLING_REVISIONS)
    // Rank by shared revisions: the percentage saturates and does not separate pairs.
    .sort((a, b) => b.revisionsTogether - a.revisionsTogether || b.couplingPercent - a.couplingPercent);
}

export function hotspots(fileChanges, lineCounts, top = DEFAULT_TOP) {
  return [...fileChanges.entries()]
    .map(([file, changes]) => ({
      file,
      changes,
      lines: lineCounts.get(file) ?? 0,
      // Product, not geometric mean: Tornhill's method reads the overlap of the two proxies.
      score: changes * (lineCounts.get(file) ?? 0),
    }))
    .filter(entry => entry.lines > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, top);
}

// A function is "cross-confirmed" when both independent signals flag its file. Report it
// separately: it is the strongest refactoring hint the two methods can jointly give.
export function crossConfirm(topFunctions, hotspotFiles) {
  const flagged = new Set(hotspotFiles);
  return topFunctions.filter(fn => flagged.has(fn.file));
}

async function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

// `--since <ref>` is the release-oriented window (everything after a tag); `--days` is the
// rolling one. Exported so the wiring is unit-testable without parsing the whole repo.
export function gitLogArgs({ since, days = 30 }) {
  return since
    ? ['log', `${since}..HEAD`, '--format=@@@%H@@@', '--name-only']
    : ['log', `--since=${days} days ago`, 'HEAD', '--format=@@@%H@@@', '--name-only'];
}

export async function buildHotspotReport(root, { since, days = 30, top = DEFAULT_TOP } = {}) {
  // `--since <ref>` is the release-oriented window (everything since the last tag);
  // `--days` is the rolling one. They are mutually exclusive on purpose: a report must be
  // able to say which window it covers, and the change-frequency half is window-dependent.
  const logArgs = gitLogArgs({ since, days });
  const [tracked, log] = await Promise.all([git(root, ['ls-files']), git(root, logArgs)]);

  const isSource = file => SOURCE_PATTERN.test(file) && !TEST_OR_GENERATED_PATTERN.test(file);
  const existing = new Set(tracked.split('\n').filter(isSource));
  const aliveSource = file => isSource(file) && existing.has(file);
  const commits = [];
  const blocks = log.split(/@@@([0-9a-f]{40})@@@/).slice(1);
  for (let i = 0; i < blocks.length; i += 2) {
    // Only files still tracked today: a file deleted since is noise, not a current hotspot.
    commits.push([...new Set(blocks[i + 1].split('\n').map(f => f.trim()).filter(aliveSource))]);
  }

  const fileChanges = new Map();
  for (const files of commits) {
    for (const file of files) fileChanges.set(file, (fileChanges.get(file) ?? 0) + 1);
  }

  const sourceFiles = [...existing];
  const functions = [];
  const lineCounts = new Map();
  for (const file of sourceFiles) {
    let text;
    try {
      text = await readFile(path.join(root, file), 'utf8');
    } catch {
      continue;
    }
    lineCounts.set(file, text ? text.split('\n').length - Number(text.endsWith('\n')) : 0);
    functions.push(...collectFunctionComplexity(text, file));
  }

  const hotspotEntries = hotspots(fileChanges, lineCounts, top);
  const topFunctions = [...functions].sort((a, b) => b.complexity - a.complexity).slice(0, top);
  const confirmed = crossConfirm(topFunctions, hotspotEntries.map(entry => entry.file));

  return {
    window: since ? `since ${since}` : `last ${days}d`,
    windowDays: since ? null : days,
    commits: commits.length,
    sourceFiles: sourceFiles.length,
    functions: functions.length,
    complexityDistribution: bucketByComplexity(functions),
    ownership: ownershipSummary(lineCounts, functions),
    crossConfirmed: confirmed.map(fn => ({
      file: fn.file,
      line: fn.line,
      name: fn.name,
      complexity: fn.complexity,
      changes: fileChanges.get(fn.file) ?? 0,
    })),
    topByComplexity: topFunctions,
    topByHotspot: hotspotEntries,
    topChangeCoupling: changeCoupling(commits).slice(0, top),
  };
}

// Markdown, so a release PR or release notes can paste it verbatim.
function printMarkdown(report) {
  const out = console.log;
  out(`## Architecture hotspots (${report.window})`);
  out('');
  out(`\`${report.commits}\` commits · \`${report.sourceFiles}\` source files · \`${report.functions}\` functions.`);
  out('Information only: a hotspot is where refactoring pays off most, not proof of a defect.');
  out('');
  out('### Cross-confirmed: top-complexity function in a top-hotspot file');
  out('');
  if (report.crossConfirmed.length === 0) {
    out('_None in this window. Both signals must flag the same file; try a wider window._');
    out('');
  } else {
    out('| own complexity | changes | location | function |');
    out('|---:|---:|---|---|');
    for (const fn of report.crossConfirmed) {
      out(`| ${fn.complexity} | ${fn.changes} | \`${fn.file}:${fn.line}\` | \`${fn.name}\` |`);
    }
    out('');
  }
  out('### Own cyclomatic complexity, top functions');
  out('');
  out('| own complexity | location | function |');
  out('|---:|---|---|');
  for (const fn of report.topByComplexity) {
    out(`| ${fn.complexity} | \`${fn.file}:${fn.line}\` | \`${fn.name}\` |`);
  }
  out('');
  out('### Hotspots (changes x lines)');
  out('');
  out('| changes | lines | score | file |');
  out('|---:|---:|---:|---|');
  for (const entry of report.topByHotspot) {
    out(`| ${entry.changes} | ${entry.lines} | ${entry.score} | \`${entry.file}\` |`);
  }
  out('');
  out(`### Change coupling (>= ${MIN_COUPLING_REVISIONS} shared commits)`);
  out('');
  out('100% only means one side never changed alone; read it next to the revision counts.');
  out('');
  out('| shared | left revisions | right revisions | % | pair |');
  out('|---:|---:|---:|---:|---|');
  for (const pair of report.topChangeCoupling) {
    out(`| ${pair.revisionsTogether} | ${pair.leftRevisions} | ${pair.rightRevisions} | ${pair.couplingPercent} | \`${pair.left}\` <-> \`${pair.right}\` |`);
  }
  out('');
  out('### Own-complexity distribution');
  out('');
  out(`\`${JSON.stringify(report.complexityDistribution)}\``);
}

function printReport(report) {
  const pad = (value, width) => String(value).padStart(width);
  const out = console.log;
  out(`hotspot-report: ${report.commits} commits / ${report.sourceFiles} source files / ${report.functions} functions, last ${report.windowDays}d`);
  out(`  own-complexity distribution: ${JSON.stringify(report.complexityDistribution)}`);
  for (const [name, row] of Object.entries(report.ownership)) {
    out(`  ${name}: ${row.lines} lines, ${row.functions} functions, ${row.branches} branches, max ${row.maximum}, 30+ ${row.atLeast30}`);
  }
  out('');
  out(`  cross-confirmed (top-complexity function in a top-hotspot file): ${report.crossConfirmed.length}`);
  for (const fn of report.crossConfirmed) {
    out(`    cc ${pad(fn.complexity, 3)}  changes ${pad(fn.changes, 3)}  ${fn.file}:${fn.line}  ${fn.name}`);
  }
  out('');
  out(`  top ${report.topByComplexity.length} by own cyclomatic complexity`);
  for (const fn of report.topByComplexity) {
    out(`    cc ${pad(fn.complexity, 3)}  ${fn.file}:${fn.line}  ${fn.name}`);
  }
  out('');
  out(`  top ${report.topByHotspot.length} hotspots (changes x lines)`);
  for (const entry of report.topByHotspot) {
    out(`    ${pad(entry.changes, 3)} changes  ${pad(entry.lines, 5)}L  score ${pad(entry.score, 6)}  ${entry.file}`);
  }
  out('');
  out(`  top ${report.topChangeCoupling.length} change couplings (>= ${MIN_COUPLING_REVISIONS} shared commits)`);
  out('    shared   each side changed   %    (100% only means one side never changed alone)');
  for (const pair of report.topChangeCoupling) {
    out(
      `    ${pad(pair.revisionsTogether, 4)}x   ${pad(pair.leftRevisions, 4)} / ${pad(pair.rightRevisions, 4)}      ${pad(pair.couplingPercent, 3)}   ${pair.left}  <->  ${pair.right}`,
    );
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flagsWithValue = new Set(['--days', '--top', '--since']);
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    if (flagsWithValue.has(args[i])) {
      i += 1;
      continue;
    }
    if (!args[i].startsWith('--')) positional.push(args[i]);
  }
  const root = path.resolve(positional[0] ?? fileURLToPath(new URL('..', import.meta.url)));
  const option = name => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const since = option('--since');
  const days = Number(option('--days') ?? 30);
  if (!since && (!Number.isInteger(days) || days <= 0)) {
    console.error('hotspot-report: --days must be a positive integer');
    process.exitCode = 2;
    return;
  }
  const report = await buildHotspotReport(root, { since, days, top: Number(option('--top') ?? DEFAULT_TOP) });
  if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else if (args.includes('--md')) printMarkdown(report);
  else printReport(report);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await main();
