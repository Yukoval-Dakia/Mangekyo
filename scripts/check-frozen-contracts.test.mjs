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

describe('MAN-239 contract coverage', () => {
  const contents = 'export const v = 1;';
  const base = {
    '.swarm-contracts/FROZEN.sha256': `${sha256(contents)}  packages/contracts/wire.ts\n`,
    'packages/contracts/wire.ts': contents,
    'packages/contracts/index.ts': "export * from './wire.ts';",
    'packages/contracts/new.test.ts': 'export const fixture = 1;',
  };
  it('lists known gaps without claiming they are verified', async () => {
    const report = await withTempRepo(base, checkFrozenContracts);
    expect(report).toMatchObject({ ok: true, verified: 1, unfrozen: ['packages/contracts/index.ts'] });
  });
  it('rejects new sources including nested and unexported files', async () => {
    const result = await withTempRepo({ ...base, 'packages/contracts/deep/new.mts': contents }, checkFrozenContracts);
    expect(result.failures.join(' ')).toContain('deep/new.mts');
  });
  it('rejects aliases to unfrozen sources and conditional targets outside the package', async () => {
    const exports = { '.': './index.ts', './alias': './index.ts', './wire': { import: './wire.ts', default: '../other.ts' } };
    const result = await withTempRepo({ ...base, 'packages/contracts/package.json': JSON.stringify({ exports }) }, checkFrozenContracts);
    expect(result.failures.join(' ')).toContain('./alias');
    expect(result.failures.join(' ')).toContain('../other.ts');
  });
  it('rejects new forwarding paths for an unfrozen contract, including an escaped package barrel', async () => {
    const result = await withTempRepo({
      ...base,
      'packages/contracts/answer-control.ts': contents,
      'packages/contracts/index.ts': "export * from './wire.ts'; export * from '../../kernel/src/new.ts'; export * from './json-repair.ts';",
      'packages/contracts/json-repair.ts': contents,
      'kernel/src/new.ts': "export { value } from '@mangekyo/contracts/answer-control';",
      'kernel/src/answer-control-view.ts': "export { value } from '../../packages/contracts/answer-control.ts';",
    }, checkFrozenContracts);
    expect(result.failures.join(' ')).toContain('packages/contracts/index.ts -> kernel/src/new.ts');
    expect(result.failures.join(' ')).toContain('packages/contracts/index.ts -> packages/contracts/json-repair.ts');
    expect(result.failures.join(' ')).toContain('kernel/src/new.ts -> packages/contracts/answer-control.ts');
    expect(result.failures.join(' ')).not.toContain('kernel/src/answer-control-view.ts');
  });
  it('detects a multi-line type barrel even with block comments', async () => {
    const barrel = "/* protocol */ export type {\n A, B\n} from './missing.ts';";
    const result = await withTempRepo({
      'kernel/src/b.ts': barrel,
      '.swarm-contracts/FROZEN.sha256': `${sha256(barrel)}  kernel/src/b.ts\n`,
    }, checkFrozenContracts);
    expect(result.failures.join(' ')).toContain('hollow frozen re-export');
  });
});
