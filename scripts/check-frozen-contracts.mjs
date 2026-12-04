#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(root, '.swarm-contracts', 'FROZEN.sha256');

async function main() {
  const raw = await readFile(manifestPath, 'utf8');
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0 && !line.startsWith('#'));
  if (lines.length === 0) {
    console.error('check-frozen-contracts: FAIL (.swarm-contracts/FROZEN.sha256 is empty)');
    process.exit(1);
  }
  const seen = new Set();
  const failures = [];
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
      const content = await readFile(path.join(root, relPath));
      const actual = createHash('sha256').update(content).digest('hex');
      if (actual !== expected) {
        failures.push(`hash mismatch for ${relPath}: expected ${expected}, got ${actual}`);
      }
    } catch (error) {
      failures.push(`missing file ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length > 0) {
    console.error('check-frozen-contracts: FAIL');
    for (const failure of failures) console.error(`  ${failure}`);
    process.exit(1);
  }
  console.log(`check-frozen-contracts: OK (${seen.size} frozen contract files verified)`);
}

main().catch(error => {
  console.error(error);
  process.exit(2);
});
