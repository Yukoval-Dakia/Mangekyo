#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import ts from 'typescript';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_REEXPORT_EXT = /\.(?:[cm]?[jt]sx?)$/i;
// MAN-239. This inventory documents reviewed gaps, never substitutes for a digest.
const REVIEWED_GAPS = new Map([
  ['index.ts', '.'], ['answer-control.ts', './answer-control'], ['skill-spec.ts', './skill-spec'],
  ['agent-harness.ts', './agent-harness'], ['json-repair.ts', './json-repair'], ['source-ref.ts', './source-ref'],
]);

function reexportTargets(relPath, sourceText, pureOnly = false) {
  if (!CODE_REEXPORT_EXT.test(relPath)) return [];
  const file = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest);
  const statements = file.statements.filter(node => !ts.isEmptyStatement(node));
  const forwards = statements.filter(node => ts.isExportDeclaration(node) && node.moduleSpecifier);
  if (pureOnly && forwards.length !== statements.length) return [];
  return forwards.flatMap(node => {
    const spec = node.moduleSpecifier.text;
    if (spec.startsWith('.')) return [path.posix.join(path.posix.dirname(relPath), spec)];
    if (spec === '@mangekyo/contracts') return ['packages/contracts/index.ts'];
    if (spec.startsWith('@mangekyo/contracts/')) return [`packages/contracts/${spec.slice('@mangekyo/contracts/'.length)}.ts`];
    return relPath.startsWith('packages/contracts/') ? [spec] : [];
  });
}

const existingForwards = new Map([
  ['executors/agent-platform/agent-runner.ts', 'packages/contracts/agent-harness.ts'],
  ['kernel/src/answer-control-view.ts', 'packages/contracts/answer-control.ts'],
  ['executors/agent-platform/json-repair.ts', 'packages/contracts/json-repair.ts'],
]);

async function auditForwards(rootDir, sources, failures) {
  const scan = async rel => {
    let entries;
    try {
      entries = await readdir(path.join(rootDir, rel), { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (['dist', 'build', 'node_modules', 'coverage', '.turbo', 'test', 'tests', '__tests__'].includes(entry.name)) continue;
      const name = rel + '/' + entry.name;
      if (entry.isDirectory()) await scan(name);
      else if (entry.isFile() && CODE_REEXPORT_EXT.test(name) && !/\.(?:test|spec)\.[^.]+$/.test(name)) {
        const internal = name.startsWith('packages/contracts/');
        const source = await readFile(path.join(rootDir, name), 'utf8');
        if (!internal && !source.includes('contracts')) continue;
        for (const target of reexportTargets(name, source)) {
          const contract = target.startsWith('packages/contracts/') && target.slice('packages/contracts/'.length);
          const legacyIndex = name === 'packages/contracts/index.ts' && contract !== 'json-repair.ts' && contract !== 'index.ts';
          const newGap = REVIEWED_GAPS.has(contract) && !legacyIndex && existingForwards.get(name) !== target;
          if ((internal && !sources.has(contract)) || newGap) {
            failures.push(`unreviewed contract forwarding path: ${name} -> ${target}`);
          }
        }
      }
    }
  };
  await Promise.all(['packages', 'kernel/src', 'modules', 'executors', 'runtime', 'surfaces'].map(scan));
}

async function auditContractSources(rootDir, frozen, failures) {
  const base = 'packages/contracts/';
  const root = path.join(rootDir, base);
  const sources = new Set();
  async function walk(prefix) {
    for (const entry of await readdir(path.join(root, prefix), { withFileTypes: true })) {
      if (['dist', 'node_modules', 'coverage', '.turbo'].includes(entry.name)) continue;
      const name = prefix + entry.name;
      if (entry.isSymbolicLink()) failures.push(`unexpected symlink in contracts: ${name}`);
      else if (entry.isDirectory()) await walk(name + '/');
      else if (CODE_REEXPORT_EXT.test(name) && !/\.(?:test|spec)\.[^.]+$/.test(name)) sources.add(name);
    }
  }
  try {
    await walk('');
  } catch (error) {
    if (error.code === 'ENOENT' && error.path === root) return [];
    throw error;
  }
  await auditForwards(rootDir, sources, failures);
  const unfrozen = [...sources].filter(file => !frozen.has(base + file)).sort();
  for (const file of unfrozen) {
    if (!REVIEWED_GAPS.has(file)) failures.push(`unfrozen contract source: ${base}${file}`);
  }
  const checkTarget = (key, target) => {
    if (target && typeof target === 'object') {
      for (const value of Object.values(target)) checkTarget(key, value);
      return;
    }
    const file = typeof target === 'string' && target.startsWith('./') ? target.slice(2) : '';
    if (!sources.has(file) || (!frozen.has(base + file) && REVIEWED_GAPS.get(file) !== key))
      failures.push(`unreviewed contract export ${key} -> ${target}`);
  };
  const manifest = await readFile(path.join(root, 'package.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (manifest) {
    const exports = JSON.parse(manifest).exports;
    if (!exports || typeof exports !== 'object' || Array.isArray(exports)) failures.push('expected explicit contracts package exports');
    else for (const [key, target] of Object.entries(exports)) checkTarget(key, target);
  }
  return unfrozen.map(name => base + name);
}

export async function checkFrozenContracts(rootDir) {
  const manifestPath = path.join(rootDir, '.swarm-contracts', 'FROZEN.sha256');
  const raw = await readFile(manifestPath, 'utf8');
  const lines = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'));

  if (lines.length === 0) {
    return { ok: false, verified: 0, failures: ['.swarm-contracts/FROZEN.sha256 is empty'] };
  }

  const seen = new Set();
  const failures = [];
  const loadedTexts = new Map();

  for (const line of lines) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!match) {
      failures.push(`invalid manifest line: ${line}`);
      continue;
    }
    const [, expected, relPath] = match;
    if (seen.has(relPath)) {
      failures.push(`duplicate manifest entry: ${relPath}`);
      continue;
    }
    seen.add(relPath);
    try {
      const content = await readFile(path.join(rootDir, relPath));
      const actual = createHash('sha256').update(content).digest('hex');
      if (actual !== expected) {
        failures.push(`hash mismatch for ${relPath}: expected ${expected}, got ${actual}`);
      } else {
        loadedTexts.set(relPath, content.toString('utf8'));
      }
    } catch (error) {
      failures.push(`missing file ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  for (const [relPath, text] of loadedTexts) {
    const targets = reexportTargets(relPath, text, true);
    for (const targetRel of targets) {
      if (!seen.has(targetRel)) {
        failures.push(
          `hollow frozen re-export "${relPath}": target "${targetRel}" must also be frozen in .swarm-contracts/FROZEN.sha256`,
        );
      }
    }
  }

  const unfrozen = await auditContractSources(rootDir, seen, failures);
  return { ok: failures.length === 0, verified: loadedTexts.size, failures, unfrozen };
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = await checkFrozenContracts(root);
  if (result.unfrozen?.length) console.log(`Unfrozen contract sources (${result.unfrozen.length}): ${result.unfrozen.join(', ')}`);
  if (!result.ok) {
    console.error('check-frozen-contracts: FAIL');
    for (const failure of result.failures) console.error(`  ${failure}`);
    process.exit(1);
  }
  console.log(`check-frozen-contracts: OK (${result.verified} frozen contract files verified)`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(error => {
    console.error(error);
    process.exit(2);
  });
}
