import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkFrozenContracts } from './check-frozen-contracts.mjs';

function sha256(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

async function withTempRepo(files, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mangekyo-frozen-'));
  try {
    for (const [rel, text] of Object.entries(files)) {
      const full = path.join(root, rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, text, 'utf8');
    }
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

describe('check-frozen-contracts', () => {
  it('fails when a frozen file is a pure re-export shim whose target is not frozen', async () => {
    const shim = "export type * from '../../packages/contracts/wire.ts';\n";
    const real = 'export type Wire = { id: string };\n';
    const res = await withTempRepo(
      {
        'kernel/src/wire.ts': shim,
        'packages/contracts/wire.ts': real,
        '.swarm-contracts/FROZEN.sha256': `${sha256(shim)}  kernel/src/wire.ts\n`,
      },
      root => checkFrozenContracts(root),
    );
    expect(res.ok).toBe(false);
    expect(res.failures.some(f => f.includes('hollow frozen re-export') && f.includes('packages/contracts/wire.ts'))).toBe(true);
  });

  it('passes when both the re-export shim and its underlying contract file are frozen', async () => {
    const shim = "export * from '../../packages/contracts/wire.ts';\n";
    const real = 'export type Wire = { id: string };\n';
    const res = await withTempRepo(
      {
        'kernel/src/wire.ts': shim,
        'packages/contracts/wire.ts': real,
        '.swarm-contracts/FROZEN.sha256': [
          `${sha256(shim)}  kernel/src/wire.ts`,
          `${sha256(real)}  packages/contracts/wire.ts`,
        ].join('\n') + '\n',
      },
      root => checkFrozenContracts(root),
    );
    expect(res.ok).toBe(true);
    expect(res.verified).toBe(2);
  });

  it('fails on hash mismatch of the underlying contract file', async () => {
    const shim = "export * from '../../packages/contracts/wire.ts';\n";
    const real = 'export type Wire = { id: string };\n';
    const mutated = 'export type Wire = { id: number };\n';
    const res = await withTempRepo(
      {
        'kernel/src/wire.ts': shim,
        'packages/contracts/wire.ts': mutated,
        '.swarm-contracts/FROZEN.sha256': [
          `${sha256(shim)}  kernel/src/wire.ts`,
          `${sha256(real)}  packages/contracts/wire.ts`,
        ].join('\n') + '\n',
      },
      root => checkFrozenContracts(root),
    );
    expect(res.ok).toBe(false);
    expect(res.failures.some(f => f.includes('hash mismatch for packages/contracts/wire.ts'))).toBe(true);
  });
});
