import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function mockProviderSettings(overrides: {
  id?: string; name?: string; protocol?: 'openai' | 'anthropic'; baseUrl?: string; apiKey?: string;
  model?: string; reasoningEffort?: 'low' | 'medium' | 'high'; credentialRevision?: string;
  tasks?: Record<string, { providerId: string; model: string; reasoningEffort?: string }>;
} = {}) {
  const id = overrides.id ?? 'default', model = overrides.model ?? 'fixture-model';
  const baseUrl = overrides.baseUrl ?? 'http://127.0.0.1:4000/v1', protocol = overrides.protocol ?? 'openai';
  const provider = { id, label: overrides.name ?? '测试模型', name: overrides.name ?? '测试模型', protocol, baseUrl, apiKey: overrides.apiKey ?? 'k',
    model, reasoningEffort: overrides.reasoningEffort ?? 'high', credentialRevision: overrides.credentialRevision ?? 'rev-1' };
  const route = { providerId: id, model, reasoningEffort: provider.reasoningEffort };
  return {
    activeProviderId: id, baseUrl, apiKey: provider.apiKey, model, protocol, reasoningEffort: provider.reasoningEffort,
    providers: [provider],
    tasks: { companion: route, preparation: route, assessment: route, ...overrides.tasks },
    mcpServers: [], exaApiKey: '', allowSearch: false,
  };
}

export function openStudioTestConfig(prefix: string, environment: Record<string, string> = {}, { intake = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  const settings = join(directory, 'provider.json');
  const access = join(directory, 'access.json');
  const overrides = { MANGEKYO_SETTINGS_FILE: settings, MANGEKYO_WORKSPACE_ACCESS_FILE: access,
    ...(intake ? { MANGEKYO_INTAKE_DATA_DIR: directory } : {}), ...environment };
  const prior = Object.keys(overrides).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, overrides);
  return {
    directory,
    writeSettings: (data: unknown) => writeFileSync(settings, JSON.stringify(data)),
    writeAccess: (data: unknown) => writeFileSync(access, JSON.stringify(data)),
    close() {
      for (const [name, value] of prior) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

export function writeAuthorizedRoute(
  config: ReturnType<typeof openStudioTestConfig>,
  overrides: Parameters<typeof mockProviderSettings>[0] = {},
  revision = 'test-grant',
) {
  const settings = mockProviderSettings(overrides);
  const p = settings.providers[0]!;
  config.writeSettings(settings);
  config.writeAccess({
    version: 1,
    routes: {
      [p.id]: {
        enabled: true, baseUrl: p.baseUrl, protocol: p.protocol,
        credentialRevision: p.credentialRevision, revision,
      },
    },
  });
  return settings;
}
