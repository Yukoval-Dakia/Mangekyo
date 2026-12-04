import { randomUUID } from 'node:crypto';
import {
  createConnectorRegistry,
  createCredentialVault,
  registerBuiltinConnectors,
  type ConnectorFieldSchema,
  type ConnectorRegistry,
  type CredentialVault,
  type SourceConnector,
} from '@mangekyo/executor-connectors';
import type { RoutePack } from './context.ts';
import { RequestError, requestError, sendJson } from './endpoint-kit.ts';
import type { ExternalSourceHost } from './external-source-host.ts';

export interface ConnectorRouteDeps {
  readonly registry: ConnectorRegistry;
  readonly externalSourceHost?: ExternalSourceHost;
  /** Mount plugin-declared legacyRoutePrefix aliases dynamically (zero hardcoded connector names). */
  readonly mountLegacyAliases?: boolean;
}

export function createDefaultConnectorRegistry(vault: CredentialVault = createCredentialVault()): ConnectorRegistry {
  const registry = createConnectorRegistry();
  registerBuiltinConnectors(registry, vault);
  return registry;
}

export function connectorOAuthCallbackPaths(registry: ConnectorRegistry): readonly string[] {
  const paths = new Set<string>();
  for (const connector of registry.list()) {
    paths.add(`/api/connectors/${connector.descriptor.id}/oauth/callback`);
    if (connector.descriptor.legacyRoutePrefix) {
      paths.add(`${connector.descriptor.legacyRoutePrefix.replace(/\/+$/, '')}/oauth/callback`);
    }
  }
  return [...paths];
}

function cookieName(connectorId: string): string {
  return `connector_oauth_${connectorId.replace(/[^a-zA-Z0-9_]/g, '_')}`;
}

function buildCookie(name: string, path: string, value: string, age: number, secure: boolean): string {
  return `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
}

function extractCookie(header: string | undefined, name: string): string {
  if (!header) return '';
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|;\\s*)${escaped}=([a-f0-9-]+)(?:;|$)`).exec(header)?.[1] ?? '';
}

function validateConfigInput(schema: readonly ConnectorFieldSchema[], input: Record<string, unknown>): void {
  for (const field of schema) {
    const value = input[field.key];
    if (value === undefined) continue;
    if (field.type === 'boolean') {
      if (typeof value !== 'boolean') throw new RequestError(400, `配置项 ${field.label} 必须为布尔值。`);
      continue;
    }
    if (typeof value !== 'string') throw new RequestError(400, `配置项 ${field.label} 格式无效。`);
    if (field.type === 'select' && field.options && value && !field.options.some(o => o.value === value)) {
      throw new RequestError(400, `配置项 ${field.label} 选项无效。`);
    }
  }
}

function mapConnectorError(error: unknown, fallbackStatus = 400, fallbackMessage = '连接器操作失败。'): RequestError {
  if (error instanceof RequestError) return error;
  if (error instanceof Error) {
    const rawStatus = Reflect.get(error, 'status');
    const rawCode = Reflect.get(error, 'code');
    const status = typeof rawStatus === 'number' ? rawStatus : fallbackStatus;
    const code = typeof rawCode === 'string' ? rawCode : undefined;
    return new RequestError(status, error.message || fallbackMessage, code);
  }
  return new RequestError(fallbackStatus, fallbackMessage);
}

