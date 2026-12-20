import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { tempRepoFixture } from './fixtures/temp-repo.mjs';
import { checkFrozenContracts } from './check-frozen-contracts.mjs';

const sha256 = text => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const withTempRepo = tempRepoFixture('mangekyo-frozen-');

describe('frozen re-exports', () => {
  const shim = "export type * from '../../packages/contracts/wire.ts';\n", real = 'export type Wire = { id: string };\n';
  it.each([
    ['hollow frozen re-export', false, real],
    ['hash mismatch for packages/contracts/wire.ts', true, 'export type Wire = { id: number };'],
    [null, true, real],
  ])('checks the underlying source (expected failure %s)', async (error, frozen, contents) => {
    const hashes = [`${sha256(shim)}  kernel/src/wire.ts`];
    if (frozen) hashes.push(`${sha256(real)}  packages/contracts/wire.ts`);
    const report = await withTempRepo({
      'kernel/src/wire.ts': shim, 'packages/contracts/wire.ts': contents,
      '.swarm-contracts/FROZEN.sha256': hashes.join('\n') + '\n',
    }, checkFrozenContracts);
    expect(report.ok).toBe(!error);
    if (error) expect(report.failures.join(' ')).toContain(error);
    else expect(report.verified).toBe(2);
  });
});

describe('MAN-239 contract coverage', () => {
  const contents = 'export const v = 1;';
  const base = {
    '.swarm-contracts/FROZEN.sha256': `${sha256(contents)}  packages/contracts/wire.ts\n`,
    'packages/contracts/wire.ts': contents, 'packages/contracts/index.ts': "export * from './wire.ts';",
    'packages/contracts/new.test.ts': 'export const fixture = 1;',
  };
  it('lists known gaps without claiming they are verified', async () => {
    expect(await withTempRepo(base, checkFrozenContracts))
      .toMatchObject({ ok: true, verified: 1, unfrozen: ['packages/contracts/index.ts'] });
  });
  it('rejects new sources, aliases, and forwarding paths for unfrozen contracts', async () => {
    const check = extra => withTempRepo({ ...base, ...extra }, checkFrozenContracts);
    const exports = { '.': './index.ts', './alias': './index.ts', './wire': { import: './wire.ts', default: '../other.ts' } };
    const aliasReport = (await check({ 'packages/contracts/package.json': JSON.stringify({ exports }) })).failures.join(' ');
    expect([
      (await check({ 'packages/contracts/deep/new.mts': contents })).failures.join(' ').includes('deep/new.mts'),
      aliasReport.includes('./alias'), aliasReport.includes('../other.ts'),
    ]).toEqual([true, true, true]);
    const fwd = (await check({
      'packages/contracts/answer-control.ts': contents, 'packages/contracts/json-repair.ts': contents,
      'packages/contracts/index.ts': [
        "export * from './wire.ts';", "export * from '../../kernel/src/new.ts';", "export * from './json-repair.ts';",
      ].join('\n'),
      'kernel/src/new.ts': "export { value } from '@mangekyo/contracts/answer-control';",
      'kernel/src/answer-control-view.ts': "export { value } from '../../packages/contracts/answer-control.ts';",
    })).failures.join(' ');
    for (const expected of [
      'packages/contracts/index.ts -> kernel/src/new.ts',
      'packages/contracts/index.ts -> packages/contracts/json-repair.ts',
      'kernel/src/new.ts -> packages/contracts/answer-control.ts',
    ]) expect(fwd).toContain(expected);
    expect(fwd).not.toContain('kernel/src/answer-control-view.ts');
  });
  it('detects a multi-line type barrel even with block comments', async () => {
    const barrel = "/* protocol */ export type {\n A, B\n} from './missing.ts';";
    const result = await withTempRepo({
      'kernel/src/b.ts': barrel, '.swarm-contracts/FROZEN.sha256': `${sha256(barrel)}  kernel/src/b.ts\n`,
    }, checkFrozenContracts);
    expect(result.failures.join(' ')).toContain('hollow frozen re-export');
  });
});
