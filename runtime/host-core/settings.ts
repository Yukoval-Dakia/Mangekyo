import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createCredentialVault } from '@mangekyo/executor-connectors';
import { lockLearner, type Db, type DbTransaction } from '../../kernel/src/host-api.ts';
import type { ModelTask } from '@mangekyo/executor-llm-transport/routes';
import { defaultTtsSettings, normalizeTtsSettings, type TtsStoredSettings } from '@mangekyo/executor-llm-transport';
import { readJsonConfig, writeJsonConfig } from '@mangekyo/executor-llm-transport/local-config';
import {
  completeReplacement, defaultStored as defaultProviderSettings, flatten, mergeSettings,
  normalizeSaved, providerAccount, publicSettings, type ProviderAccount, type ProviderSettings, type StoredSettings,
} from '@mangekyo/executor-llm-transport/settings';
import {
  autoAuthorizeActiveRoute, defaultStored as defaultWorkspaceAccess, normalizeStored as normalizeWorkspaceAccess,
  providerViews, workspaceGrantRevision, type StoredRoute, type WorkspaceProviderView,
} from '../../executors/teaching/workspace-provider-grants.ts';
import { modelRecipientId, studioHost } from './identity.ts';

export { providerAccount, publicSettings } from '@mangekyo/executor-llm-transport/settings';
export type { ProviderAccount, ProviderProfile, ProviderProtocol, ProviderSettings, McpServer } from '@mangekyo/executor-llm-transport/settings';
export { workspaceGrantRevision, type WorkspaceProviderView };

const defaultStored = () => defaultProviderSettings(process.env.MANGEKYO_LLM_BASE_URL, process.env.MANGEKYO_LLM_API_KEY);

function settingsFile() {
  return process.env.MANGEKYO_SETTINGS_FILE || join(homedir(), '.config', 'mangekyo', 'provider.json');
}

const SETTINGS_VAULT_NS = 'llm-providers';
const WORKSPACE_ACCESS_VAULT_NS = 'workspace-access';

type StoredProviderSecrets = {
  readonly providerKeys?: Record<string, string>;
  readonly exaApiKey?: string;
  readonly mcpTokens?: Record<string, string>;
  readonly ttsApiKey?: string;
};

const settingsVault = () => {
  const dir = process.env.MANGEKYO_VAULT_DIR?.trim()
    || (process.env.MANGEKYO_SETTINGS_FILE?.trim() ? join(dirname(process.env.MANGEKYO_SETTINGS_FILE.trim()), 'vault') : undefined);
  return createCredentialVault(dir ? { dir } : {});
};

const accessVault = () => {
  const dir = process.env.MANGEKYO_VAULT_DIR?.trim()
    || (process.env.MANGEKYO_WORKSPACE_ACCESS_FILE?.trim() ? join(dirname(process.env.MANGEKYO_WORKSPACE_ACCESS_FILE.trim()), 'vault') : undefined);
  return createCredentialVault(dir ? { dir } : {});
};

function environmentExaApiKey() {
  return settingsVault().resolveSecretSync('connector:exa', 'apiKey', ['MANGEKYO_EXA_API_KEY', 'EXA_API_KEY']) || '';
}

async function readStored(vault = settingsVault()) {
  const stored = await readJsonConfig(settingsFile(), defaultStored, normalizeSaved);
  const secrets = vault.getSync<StoredProviderSecrets>(SETTINGS_VAULT_NS);
  if (!secrets) return { stored, ttsApiKey: '' };
  return {
    ttsApiKey: secrets.ttsApiKey ?? '',
    stored: {
      ...stored,
      exaApiKey: secrets.exaApiKey ?? stored.exaApiKey ?? '',
      providers: stored.providers.map(p => ({ ...p, apiKey: secrets.providerKeys?.[p.id] ?? p.apiKey })),
      mcpServers: stored.mcpServers.map(m => {
        const token = secrets.mcpTokens?.[m.id] ?? m.token;
        return token !== undefined ? { ...m, token } : m;
      }),
    },
  };
}

export async function loadSettings(task?: ModelTask): Promise<ProviderSettings> {
  if (task === 'tts') return (await readSpeechSettings()).settings;
  return flatten((await readStored()).stored, task, environmentExaApiKey());
}

type SettingsVault = ReturnType<typeof settingsVault>;
async function persist(vault: SettingsVault, next: StoredSettings, ttsApiKey: string) {
  const providerKeys = Object.fromEntries(next.providers.filter(p => p.apiKey).map(p => [p.id, p.apiKey]));
  const mcpTokens = Object.fromEntries(next.mcpServers.filter(m => m.token).map(m => [m.id, m.token!]));
  vault.setSync(SETTINGS_VAULT_NS, {
    providerKeys, mcpTokens,
    ...(next.exaApiKey ? { exaApiKey: next.exaApiKey } : {}),
    ...(ttsApiKey ? { ttsApiKey } : {}),
  });
  await writeJsonConfig(settingsFile(), {
    version: 2,
    ...next,
    exaApiKey: '',
    providers: next.providers.map(p => ({ ...p, apiKey: '' })),
    mcpServers: next.mcpServers.map(({ token: _token, ...rest }) => rest),
  });
}

function withSettingsWrite<T>(run: (vault: SettingsVault) => Promise<T>) {
  const vault = settingsVault();
  return vault.withLock(SETTINGS_VAULT_NS, () => run(vault));
}