export function createConnectorRoutePack(deps: ConnectorRouteDeps): RoutePack {
  const { registry, externalSourceHost, mountLegacyAliases = false } = deps;

  function requireConnector(id: string): SourceConnector {
    const found = registry.get(id);
    if (!found) throw new RequestError(404, `未找到连接器：${id}。`);
    return found;
  }

  async function handleSettings(connectorId: string, hostHeader?: string) {
    const connector = requireConnector(connectorId);
    if (externalSourceHost) return externalSourceHost.settings(connectorId, hostHeader);
    const status = await connector.getAuthStatus(hostHeader);
    return { descriptor: connector.descriptor, status };
  }

  async function handleSaveConfig(connectorId: string, input: Record<string, unknown>, hostHeader?: string) {
    const connector = requireConnector(connectorId);
    if (!connector.saveConfig) throw new RequestError(400, '该连接器不支持配置保存。');
    validateConfigInput(connector.descriptor.configSchema, input);
    try { return await connector.saveConfig(input, hostHeader); }
    catch (error) { throw mapConnectorError(error, 400, '连接器配置无效。'); }
  }

  async function handleStartOAuth(
    connectorId: string,
    input: Record<string, unknown>,
    hostHeader: string | undefined,
    callbackPath: string,
    setCookie: (header: string) => void,
  ) {
    const connector = requireConnector(connectorId);
    if (!connector.startOAuth) throw new RequestError(400, '该连接器不支持 OAuth 授权。');
    const mode = typeof input.mode === 'string' ? input.mode : typeof input.connection === 'string' ? input.connection : 'oauth_client';
    const needsBinder = mode === 'oauth_pkce' || mode === 'mcp';
    const binder = needsBinder ? randomUUID() : undefined;
    try {
      const started = await connector.startOAuth(mode, hostHeader, binder, callbackPath);
      if (binder) {
        const cookiePath = (() => { try { return new URL(started.redirectUri).pathname; } catch { return callbackPath; } })();
        setCookie(buildCookie(cookieName(connectorId), cookiePath, binder, 600, started.redirectUri.startsWith('https:')));
        return { authorizeUrl: started.authorizeUrl };
      }
      return started;
    } catch (error) {
      throw mapConnectorError(error, 503, '暂时无法联系外部授权服务。');
    }
  }

  async function handleDisconnect(connectorId: string, input: Record<string, unknown>) {
    const connector = requireConnector(connectorId);
    if (input.confirmed !== true) throw requestError(400, '请确认断开外部连接。');
    if (!connector.disconnect) throw new RequestError(400, '该连接器不支持断开操作。');
    const mode = typeof input.mode === 'string' ? input.mode : typeof input.connection === 'string' ? input.connection : 'api_key';
    try {
      return await connector.disconnect(mode, async activeMode => {
        await externalSourceHost?.clearConnectorLocal?.(connectorId, activeMode);
      });
    } catch (error) {
      throw mapConnectorError(error, 500, '断开连接失败。');
    }
  }

  async function handleCallback(connectorId: string, callbackPath: string, cookieHeader: string | undefined, hostHeader: string | undefined, url: URL) {
    const connector = requireConnector(connectorId);
    const binder = extractCookie(cookieHeader, cookieName(connectorId));
    const outcome = connector.completeOAuth
      ? await connector.completeOAuth(url.searchParams, binder, hostHeader, async mode => {
        await externalSourceHost?.clearConnectorLocal?.(connectorId, mode);
      }, callbackPath).catch(() => ({ ok: false as const, reason: '未能完成外部授权，请重试。' }))
      : { ok: false as const, reason: '该连接器不支持 OAuth 回调。' };
    const slug = encodeURIComponent(connectorId);
    const location = outcome.ok
      ? `/me?section=privacy&${slug}=${outcome.mode === 'rest' ? 'rest-connected' : 'connected'}&connector=${slug}&status=connected&mode=${encodeURIComponent(outcome.mode)}`
      : `/me?section=privacy&${slug}=error&connector=${slug}&status=error&reason=${encodeURIComponent(outcome.reason)}`;
    const secure = !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(url.host);
    return {
      location,
      clearCookie: buildCookie(cookieName(connectorId), callbackPath, '', 0, secure),
    };
  }

  return kit => {
    const { raw, get, post, offline } = kit;

    get('/api/connectors', async (_p, url) => ({
      connectors: await Promise.all(registry.list().map(async c => ({
        descriptor: c.descriptor,
        status: await c.getAuthStatus(url.host),
      }))),
    }));

    get('/api/connectors/:slug/status', async ([id], url) => {
      const connector = requireConnector(id!);
      return {
        descriptor: connector.descriptor,
        connected: connector.hasActiveRemote(),
        status: await connector.getAuthStatus(url.host),
      };
    });
    get('/api/connectors/:slug/settings', ([id], url) => handleSettings(id!, url.host));
    post('/api/connectors/:slug/config', (input, [id], req) => handleSaveConfig(id!, input, req.headers.host));
    post('/api/connectors/:slug/oauth/start', (input, [id], req, res) =>
      handleStartOAuth(id!, input, req.headers.host, `/api/connectors/${id!}/oauth/callback`, v => res.setHeader('Set-Cookie', v)));
    post('/api/connectors/:slug/oauth/disconnect', (input, [id]) => handleDisconnect(id!, input));
    raw('GET', '/api/connectors/:slug/oauth/callback', async (req, res, [id], url) => {
      const result = await handleCallback(id!, `/api/connectors/${id!}/oauth/callback`, req.headers.cookie, req.headers.host, url);
      res.writeHead(302, {
        Location: result.location,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Set-Cookie': result.clearCookie,
      }).end();
    });

    offline('/api/connectors/:slug/selections/(grant|revoke|sync)', (input, _wm, [id, action]) => {
      if (!externalSourceHost?.mutate) throw new RequestError(501, '该连接器未启用选源管理。');
      return externalSourceHost.mutate(id!, action!, input);
    });
    offline('/api/connectors/:slug/sources/:ulid/(purpose|retract)', (input, _wm, [id, sourceId, action]) => {
      if (!externalSourceHost?.mutate) throw new RequestError(501, '该连接器未启用来源管理。');
      return externalSourceHost.mutate(id!, action!, input, sourceId!);
    });
    raw('GET', '/api/connectors/:slug/sources/:ulid', async (_req, res, [id, sourceId], url) => {
      if (!externalSourceHost?.read) throw new RequestError(501, '该连接器未启用来源读取。');
      await externalSourceHost.read(id!, sourceId!, url.searchParams.get('view'), data => sendJson(res, 200, data));
    });
    offline('/api/connectors/:slug/verify', (input, _wm, [id]) => {
      if (!externalSourceHost?.verifyResource) throw new RequestError(501, '该连接器未启用远程核验。');
      return externalSourceHost.verifyResource(id!, input);
    });

    if (mountLegacyAliases) {
      for (const { prefix, connector } of registry.legacyPrefixOwners()) {
        const id = connector.descriptor.id;
        const cbPath = `${prefix}/oauth/callback`;
        get(`${prefix}/settings`, (_p, url) => handleSettings(id, url.host));
        post(`${prefix}/oauth/config`, (input, _p, req) => handleSaveConfig(id, input, req.headers.host));
        post(`${prefix}/oauth/start`, (input, _p, req, res) =>
          handleStartOAuth(id, input, req.headers.host, cbPath, v => res.setHeader('Set-Cookie', v)));
        post(`${prefix}/oauth/disconnect`, input => handleDisconnect(id, input));
        raw('GET', cbPath, async (req, res, _p, url) => {
          const result = await handleCallback(id, cbPath, req.headers.cookie, req.headers.host, url);
          res.writeHead(302, {
            Location: result.location,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'Set-Cookie': result.clearCookie,
          }).end();
        });
        offline(`${prefix}/selections/(grant|revoke|sync)`, (input, _wm, [action]) => {
          if (!externalSourceHost?.mutate) throw new RequestError(501, '该连接器未启用选源管理。');
          return externalSourceHost.mutate(id, action!, input);
        });
        offline(`${prefix}/sources/:ulid/(purpose|retract)`, (input, _wm, [sourceId, action]) => {
          if (!externalSourceHost?.mutate) throw new RequestError(501, '该连接器未启用来源管理。');
          return externalSourceHost.mutate(id, action!, input, sourceId!);
        });
        raw('GET', `${prefix}/sources/:ulid`, async (_req, res, [sourceId], url) => {
          if (!externalSourceHost?.read) throw new RequestError(501, '该连接器未启用来源读取。');
          await externalSourceHost.read(id, sourceId!, url.searchParams.get('view'), data => sendJson(res, 200, data));
        });
        offline(`${prefix}/mcp/verify`, input => {
          if (!externalSourceHost?.verifyResource) throw new RequestError(501, '该连接器未启用远程核验。');
          return externalSourceHost.verifyResource(id, input);
        });
      }
    }
  };
}
