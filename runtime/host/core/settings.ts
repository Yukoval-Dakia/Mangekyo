import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createCredentialVault } from '@mangekyo/executor-connectors';
import { lockLearner, type Db, type DbTransaction } from '@mangekyo/kernel/host-api';
import type { ModelTask } from '@mangekyo/executor-llm-transport/routes';
import { defaultTtsSettings, normalizeTtsSettings, type TtsStoredSettings } from '@mangekyo/executor-llm-transport';
import { readJsonConfig, writeJsonConfig } from '@mangekyo/executor-llm-transport/local-config';
import {
  completeReplacement,
  defaultStored as defaultProviderSettings,
  flatten,
  mergeSettings,
  normalizeSaved,
  providerAccount,
  publicSettings,
  type ProviderAccount,
  type ProviderSettings,
  type StoredSettings,
} from '@mangekyo/executor-llm-transport/settings';
import {
  autoAuthorizeActiveRoute,
  defaultStored as defaultWorkspaceAccess,
  normalizeStored as normalizeWorkspaceAccess,
  providerViews,
  workspaceGrantRevision,
  type StoredRoute,
  type WorkspaceProviderView,
} from '@mangekyo/teaching/workspace-provider-grants';
import { modelRecipientId, studioHost } from './identity.ts';

export { providerAccount, publicSettings } from '@mangekyo/executor-llm-transport/settings';
export type {
  ProviderAccount,
  ProviderProfile,
  ProviderProtocol,
  ProviderSettings,
  McpServer,
} from '@mangekyo/executor-llm-transport/settings';
export { workspaceGrantRevision, type WorkspaceProviderView };

export function createCitationSigner(configured: string | undefined) {
  const secret = configured?.trim();
  if (secret && secret.length < 16) throw new Error('MANGEKYO_CITATION_SECRET 去除首尾空白后至少需要 16 个字符。');
  const key = secret || randomBytes(32);
  return {
    temporary: !secret,
    sign: (payload: string) => createHmac('sha256', key).update(payload).digest('base64url').slice(0, 16),
  };
}

// Importing host helpers must never create files in the user's vault.
let activeSigner = createCitationSigner(process.env.MANGEKYO_CITATION_SECRET);
export const citationSigner = {
  get temporary() { return activeSigner.temporary; },
  sign: (payload: string) => activeSigner.sign(payload),
};

const CITATION_VAULT_NS = 'citation-signer';
const SETTINGS_VAULT_NS = 'llm-providers';
const WORKSPACE_ACCESS_VAULT_NS = 'workspace-access';
type StoredProviderSecrets = {
  readonly providerKeys?: Record<string, string>;
  readonly exaApiKey?: string;
  readonly mcpTokens?: Record<string, string>;
  readonly ttsApiKey?: string;
};

const defaultStored = () => defaultProviderSettings(process.env.MANGEKYO_LLM_BASE_URL, process.env.MANGEKYO_LLM_API_KEY);
const configPath = (env: string | undefined, file: string) => env || join(homedir(), '.config', 'mangekyo', file);
const settingsFile = () => configPath(process.env.MANGEKYO_SETTINGS_FILE, 'provider.json');
const accessFile = () => configPath(process.env.MANGEKYO_WORKSPACE_ACCESS_FILE, 'workspace-access.json');
const vaultFor = (fileEnv: string | undefined) => {
  const dir = process.env.MANGEKYO_VAULT_DIR?.trim() || (fileEnv?.trim() ? join(dirname(fileEnv.trim()), 'vault') : undefined);
  return createCredentialVault(dir ? { dir } : {});
};
const settingsVault = () => vaultFor(process.env.MANGEKYO_SETTINGS_FILE);
const accessVault = () => vaultFor(process.env.MANGEKYO_WORKSPACE_ACCESS_FILE);

export async function initCitationSigner() {
  const configured = process.env.MANGEKYO_CITATION_SECRET?.trim();
  if (configured) {
    activeSigner = createCitationSigner(configured);
    return;
  }
  const vault = settingsVault();
  try {
    activeSigner = await vault.withLock(CITATION_VAULT_NS, async () => {
      const stored = vault.getSync<{ secret: string }>(CITATION_VAULT_NS);
      if (stored && (typeof stored.secret !== 'string' || !/^[a-f0-9]{64}$/.test(stored.secret))) {
        throw new Error('引文签名密钥格式无效。');
      }
      const secret = stored?.secret ?? randomBytes(32).toString('hex');
      if (!stored) vault.setSync(CITATION_VAULT_NS, { secret });
      return createCitationSigner(secret);
    });
  } catch (error) {
    // Never mask vault authentication, format or lock errors as first use.
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT'].includes(code)) throw error;
    activeSigner = createCitationSigner(undefined);
  }
}

