import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createCredentialVault } from '@mangekyo/executor-connectors';
import { mineruToken } from '../intake.ts';

let directory = '';
const prior = new Map<string, string | undefined>();

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mangekyo-man174-mineru-'));
  for (const name of ['MANGEKYO_VAULT_DIR', 'MANGEKYO_SETTINGS_FILE', 'MANGEKYO_MINERU_TOKEN']) {
    prior.set(name, process.env[name]);
    delete process.env[name];
  }
  process.env.MANGEKYO_VAULT_DIR = join(directory, 'vault');
});

afterEach(async () => {
  for (const [name, value] of prior) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  prior.clear();
  await rm(directory, { recursive: true, force: true });
});

const vault = () => createCredentialVault({ dir: join(directory, 'vault') });

it('MAN-174 prefers connector:mineru and falls back to MANGEKYO_MINERU_TOKEN', () => {
  vault().setSync('connector:mineru', { apiKey: 'vault-token' });
  process.env.MANGEKYO_MINERU_TOKEN = 'env-token';
  expect(mineruToken()).toBe('vault-token');
  vault().deleteSync('connector:mineru');
  expect(mineruToken()).toBe('env-token');
});

it('MAN-174 returns undefined when neither the vault nor the env has a token', () => {
  expect(mineruToken()).toBeUndefined();
});

it('MAN-174 ignores the legacy token field that no writer populates', () => {
  vault().setSync('connector:mineru', { token: 'dead-token' });
  expect(mineruToken()).toBeUndefined();
});
