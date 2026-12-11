import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildDirs } from '../build.ts';

// MAN-240: buildDirs is the sourceBuildId() scope, used as the Temporal worker buildId and
// in the release manifest. An unregistered directory silently freezes the version marker.
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const executorDirs = readdirSync(join(root, 'executors'), { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .map(entry => `executors/${entry.name}`)
  .sort();

describe('sourceBuildId fingerprint scope', () => {
  it('covers every executors/* package directory', () => {
    const uncovered = executorDirs.filter(dir => !buildDirs.some(buildDir => buildDir === dir || buildDir.startsWith(`${dir}/`)));
    expect(uncovered).toEqual([]);
  });

  it('scans every executor package from its root so package.json is fingerprinted', () => {
    const rooted = executorDirs.filter(dir => existsSync(join(root, dir, 'package.json')));
    const missed = rooted.filter(dir => !buildDirs.some(buildDir => dir === buildDir || dir.startsWith(`${buildDir}/`)));
    expect(missed).toEqual([]);
  });

  it('keeps every executors buildDirs entry backed by a real directory', () => {
    const missing = buildDirs.filter(dir => dir.startsWith('executors/') && !existsSync(join(root, dir)));
    expect(missing).toEqual([]);
  });
});