const environmentExaApiKey = () =>
  settingsVault().resolveSecretSync('connector:exa', 'apiKey', ['MANGEKYO_EXA_API_KEY', 'EXA_API_KEY']) || '';

async function readStored(vault = settingsVault()) {
  const stored = await readJsonConfig(settingsFile(), defaultStored, normalizeSaved);
  const secrets = vault.getSync<StoredProviderSecrets>(SETTINGS_VAULT_NS);
  // 空串是显式清空（写入 vault 的墓碑），文件里的空串只来自旧版落盘，视为未设置以恢复 env/connector 回退。
  const exaApiKey = secrets?.exaApiKey ?? (stored.exaApiKey || undefined);
  const { exaApiKey: _fileExaApiKey, ...rest } = stored;
  const resolved: StoredSettings = { ...rest, ...(exaApiKey === undefined ? {} : { exaApiKey }) };
  if (!secrets) return { stored: resolved, ttsApiKey: '' };
  return {
    ttsApiKey: secrets.ttsApiKey ?? '',
    stored: {
      ...resolved,
      providers: stored.providers.map(p => ({ ...p, apiKey: secrets.providerKeys?.[p.id] ?? p.apiKey })),
      mcpServers: stored.mcpServers.map(m => (secrets.mcpTokens?.[m.id] !== undefined ? { ...m, token: secrets.mcpTokens[m.id]! } : m)),
    },
  };
}

export const loadSettings = async (task?: ModelTask): Promise<ProviderSettings> =>
  task === 'tts' ? (await readSpeechSettings()).settings : flatten((await readStored()).stored, task, environmentExaApiKey());

type SettingsVault = ReturnType<typeof settingsVault>;
async function persist(vault: SettingsVault, next: StoredSettings, ttsApiKey: string) {
  vault.setSync(SETTINGS_VAULT_NS, {
    providerKeys: Object.fromEntries(next.providers.filter(p => p.apiKey).map(p => [p.id, p.apiKey])),
    mcpTokens: Object.fromEntries(next.mcpServers.filter(m => m.token).map(m => [m.id, m.token!])),
    // undefined 不落墓碑；空串落墓碑，读取时据此区分“未设置”与“显式清空”。
    ...(next.exaApiKey === undefined ? {} : { exaApiKey: next.exaApiKey }),
    ...(ttsApiKey ? { ttsApiKey } : {}),
  });
  const { exaApiKey: _exaApiKey, ...fileSettings } = next;
  await writeJsonConfig(settingsFile(), {
    version: 2,
    ...fileSettings,
    providers: next.providers.map(p => ({ ...p, apiKey: '' })),
    mcpServers: next.mcpServers.map(({ token: _token, ...rest }) => rest),
  });
}

const withSettingsWrite = <T>(run: (vault: SettingsVault) => Promise<T>) => {
  const vault = settingsVault();
  return vault.withLock(SETTINGS_VAULT_NS, () => run(vault));
};

export const saveSettings = (input: Record<string, unknown>) =>
  withSettingsWrite(async vault => {
    const { stored, ttsApiKey } = await readStored(vault).catch(error => {
      if (!completeReplacement(input)) throw error;
      return { stored: defaultStored(), ttsApiKey: vault.getSync<StoredProviderSecrets>(SETTINGS_VAULT_NS)?.ttsApiKey ?? '' };
    });
    const next = mergeSettings(stored, input);
    await persist(vault, next, ttsApiKey);
    return publicSettings(flatten(next, undefined, environmentExaApiKey()));
  });

