import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = relative => readFile(path.join(root, relative), 'utf8');

it('keeps release-meta.json the single declared release version', async () => {
  const meta = JSON.parse(await read('release-meta.json'));
  expect(meta.version).toMatch(/^\d+\.\d+\.\d+$/);
  // Deploy artifacts must not invent their own release number or versioned image tag.
  for (const file of ['deploy/docker-compose.yml', 'deploy/docker-compose.orb.yml', 'deploy/auto-roll-orb.sh', 'deploy/start.sh']) {
    expect(await read(file), file).not.toMatch(/mangekyo-studio:\d+\.\d+\.\d+/);
  }
  const autoRoll = await read('deploy/auto-roll-orb.sh');
  expect(autoRoll).toContain('release-meta.json');
  expect(autoRoll).toContain('MANGEKYO_SOURCE_REBUILD');
  // The workspace package version is a pnpm link placeholder, never the release identity.
  const hostPackage = JSON.parse(await read('runtime/host/package.json'));
  expect(hostPackage).toMatchObject({ private: true, version: '0.0.0' });
});
