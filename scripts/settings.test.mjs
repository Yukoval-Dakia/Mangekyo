import { aroundEach, describe, expect, it, vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { tempRepoFixture } from './fixtures/temp-repo.mjs';
import { join } from 'node:path';
import { mcpRevision, resolveMcpGrants, routeMatchesInput } from '../runtime/host/core/harness.ts';
import { loadSettings, publicSettings, saveSettings } from '../runtime/host/core/settings.ts';

const withProfile = tempRepoFixture('mangekyo-settings-');

aroundEach(run => withProfile({}, async root => {
  vi.stubEnv('MANGEKYO_SETTINGS_FILE', join(root, 'provider.json'));
  vi.stubEnv('MANGEKYO_VAULT_DIR', join(root, 'vault'));
  for (const name of ['MANGEKYO_EXA_API_KEY', 'EXA_API_KEY', 'MANGEKYO_LLM_BASE_URL', 'MANGEKYO_LLM_API_KEY']) {
    vi.stubEnv(name, '');
  }
  try {
    await run();
  } finally {
    vi.unstubAllEnvs();
  }
}));

describe('unified settings', () => {
  it('migrates legacy settings and keeps keys out of the public response', async () => {
    const legacy = { baseUrl: 'https://legacy.example/v1', apiKey: 'legacy-secret' };
    const previous = { ...legacy, exaApiKey: 'legacy-exa', allowSearch: true };
    await writeFile(process.env.MANGEKYO_SETTINGS_FILE, JSON.stringify(previous));
    const loaded = await loadSettings();
    expect(loaded).toMatchObject({ ...legacy, activeProviderId: 'default' });
    expect(JSON.stringify(publicSettings(loaded))).not.toMatch(/legacy-secret|legacy-exa/);
  });

  it('keeps a key for the same endpoint and clears it when moved', async () => {
    const one = { id: 'one', baseUrl: 'https://one.example/v1' };
    await saveSettings({ providers: [{ ...one, apiKey: 'one-secret' }], activeProviderId: one.id });
    await saveSettings({ providers: [{ ...one, label: 'Renamed' }] });
    expect((await loadSettings()).apiKey).toBe('one-secret');
    await saveSettings({ providers: [{ ...one, baseUrl: 'https://two.example/v1' }] });
    expect((await loadSettings()).apiKey).toBe('');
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
    expect(() => resolveMcpGrants([server], revoked)).toThrow(expect.objectContaining({
      code: 'provider_configuration',
    }));
  });
});
