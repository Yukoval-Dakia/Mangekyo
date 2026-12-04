import type { ProviderProfile, ProviderProtocol, ProviderSettings } from '@mangekyo/executor-llm-transport/settings';

export const providerIdentifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

export type StoredRoute = {
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly protocol: ProviderProtocol;
  readonly revision: string;
  readonly credentialRevision?: string;
};
type StoredAccess = {
  readonly version: 1;
  readonly routes: Record<string, StoredRoute>;
};

export type WorkspaceProviderView = {
  readonly id: string;
  readonly label: string;
  readonly model: string;
  readonly baseUrl: string;
  readonly protocol: ProviderProtocol;
  readonly active: boolean;
  readonly authorized: boolean;
  readonly authorizationStale?: boolean;
};

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function defaultStored(): StoredAccess {
  return { version: 1, routes: {} };
}

export function normalizeStored(value: unknown): StoredAccess {
  const input = object(value);
  if (!input) throw new Error('学习记录访问设置无效。');
  const rawRoutes = object(input.routes);
  const routes: Record<string, StoredRoute> = {};
  if (rawRoutes) {
    for (const [id, raw] of Object.entries(rawRoutes)) {
      if (!providerIdentifier.test(id)) continue;
      const route = object(raw);
      if (!route || typeof route.enabled !== 'boolean') continue;
      if (typeof route.baseUrl !== 'string' || route.baseUrl.length > 2000 || /[\u0000-\u001f\u007f]/.test(route.baseUrl)) continue;
      if (route.protocol !== 'openai' && route.protocol !== 'anthropic') continue;
      if (typeof route.revision !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(route.revision)) continue;
      routes[id] = {
        enabled: route.enabled,
        baseUrl: route.baseUrl,
        protocol: route.protocol,
        revision: route.revision,
        ...(typeof route.credentialRevision === 'string' && providerIdentifier.test(route.credentialRevision)
          ? {credentialRevision: route.credentialRevision} : {}),
      };
    }
  }
  return { version: 1, routes };
}

export function workspaceGrantRevision(routes: Readonly<Record<string, StoredRoute>>, provider: ProviderProfile) {
  const route = routes[provider.id];
  return route?.enabled && route.baseUrl === provider.baseUrl && route.protocol === provider.protocol &&
    provider.credentialRevision && route.credentialRevision === provider.credentialRevision ? route.revision : undefined;
}

export function providerViews(settings: ProviderSettings, stored: StoredAccess): WorkspaceProviderView[] {
  return settings.providers.map(provider => {
    const {id, label, model, baseUrl, protocol} = provider;
    const route = stored.routes[id];
    const matches = Boolean(workspaceGrantRevision(stored.routes, provider));
    return {
      id, label, model, baseUrl, protocol,
      active: id === settings.activeProviderId,
      authorized: matches,
      ...(route?.enabled && !matches ? { authorizationStale: true } : {}),
    };
  });
}

/**
 * Automatically authorize the active model provider when settings are saved,
 * unless the learner explicitly disabled the exact same endpoint/protocol/credential revision.
 */
export function autoAuthorizeActiveRoute(
  settings: ProviderSettings,
  stored: StoredAccess,
  revision: string,
): { readonly stored: StoredAccess; readonly changed: boolean } {
  const targetIds = new Set<string>([
    settings.activeProviderId,
    ...Object.values(settings.routes ?? {}).filter((id): id is string => typeof id === 'string' && id.length > 0),
  ]);
  const nextRoutes = { ...stored.routes };
  let changed = false;
  for (const id of targetIds) {
    const target = settings.providers.find(provider => provider.id === id);
    if (!target || !target.baseUrl || !target.credentialRevision) continue;
    if (workspaceGrantRevision(nextRoutes, target)) continue;
    const existing = nextRoutes[target.id];
    if (
      existing &&
      !existing.enabled &&
      existing.baseUrl === target.baseUrl &&
      existing.protocol === target.protocol &&
      existing.credentialRevision === target.credentialRevision
    ) {
      continue;
    }
    nextRoutes[target.id] = {
      enabled: true,
      baseUrl: target.baseUrl,
      protocol: target.protocol,
      revision,
      credentialRevision: target.credentialRevision,
    };
    changed = true;
  }
  return changed ? { stored: { version: 1, routes: nextRoutes }, changed: true } : { stored, changed: false };
}