export function saveSettings(input: Record<string, unknown>) {
  return withSettingsWrite(async vault => {
    const { stored, ttsApiKey } = await readStored(vault).catch(error => {
      if (!completeReplacement(input)) throw error;
      return { stored: defaultStored(), ttsApiKey: vault.getSync<StoredProviderSecrets>(SETTINGS_VAULT_NS)?.ttsApiKey ?? '' };
    });
    const next = mergeSettings(stored, input);
    await persist(vault, next, ttsApiKey);
    return publicSettings(flatten(next, undefined, environmentExaApiKey()));
  });
}

async function readMigratedSpeechSettings(vault: SettingsVault) {
  let state = await readStored(vault);
  const legacyFile = process.env.MANGEKYO_TTS_SETTINGS_FILE?.trim() || join(dirname(settingsFile()), 'tts.json');
  if (resolve(legacyFile) === resolve(settingsFile())) return state;
  const legacy = await readJsonConfig<TtsStoredSettings | undefined>(legacyFile, () => undefined,
    value => state.stored.tts ?? normalizeTtsSettings(value));
  if (!legacy) return state;
  const legacyVault = createCredentialVault({ dir: join(dirname(legacyFile), 'vault') });
  if (!state.stored.tts) {
    const key = legacyVault.getSync<{ apiKey?: unknown }>('cloud-tts')?.apiKey;
    if (key !== undefined && typeof key !== 'string') throw new Error('旧语音凭据格式无效。');
    state = {
      stored: { ...state.stored, tts: legacy },
      ttsApiKey: state.ttsApiKey || key?.trim() || '',
    };
    await persist(vault, state.stored, state.ttsApiKey);
  }
  legacyVault.deleteSync('cloud-tts');
  await rm(legacyFile, { force: true });
  return state;
}

export function readSpeechSettings() {
  return withSettingsWrite(async vault => {
    const { stored, ttsApiKey } = await readMigratedSpeechSettings(vault);
    return { settings: flatten(stored, 'tts'), ttsApiKey };
  });
}

export function updateSpeechSettings(update: (current: TtsStoredSettings, apiKey: string) =>
  { tts: TtsStoredSettings; apiKey: string }) {
  return withSettingsWrite(async vault => {
    const { stored, ttsApiKey } = await readMigratedSpeechSettings(vault);
    const next = update(stored.tts ?? defaultTtsSettings(), ttsApiKey);
    const merged = { ...stored, tts: next.tts };
    await persist(vault, merged, next.apiKey);
    return { settings: flatten(merged, 'tts'), ttsApiKey: next.apiKey };
  });
}

const accessFile = () => process.env.MANGEKYO_WORKSPACE_ACCESS_FILE || join(homedir(), '.config', 'mangekyo', 'workspace-access.json');
export async function readWorkspaceAccess() {
  const sealed = accessVault().getSync<Record<string, unknown>>(WORKSPACE_ACCESS_VAULT_NS);
  if (sealed) return normalizeWorkspaceAccess(sealed);
  return readJsonConfig(accessFile(), defaultWorkspaceAccess, normalizeWorkspaceAccess);
}
export async function writeWorkspaceAccess(access: Awaited<ReturnType<typeof readWorkspaceAccess>>) {
  accessVault().setSync(WORKSPACE_ACCESS_VAULT_NS, access as unknown as Record<string, unknown>);
}

export async function loadWorkspaceAccessRoutes(): Promise<Readonly<Record<string, StoredRoute>>> {
  return (await readWorkspaceAccess()).routes;
}

export async function externalTeachingRecipients() {
  const [settings, stored] = await Promise.all([loadSettings(), readWorkspaceAccess()]);
  return providerViews(settings, stored).filter(view => view.authorized).map(p => ({
    id: modelRecipientId({ providerId: p.id, baseUrl: p.baseUrl, protocol: p.protocol, model: p.model }, stored.routes[p.id]!.revision),
    purpose: 'teaching', label: `${p.label} · ${p.model} · ${p.baseUrl}`,
  }));
}

export async function syncWorkspaceRouteAuthorization(settings?: ProviderSettings) {
  const [full, stored] = await Promise.all([settings ?? loadSettings(), readWorkspaceAccess()]);
  const next = autoAuthorizeActiveRoute(full, stored, randomUUID());
  if (next.changed) await writeWorkspaceAccess(next.stored);
}

/** Auto-syncs env-configured or local default model route authorization on startup so workspaceRevision is immediately available. */
export async function syncEnvModelWorkspaceAuthorization(): Promise<void> {
  const hasEnvModel = Boolean(process.env.MANGEKYO_LLM_BASE_URL?.trim() || process.env.MANGEKYO_LLM_API_KEY?.trim());
  const full = await loadSettings();
  if (!hasEnvModel && !full.apiKey.trim()) return;
  await syncWorkspaceRouteAuthorization(full);
}

export function saveLearnerSettings(db: Db, input: Record<string, unknown>) {
  return studioHost(db).lockedTx(async () => {
    const saved = await saveSettings(input);
    await syncWorkspaceRouteAuthorization();
    return saved;
  });
}

/** Bind a fresh explicitly authorized send to the current account, including legacy settings. */
export async function freezeProviderAccount(tx: DbTransaction, task?: ModelTask) {
  await lockLearner(tx, tx.learner);
  let settings = await loadSettings(task);
  if (settings.providers.some(provider => !provider.credentialRevision)) {
    await saveSettings({});
    settings = await loadSettings(task);
  }
  return { settings, account: providerAccount(settings)! };
}

/** Returns the exact settings to use while the caller still holds the learner lock. */
export async function checkProviderAccount(tx: DbTransaction, expected: ProviderAccount, task?: ModelTask) {
  await lockLearner(tx, tx.learner);
  const settings = await loadSettings(task);
  const current = providerAccount(settings);
  if (current?.providerId === expected.providerId && current.accountRevision === expected.accountRevision) return settings;
  return undefined;
}