function withSpeechSettings(update?: (current: TtsStoredSettings, apiKey: string) => { tts: TtsStoredSettings; apiKey: string }) {
  return withSettingsWrite(async vault => {
    let { stored, ttsApiKey } = await readStored(vault);
    const legacyFile = process.env.MANGEKYO_TTS_SETTINGS_FILE?.trim() || join(dirname(settingsFile()), 'tts.json');
    if (resolve(legacyFile) !== resolve(settingsFile())) {
      const legacy = await readJsonConfig<TtsStoredSettings | undefined>(
        legacyFile,
        () => undefined,
        value => stored.tts ?? normalizeTtsSettings(value),
      );
      if (legacy) {
        const legacyVault = createCredentialVault({ dir: join(dirname(legacyFile), 'vault') });
        if (!stored.tts) {
          const key = legacyVault.getSync<{ apiKey?: unknown }>('cloud-tts')?.apiKey;
          if (key !== undefined && typeof key !== 'string') throw new Error('旧语音凭据格式无效。');
          stored = { ...stored, tts: legacy };
          ttsApiKey = ttsApiKey || key?.trim() || '';
          await persist(vault, stored, ttsApiKey);
        }
        legacyVault.deleteSync('cloud-tts');
        await rm(legacyFile, { force: true });
      }
    }
    if (update) {
      const next = update(stored.tts ?? defaultTtsSettings(), ttsApiKey);
      stored = { ...stored, tts: next.tts };
      ttsApiKey = next.apiKey;
      await persist(vault, stored, ttsApiKey);
    }
    return { settings: flatten(stored, 'tts'), ttsApiKey };
  });
}

export const readSpeechSettings = () => withSpeechSettings();
export const updateSpeechSettings = (update: (current: TtsStoredSettings, apiKey: string) => { tts: TtsStoredSettings; apiKey: string }) =>
  withSpeechSettings(update);

export const readWorkspaceAccess = async () => {
  const sealed = accessVault().getSync<Record<string, unknown>>(WORKSPACE_ACCESS_VAULT_NS);
  return sealed ? normalizeWorkspaceAccess(sealed) : readJsonConfig(accessFile(), defaultWorkspaceAccess, normalizeWorkspaceAccess);
};
export const writeWorkspaceAccess = async (access: Awaited<ReturnType<typeof readWorkspaceAccess>>) => {
  accessVault().setSync(WORKSPACE_ACCESS_VAULT_NS, access as unknown as Record<string, unknown>);
};
export const loadWorkspaceAccessRoutes = async (): Promise<Readonly<Record<string, StoredRoute>>> => (await readWorkspaceAccess()).routes;

export async function externalTeachingRecipients() {
  const [settings, stored] = await Promise.all([loadSettings(), readWorkspaceAccess()]);
  return providerViews(settings, stored)
    .filter(v => v.authorized)
    .map(p => ({
      id: modelRecipientId({ providerId: p.id, baseUrl: p.baseUrl, protocol: p.protocol, model: p.model }, stored.routes[p.id]!.revision),
      purpose: 'teaching',
      label: `${p.label} · ${p.model} · ${p.baseUrl}`,
    }));
}

export async function syncWorkspaceRouteAuthorization(settings?: ProviderSettings) {
  const [full, stored] = await Promise.all([settings ?? loadSettings(), readWorkspaceAccess()]);
  const next = autoAuthorizeActiveRoute(full, stored, randomUUID());
  if (next.changed) await writeWorkspaceAccess(next.stored);
}

export async function syncEnvModelWorkspaceAuthorization(): Promise<void> {
  const full = await loadSettings();
  if (process.env.MANGEKYO_LLM_BASE_URL?.trim() || process.env.MANGEKYO_LLM_API_KEY?.trim() || full.apiKey.trim())
    await syncWorkspaceRouteAuthorization(full);
}

export const saveLearnerSettings = (db: Db, input: Record<string, unknown>) =>
  studioHost(db).lockedTx(async () => {
    const saved = await saveSettings(input);
    await syncWorkspaceRouteAuthorization();
    return saved;
  });

export async function freezeProviderAccount(tx: DbTransaction, task?: ModelTask) {
  await lockLearner(tx, tx.learner);
  let settings = await loadSettings(task);
  if (settings.providers.some(p => !p.credentialRevision)) {
    await saveSettings({});
    settings = await loadSettings(task);
  }
  return { settings, account: providerAccount(settings)! };
}

export async function checkProviderAccount(tx: DbTransaction, expected: ProviderAccount, task?: ModelTask) {
  await lockLearner(tx, tx.learner);
  const settings = await loadSettings(task);
  const current = providerAccount(settings);
  return current?.providerId === expected.providerId && current.accountRevision === expected.accountRevision ? settings : undefined;
}
