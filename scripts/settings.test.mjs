import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCredentialVault } from '../executors/connectors/credential-vault.ts';
import { mcpRevision, resolveMcpGrants, routeMatchesInput } from '../runtime/host/core/harness.ts';
import { loadSettings, publicSettings, saveSettings } from '../runtime/host/core/settings.ts';

let directory = '';
let file = '';
let vaultDirectory = '';
let priorVaultDirectory;

const saveProviders = (providers, values = {}) => saveSettings({providers, ...values});

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mangekyo-settings-'));
  file = join(directory, 'provider.json');
  vaultDirectory = join(directory, 'vault');
  priorVaultDirectory = process.env.MANGEKYO_VAULT_DIR;
  process.env.MANGEKYO_SETTINGS_FILE = file;
  process.env.MANGEKYO_VAULT_DIR = vaultDirectory;
  for (const name of ['MANGEKYO_EXA_API_KEY', 'EXA_API_KEY', 'MANGEKYO_LLM_BASE_URL', 'MANGEKYO_LLM_API_KEY']) {
    process.env[name] = '';
  }
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
  delete process.env.MANGEKYO_SETTINGS_FILE;
  if (priorVaultDirectory === undefined) delete process.env.MANGEKYO_VAULT_DIR;
  else process.env.MANGEKYO_VAULT_DIR = priorVaultDirectory;
});

describe('unified settings', () => {
  it('migrates legacy settings and keeps keys out of the public response', async () => {
    await writeFile(file, JSON.stringify({
      baseUrl: 'https://legacy.example/v1', apiKey: 'legacy-secret', exaApiKey: 'legacy-exa', allowSearch: true,
    }));
    const loaded = await loadSettings();
    expect(loaded).toMatchObject({activeProviderId: 'default', baseUrl: 'https://legacy.example/v1', apiKey: 'legacy-secret'});
    expect(JSON.stringify(publicSettings(loaded))).not.toMatch(/legacy-secret|legacy-exa/);
  });

  it('keeps a key for the same endpoint and clears it when moved', async () => {
    await saveProviders([{id: 'one', baseUrl: 'https://one.example/v1', apiKey: 'one-secret'}], {activeProviderId: 'one'});
    await saveProviders([{id: 'one', baseUrl: 'https://one.example/v1', label: 'Renamed'}]);
    expect((await loadSettings()).apiKey).toBe('one-secret');
    await saveProviders([{id: 'one', baseUrl: 'https://two.example/v1'}]);
    expect((await loadSettings()).apiKey).toBe('');
  });

  it('falls back to env Exa credentials only while no key is explicitly set', async () => {
    process.env.EXA_API_KEY = 'env-exa';
    onTestFinished(() => { process.env.EXA_API_KEY = ''; });
    const saved = await saveSettings({allowSearch: true});
    const loaded = await loadSettings();
    expect(loaded.exaApiKey).toBe('env-exa');
    expect(saved.hasExaKey).toBe(true);
    expect(publicSettings(loaded).hasExaKey).toBe(true);
    expect(await readFile(file, 'utf8')).not.toContain('env-exa');
  });

  it('falls back to connector:exa in the shared vault when settings never stored a key', async () => {
    const vault = createCredentialVault({dir: vaultDirectory});
    vault.setSync('connector:exa', {apiKey: 'connector-exa'});
    process.env.EXA_API_KEY = 'env-exa';
    onTestFinished(() => { process.env.EXA_API_KEY = ''; });
    expect((await loadSettings()).exaApiKey).toBe('connector-exa');
  });

  it('treats a legacy empty exaApiKey on disk as unset', async () => {
    process.env.EXA_API_KEY = 'env-exa';
    onTestFinished(() => { process.env.EXA_API_KEY = ''; });
    await writeFile(file, JSON.stringify({
      version: 2, baseUrl: 'http://127.0.0.1:3425/v1', apiKey: '', exaApiKey: '', allowSearch: true,
    }));
    expect((await loadSettings()).exaApiKey).toBe('env-exa');
  });

  it('keeps an explicit Exa clear distinct from unset and supports re-setting the key', async () => {
    process.env.EXA_API_KEY = 'env-exa';
    onTestFinished(() => { process.env.EXA_API_KEY = ''; });
    createCredentialVault({dir: vaultDirectory}).setSync('connector:exa', {apiKey: 'connector-exa'});
    const cleared = await saveSettings({exaApiKey: ''});
    expect(cleared.hasExaKey).toBe(false);
    expect((await loadSettings()).exaApiKey).toBe('');
    const reset = await saveSettings({exaApiKey: 'reset-exa'});
    expect(reset.hasExaKey).toBe(true);
    expect((await loadSettings()).exaApiKey).toBe('reset-exa');
    expect(await readFile(file, 'utf8')).not.toContain('reset-exa');
  });

  it('resolves task routes and refuses a revoked tool grant', async () => {
    const baseUrl = 'https://shared.example/v1';
    const server = {id: 'library', url: 'https://mcp.example/tools', allowedTools: ['lookup']};
    const saved = await saveSettings({providers: [
      {id: 'a', baseUrl}, {id: 'b', baseUrl, protocol: 'anthropic', model: 'tutor'},
    ], activeProviderId: 'a', routes: {assessment: 'b'}, mcpServers: [server]});
    const selected = await loadSettings('assessment');
    expect(selected.activeProviderId).toBe('b');
    expect(routeMatchesInput({providerId: 'a', baseUrl, protocol: saved.protocol,
      model: saved.model, reasoningEffort: saved.reasoningEffort}, selected)).toBe(false);
    expect(resolveMcpGrants([server], selected)).toEqual([server]);
    await saveSettings({mcpServers: [{...server, token: 'rotated', allowedTools: []}]});
    const revoked = await loadSettings();
    expect(mcpRevision([server], revoked)).not.toBe(mcpRevision([server], selected));
    expect(() => resolveMcpGrants([server], revoked)).toThrow();
  });
});
