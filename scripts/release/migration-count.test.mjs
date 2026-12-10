import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { kernelMigrationCount } from './migration-count.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCHEMA_SOURCE = readFileSync(path.join(REPO_ROOT, 'kernel/src/schema.ts'), 'utf8');

describe('kernel migration count', () => {
  it('counts every migration entry shape and ignores helper lines', () => {
    const source = [
      'const migrations = [',
      '  tx => runAll(tx, statements),',
      '  migrateDurableWork,',
      '  async tx => {',
      '    await tx.query("CREATE TABLE x (id int)");',
      '  },',
      '  tx => tx.query("ALTER TABLE x ADD COLUMN y int"),',
      '  (tx) => tx.query("SELECT 1"),',
      '] as const;',
    ].join('\n');
    expect(kernelMigrationCount(source)).toBe(5);
  });

  it('fails closed when the array cannot be located', () => {
    expect(() => kernelMigrationCount('const other = []')).toThrow(/migration array/);
  });

  it('matches the current kernel migration array', () => {
    // Bump this number in the same commit that appends a kernel migration.
    expect(kernelMigrationCount(SCHEMA_SOURCE)).toBe(24);
  });
});
