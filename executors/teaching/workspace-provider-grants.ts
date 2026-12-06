import { isRecord } from '@mangekyo/kernel';
import type { ProviderProfile, ProviderProtocol, ProviderSettings } from '@mangekyo/executor-llm-transport/settings';

export const providerIdentifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
export type StoredRoute = Readonly<{ enabled: boolean; baseUrl: string; protocol: ProviderProtocol; revision: string; credentialRevision?: string }>;
type StoredAccess = Readonly<{ version: 1; routes: Record<string, StoredRoute> }>;
export type WorkspaceProviderView = Readonly<{
  id: string; label: string; model: string; baseUrl: string; protocol: ProviderProtocol;
  active: boolean; authorized: boolean; authorizationStale?: boolean;
}>;

export const defaultStored = (): StoredAccess => ({ version: 1, routes: {} });

export function normalizeStored(value: unknown): StoredAccess {
  if (!isRecord(value)) throw new Error('学习记录访问设置无效。');
  const routes: Record<string, StoredRoute> = {};
  if (isRecord(value.routes)) {
    for (const [id, raw] of Object.entries(value.routes)) {
      if (!providerIdentifier.test(id) || !isRecord(raw) || typeof raw.enabled !== 'boolean') continue;
      if (typeof raw.baseUrl !== 'string' || raw.baseUrl.length > 2000 || /[\u0000-\u001f\u007f]/.test(raw.baseUrl)) continue;
      if (raw.protocol !== 'openai' && raw.protocol !== 'anthropic') continue;
      if (typeof raw.revision !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(raw.revision)) continue;
      routes[id] = {
        enabled: raw.enabled, baseUrl: raw.baseUrl, protocol: raw.protocol, revision: raw.revision,
        ...(typeof raw.credentialRevision === 'string' && providerIdentifier.test(raw.credentialRevision) ? { credentialRevision: raw.credentialRevision } : {}),
      };
    }
  }
  return { version: 1, routes };
}

export function workspaceGrantRevision(routes: Readonly<Record<string, StoredRoute>>, provider: ProviderProfile) {
  const route = routes[provider.id];
  return route?.enabled && route.baseUrl === provider.baseUrl && route.protocol === provider.protocol
    && provider.credentialRevision && route.credentialRevision === provider.credentialRevision ? route.revision : undefined;
}

export function providerViews(settings: ProviderSettings, stored: StoredAccess): WorkspaceProviderView[] {
  return settings.providers.map(provider => {
    const { id, label, model, baseUrl, protocol } = provider;
    const matches = Boolean(workspaceGrantRevision(stored.routes, provider));
    return {
      id, label, model, baseUrl, protocol, active: id === settings.activeProviderId, authorized: matches,
      ...(stored.routes[id]?.enabled && !matches ? { authorizationStale: true } : {}),
    };
  });
}

export function autoAuthorizeActiveRoute(
  settings: ProviderSettings, stored: StoredAccess, revision: string,
): { readonly stored: StoredAccess; readonly changed: boolean } {
  const targetIds = new Set<string>([
    settings.activeProviderId,
    ...Object.values(settings.routes ?? {}).filter((id): id is string => typeof id === 'string' && id.length > 0),
  ]);
  const nextRoutes = { ...stored.routes };
  let changed = false;
  for (const id of targetIds) {
    const target = settings.providers.find(p => p.id === id);
    if (!target?.baseUrl || !target.credentialRevision || workspaceGrantRevision(nextRoutes, target)) continue;
    const existing = nextRoutes[target.id];
    if (existing && !existing.enabled && existing.baseUrl === target.baseUrl && existing.protocol === target.protocol
        && existing.credentialRevision === target.credentialRevision) continue;
    nextRoutes[target.id] = { enabled: true, baseUrl: target.baseUrl, protocol: target.protocol, revision, credentialRevision: target.credentialRevision };
    changed = true;
  }
  return changed ? { stored: { version: 1, routes: nextRoutes }, changed: true } : { stored, changed: false };
}
