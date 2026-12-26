import { expect, it } from 'vitest';
import { checkStructure } from './check-structure.mjs';
import { check as checkArchive } from './fixtures/structure.mjs';
import { withTempGitRepo, writeFile } from './fixtures/temp-repo.mjs';

const declaration = (n, name = 'x') => 'const ' + name.repeat(n - 'const  = 1;'.length) + ' = 1;';

it('MAN-205 applies the Biome ceiling to edits and new files while preserving pre-existing lines only once', () =>
  withTempGitRepo(async ({ root, commit }) => {
    const write = (name, source) => writeFile(root, name, source + '\n');
    await write('biome.json', JSON.stringify({ formatter: { lineWidth: 140 } }));
    const old = declaration(151);
    await write('kernel/旧例.ts', old);
    await write('kernel/旧例.test.ts', old + '\nconst tail = 1;');
    const baseRef = commit('initial');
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
    for (const location of ['kernel/旧例.test.ts:5', 'kernel/new.test.ts:1', 'kernel/test_width.py:4']) {
      expect(tests.violations.join(' ')).toContain(location + ': 121 chars');
    }
    const archive = await checkArchive({ 'kernel/old.test.ts': old + '\n' });
    expect(archive.stats.overlongTestLines).toBe(0);
    await write('kernel/旧例.ts', old + '\n' + old);
    expect((await check()).stats.semanticRatchets.overlongCodeLines).toBe(1);
    await write('kernel/旧例.ts', declaration(141, 'z'));
    await write('kernel/new.ts', '/* comment */' + declaration(141));
    const broken = await check();
    expect(broken.stats.semanticRatchets.overlongCodeLines).toBe(2);
    expect(broken.violations.join(' ')).toContain('140-char');
    expect(broken.violations.join(' ')).toContain('kernel/new.ts:1');
    commit('edit');
    expect((await check()).stats.semanticRatchets.overlongCodeLines).toBe(2);
    expect((await checkStructure(root, { baseRef: 'missing' })).ok).toBe(false);
  }));
