import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createCredentialVault } from '@mangekyo/executor-connectors';
import { lockLearner, type Db, type DbTransaction } from '../../kernel/src/host-api.ts';
import type { ModelTask } from '@mangekyo/executor-llm-transport/routes';
import { readJsonConfig, writeJsonConfig } from '@mangekyo/executor-llm-transport/local-config';
import {
  completeReplacement, defaultStored as defaultProviderSettings, flatten, mergeSettings,
  normalizeSaved, providerAccount, publicSettings, type ProviderAccount, type ProviderSettings,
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

async function readStored() {
  const stored = await readJsonConfig(settingsFile(), defaultStored, normalizeSaved);
  const secrets = settingsVault().getSync<StoredProviderSecrets>(SETTINGS_VAULT_NS);
  if (!secrets) return stored;
  return {
    ...stored,
    exaApiKey: secrets.exaApiKey ?? stored.exaApiKey ?? '',
    providers: stored.providers.map(p => ({ ...p, apiKey: secrets.providerKeys?.[p.id] ?? p.apiKey })),
    mcpServers: stored.mcpServers.map(m => {
      const token = secrets.mcpTokens?.[m.id] ?? m.token;
      return token !== undefined ? { ...m, token } : m;
    }),
  };
}

export async function loadSettings(task?: ModelTask): Promise<ProviderSettings> {
  return flatten(await readStored(), task, environmentExaApiKey());
}

let updating: Promise<unknown> = Promise.resolve();
export function saveSettings(input: Record<string, unknown>) {
  const update = updating.then(async () => {
    const prior = await readStored().catch((error) => {
      if (!completeReplacement(input)) throw error;
      return defaultStored();
    });
    const next = mergeSettings(prior, input);
    const providerKeys = Object.fromEntries(next.providers.filter(p => p.apiKey).map(p => [p.id, p.apiKey]));
    const mcpTokens = Object.fromEntries(next.mcpServers.filter(m => m.token).map(m => [m.id, m.token!]));
    settingsVault().setSync(SETTINGS_VAULT_NS, {
      providerKeys,
      ...(next.exaApiKey ? { exaApiKey: next.exaApiKey } : {}),
      mcpTokens,
    });
    const sanitized = {
      version: 2,
      ...next,
      exaApiKey: '',
      providers: next.providers.map(p => ({ ...p, apiKey: '' })),
      mcpServers: next.mcpServers.map(({ token: _token, ...rest }) => rest),
    };
    await writeJsonConfig(settingsFile(), sanitized);
    return publicSettings(flatten(next, undefined, environmentExaApiKey()));
  });
  updating = update.catch(() => {});
  return update;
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
