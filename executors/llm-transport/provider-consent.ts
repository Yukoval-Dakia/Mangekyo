import { createHash } from 'node:crypto';
import { LlmTransportError } from './provider.ts';
import type { ProviderSettings as Settings } from './provider-settings.ts';

type StoredTurn = {
  readonly baseUrl: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly protocol?: string;
  readonly providerId?: string;
  readonly accountRevision?: string;
};
type Grants = readonly { readonly id: string; readonly url: string; readonly allowedTools: string[] }[];

export function sameRoute(turn: StoredTurn, settings: Settings) {
  return turn.baseUrl === settings.baseUrl && turn.model === settings.model &&
    (turn.reasoningEffort ?? 'high') === settings.reasoningEffort && (turn.protocol ?? 'openai') === settings.protocol &&
    (turn.providerId ?? 'default') === settings.activeProviderId &&
    (!turn.accountRevision || settings.providers.find(profile => profile.id === settings.activeProviderId)?.credentialRevision === turn.accountRevision);
}

export function sameActiveProvider(left: Settings, right: Settings) {
  return left.activeProviderId === right.activeProviderId && left.baseUrl === right.baseUrl &&
    left.protocol === right.protocol && left.model === right.model && left.reasoningEffort === right.reasoningEffort;
}

export function resolveMcpGrants(grants: Grants, settings: Settings) {
  return grants.map(grant => {
    const server = settings.mcpServers.find(item => item.id === grant.id && item.enabled);
    if (!server || server.url !== grant.url || grant.allowedTools.some(name => !server.allowedTools.includes(name))) {
      throw new LlmTransportError('provider_configuration', '本轮所选的 MCP 服务或工具已变更，请重新选择。');
    }
    return { id: server.id, url: server.url, ...(server.token ? { token: server.token } : {}), allowedTools: grant.allowedTools };
  });
}

export function mcpRevision(grants: Grants, settings: Settings) {
  const versions = grants.map(({ id }) => [id, settings.mcpServers.find(server => server.id === id)?.credentialRevision]);
  return createHash('sha256').update(JSON.stringify(versions)).digest('hex');
}

export function routeMatchesInput(input: unknown, settings: Pick<Settings, 'activeProviderId' | 'protocol' | 'baseUrl' | 'model' | 'reasoningEffort'>) {
  if (input === undefined) return true;
  if (!input || typeof input !== 'object') return false;
  const route = input as Record<string, unknown>;
  return route.providerId === settings.activeProviderId && route.protocol === settings.protocol &&
    route.baseUrl === settings.baseUrl && route.model === settings.model && route.reasoningEffort === settings.reasoningEffort;
}
