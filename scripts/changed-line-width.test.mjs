import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { checkStructure } from './check-structure.mjs';

const declaration = (n, name = 'x') => 'const ' + name.repeat(n - 'const  = 1;'.length) + ' = 1;';

it('MAN-205 applies the Biome ceiling to edits and new files while preserving pre-existing lines only once', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'line-width-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (name, source) => writeFile(path.join(root, name), source + '\n');
  try {
    git('init', '-q');
    await mkdir(path.join(root, 'kernel'));
    await write('biome.json', JSON.stringify({ formatter: { lineWidth: 140 } }));
    const old = declaration(151);
    await write('kernel/旧例.ts', old);
    await write('kernel/旧例.test.ts', old + '\nconst tail = 1;');
    git('add', '.');
    git('-c', 'user.name=Local', '-c', 'user.email=local@localhost', 'commit', '-qm', 'initial');
    const baseRef = git('rev-parse', 'HEAD');
    const check = () => checkStructure(root, { baseRef });
    await write('kernel/旧例.ts', [
      declaration(140, 'y'), old, '//'.padEnd(300, 'x'), "const prompt = '" + 'x'.repeat(300) + "';",
    ].join('\n'));
    expect((await check()).violations).toEqual([]);
    await write('kernel/旧例.test.ts', [
      old, declaration(120, 'b'), `const s = '${'a'.repeat(250)}';`, '//'.padEnd(300), declaration(121),
    ].join('\n'));
    await write('kernel/new.test.ts', '/* note */' + declaration(121));
    await write('kernel/test_width.py',
      `s = "${'x'.repeat(180)}"\r\n#${'y'.repeat(180)}\r\n${'w'.repeat(116)} = 1\r\n${'z'.repeat(117)} = 1\r\n`);
    const tests = await check();
    expect(tests.ok).toBe(false);
    expect(tests.stats.overlongTestLines).toBe(3);
    expect(tests.violations.join(' ')).toContain('kernel/旧例.test.ts:5: 121 chars');
    expect(tests.violations.join(' ')).toContain('kernel/new.test.ts:1: 121 chars');
    expect(tests.violations.join(' ')).toContain('kernel/test_width.py:4: 121 chars');
    const archive = await mkdtemp(path.join(tmpdir(), 'line-width-archive-'));
    try {
      await mkdir(path.join(archive, 'kernel'));
      await writeFile(path.join(archive, 'kernel/old.test.ts'), declaration(151) + '\n');
      expect((await checkStructure(archive)).stats.overlongTestLines).toBe(0);
    } finally {
      await rm(archive, { recursive: true, force: true });
    }
    await write('kernel/旧例.ts', old + '\n' + old);
    expect((await check()).stats.semanticRatchets.overlongCodeLines).toBe(1);
    await write('kernel/旧例.ts', declaration(141, 'z'));
    await write('kernel/new.ts', '/* comment */' + declaration(141));
    const broken = await check();
    expect(broken.stats.semanticRatchets.overlongCodeLines).toBe(2);
    expect(broken.violations.join(' ')).toContain('140-char');
    expect(broken.violations.join(' ')).toContain('kernel/new.ts:1');
    git('add', '.');
    git('-c', 'user.name=Local', '-c', 'user.email=local@localhost', 'commit', '-qm', 'edit');
    expect((await check()).stats.semanticRatchets.overlongCodeLines).toBe(2);
    expect((await checkStructure(root, { baseRef: 'missing' })).ok).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
