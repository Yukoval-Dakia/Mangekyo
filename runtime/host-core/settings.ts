import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

function environmentExaApiKey() {
  return process.env.MANGEKYO_EXA_API_KEY || process.env.EXA_API_KEY || '';
}

const readStored = () => readJsonConfig(settingsFile(), defaultStored, normalizeSaved);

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
    await writeJsonConfig(settingsFile(), { version: 2, ...next });
    return publicSettings(flatten(next, undefined, environmentExaApiKey()));
  });
  updating = update.catch(() => {});
  return update;
}

const accessFile = () => process.env.MANGEKYO_WORKSPACE_ACCESS_FILE || join(homedir(), '.config', 'mangekyo', 'workspace-access.json');
export const readWorkspaceAccess = () => readJsonConfig(accessFile(), defaultWorkspaceAccess, normalizeWorkspaceAccess);
export const writeWorkspaceAccess = (access: Awaited<ReturnType<typeof readWorkspaceAccess>>) => writeJsonConfig(accessFile(), access);

export async function loadWorkspaceAccessRoutes(): Promise<Readonly<Record<string, StoredRoute>>> {
  return (await readWorkspaceAccess()).routes;
}

export async function notionTeachingRecipients() {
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
