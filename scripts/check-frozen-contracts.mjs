#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_REEXPORT_EXT = /\.(?:[cm]?[jt]sx?)$/i;
const REEXPORT_STMT_RE =
  /^export\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]\s*;?$/;

function normalizeRel(relPath) {
  return relPath.split(path.sep).join('/');
}

function stripLineComments(text) {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('//'));
}

// Detect pure re-export shim files (e.g. `export * from '../../packages/contracts/wire.ts';`)
// so freezing a 1-line wrapper can never silently leave the underlying contract unfrozen.
function findPureReexportTargets(rootDir, relPath, sourceText) {
  if (!CODE_REEXPORT_EXT.test(relPath)) return [];
  const statements = stripLineComments(sourceText);
  if (statements.length === 0) return [];
  const targets = [];
  for (const stmt of statements) {
    const match = REEXPORT_STMT_RE.exec(stmt);
    if (!match) return [];
    const spec = match[1];
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const resolved = path.resolve(rootDir, path.dirname(relPath), spec);
      const targetRel = normalizeRel(path.relative(rootDir, resolved));
      targets.push(targetRel);
    }
  }
  return targets;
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
    const targets = findPureReexportTargets(rootDir, relPath, text);
    for (const targetRel of targets) {
      if (!seen.has(targetRel)) {
        failures.push(
          `hollow frozen re-export "${relPath}": target "${targetRel}" must also be frozen in .swarm-contracts/FROZEN.sha256`,
        );
      }
    }
  }

  return { ok: failures.length === 0, verified: seen.size, failures };
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = await checkFrozenContracts(root);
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
