import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import {
  createConnectorRegistry, createCredentialVault, registerBuiltinConnectors,
  type ConnectorFieldSchema, type ConnectorRegistry, type CredentialVault, type SourceConnector,
} from '@mangekyo/executor-connectors';
import type { RoutePack } from './context.ts';
import { RequestError, requestError, sendJson } from './endpoint-kit.ts';
import type { ExternalSourceHost } from './external-source-host.ts';

export interface ConnectorRouteDeps { readonly registry: ConnectorRegistry; readonly externalSourceHost?: ExternalSourceHost; readonly mountLegacyAliases?: boolean }

export function createDefaultConnectorRegistry(vault: CredentialVault = createCredentialVault()): ConnectorRegistry {
  const registry = createConnectorRegistry();
  registerBuiltinConnectors(registry, vault);
  return registry;
}

export function connectorOAuthCallbackPaths(registry: ConnectorRegistry): readonly string[] {
  const paths = new Set<string>();
  for (const c of registry.list()) {
    paths.add(`/api/connectors/${c.descriptor.id}/oauth/callback`);
    if (c.descriptor.legacyRoutePrefix) paths.add(`${c.descriptor.legacyRoutePrefix.replace(/\/+$/, '')}/oauth/callback`);
  }
  return [...paths];
}

const cookieName = (id: string) => `connector_oauth_${id.replace(/[^a-zA-Z0-9_]/g, '_')}`;
const buildCookie = (name: string, path: string, value: string, age: number, secure: boolean) =>
  `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
const extractCookie = (header: string | undefined, name: string) =>
  !header ? '' : new RegExp(`(?:^|;\\s*)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=([a-f0-9-]+)(?:;|$)`).exec(header)?.[1] ?? '';
const modeOf = (input: Record<string, unknown>, fallback: string) =>
  typeof input.mode === 'string' ? input.mode : typeof input.connection === 'string' ? input.connection : fallback;

function validateConfigInput(schema: readonly ConnectorFieldSchema[], input: Record<string, unknown>): void {
  for (const field of schema) {
    const value = input[field.key];
    if (value === undefined) continue;
    if (field.type === 'boolean') {
      if (typeof value !== 'boolean') throw new RequestError(400, `配置项 ${field.label} 必须为布尔值。`);
      continue;
    }
    if (typeof value !== 'string') throw new RequestError(400, `配置项 ${field.label} 格式无效。`);
    if (field.type === 'select' && field.options && value && !field.options.some(o => o.value === value))
      throw new RequestError(400, `配置项 ${field.label} 选项无效。`);
  }
}

function mapConnectorError(error: unknown, fallbackStatus = 400, fallbackMessage = '连接器操作失败。'): RequestError {
  if (error instanceof RequestError) return error;
  if (error instanceof Error) {
    const status = Reflect.get(error, 'status');
    const code = Reflect.get(error, 'code');
    return new RequestError(typeof status === 'number' ? status : fallbackStatus, error.message || fallbackMessage, typeof code === 'string' ? code : undefined);
  }
  return new RequestError(fallbackStatus, fallbackMessage);
}

const sendRedirect = (res: ServerResponse, result: { location: string; clearCookie: string }): void => {
  res.writeHead(302, { Location: result.location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Set-Cookie': result.clearCookie }).end();
};

export function createConnectorRoutePack({ registry, externalSourceHost, mountLegacyAliases = false }: ConnectorRouteDeps): RoutePack {
  const requireConnector = (id: string): SourceConnector => {
    const found = registry.get(id);
    if (!found) throw new RequestError(404, `未找到连接器：${id}。`);
    return found;
  };
  const requireHost = <K extends 'mutate' | 'read' | 'verifyResource'>(key: K, label: string): NonNullable<ExternalSourceHost[K]> => {
    const fn = externalSourceHost?.[key];
    if (!fn) throw new RequestError(501, `该连接器未启用${label}。`);
    return fn as NonNullable<ExternalSourceHost[K]>;
  };
  const runConnector = async <T>(run: () => Promise<T>, status: number, message: string): Promise<T> => {
    try { return await run(); }
    catch (error) { throw mapConnectorError(error, status, message); }
  };
  const handleSettings = async (id: string, hostHeader?: string) => {
    const connector = requireConnector(id);
    return externalSourceHost ? externalSourceHost.settings(id, hostHeader) : { descriptor: connector.descriptor, status: await connector.getAuthStatus(hostHeader) };
  };
  const handleSaveConfig = (id: string, input: Record<string, unknown>, hostHeader?: string) => {
    const connector = requireConnector(id);
    if (!connector.saveConfig) throw new RequestError(400, '该连接器不支持配置保存。');
    validateConfigInput(connector.descriptor.configSchema, input);
    return runConnector(() => connector.saveConfig!(input, hostHeader), 400, '连接器配置无效。');
  };
  const handleStartOAuth = (id: string, input: Record<string, unknown>, hostHeader: string | undefined, callbackPath: string, setCookie: (h: string) => void) => {
    const connector = requireConnector(id);
    if (!connector.startOAuth) throw new RequestError(400, '该连接器不支持 OAuth 授权。');
    const mode = modeOf(input, 'oauth_client');
    const binder = mode === 'oauth_pkce' || mode === 'mcp' ? randomUUID() : undefined;
    return runConnector(async () => {
      const started = await connector.startOAuth!(mode, hostHeader, binder, callbackPath);
      if (!binder) return started;
      const cookiePath = URL.canParse(started.redirectUri) ? new URL(started.redirectUri).pathname : callbackPath;
      setCookie(buildCookie(cookieName(id), cookiePath, binder, 600, started.redirectUri.startsWith('https:')));
      return { authorizeUrl: started.authorizeUrl };
    }, 503, '暂时无法联系外部授权服务。');
  };
  const handleDisconnect = (id: string, input: Record<string, unknown>) => {
    const connector = requireConnector(id);
    if (input.confirmed !== true) throw requestError(400, '请确认断开外部连接。');
    if (!connector.disconnect) throw new RequestError(400, '该连接器不支持断开操作。');
    return runConnector(() => connector.disconnect!(modeOf(input, 'api_key'), async activeMode => { await externalSourceHost?.clearConnectorLocal?.(id, activeMode); }), 500, '断开连接失败。');
  };
  const handleCallback = async (id: string, callbackPath: string, cookieHeader: string | undefined, hostHeader: string | undefined, url: URL) => {
    const connector = requireConnector(id);
    const binder = extractCookie(cookieHeader, cookieName(id));
    const outcome = connector.completeOAuth
      ? await connector.completeOAuth(url.searchParams, binder, hostHeader, async mode => {
        await externalSourceHost?.clearConnectorLocal?.(id, mode);
      }, callbackPath).catch(() => ({ ok: false as const, reason: '未能完成外部授权，请重试。' }))
      : { ok: false as const, reason: '该连接器不支持 OAuth 回调。' };
    const slug = encodeURIComponent(id);
    const location = outcome.ok
      ? `/me?section=privacy&${slug}=${outcome.mode === 'rest' ? 'rest-connected' : 'connected'}&connector=${slug}&status=connected&mode=${encodeURIComponent(outcome.mode)}`
      : `/me?section=privacy&${slug}=error&connector=${slug}&status=error&reason=${encodeURIComponent(outcome.reason)}`;
    return { location, clearCookie: buildCookie(cookieName(id), callbackPath, '', 0, !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(url.host)) };
  };

  return kit => {
    const { raw, get, post, offline } = kit;
    const mountConnector = (prefix: string, opts: { fixedId?: string; configPath: string; verifyPath: string }) => {
      const idOf = (p: readonly string[]) => opts.fixedId ?? p[0]!;
      const shift = opts.fixedId ? 0 : 1;
      const cbPath = (id: string) => (opts.fixedId ? `${prefix}/oauth/callback` : `/api/connectors/${id}/oauth/callback`);
      get(`${prefix}/settings`, (p, url) => handleSettings(idOf(p), url.host));
      post(`${prefix}${opts.configPath}`, (input, p, req) => handleSaveConfig(idOf(p), input, req.headers.host));
      post(`${prefix}/oauth/start`, (input, p, req, res) => handleStartOAuth(idOf(p), input, req.headers.host, cbPath(idOf(p)), v => res.setHeader('Set-Cookie', v)));
      post(`${prefix}/oauth/disconnect`, (input, p) => handleDisconnect(idOf(p), input));
      raw('GET', `${prefix}/oauth/callback`, async (req, res, p, url) => sendRedirect(res, await handleCallback(idOf(p), cbPath(idOf(p)), req.headers.cookie, req.headers.host, url)));
      offline(`${prefix}/selections/(grant|revoke|sync)`, (input, _wm, p) => requireHost('mutate', '选源管理').call(externalSourceHost, idOf(p), p[shift]!, input));
      offline(`${prefix}/sources/:ulid/(purpose|retract)`, (input, _wm, p) => requireHost('mutate', '来源管理').call(externalSourceHost, idOf(p), p[shift + 1]!, input, p[shift]!));
      raw('GET', `${prefix}/sources/:ulid`, async (_req, res, p, url) => requireHost('read', '来源读取').call(externalSourceHost, idOf(p), p[shift]!, url.searchParams.get('view'), data => sendJson(res, 200, data)));
      offline(`${prefix}${opts.verifyPath}`, (input, _wm, p) => requireHost('verifyResource', '远程核验').call(externalSourceHost, idOf(p), input));
    };

    get('/api/connectors', async (_p, url) => ({
      connectors: await Promise.all(registry.list().map(async c => ({ descriptor: c.descriptor, status: await c.getAuthStatus(url.host) }))),
    }));
    get('/api/connectors/:slug/status', async ([id], url) => {
      const c = requireConnector(id!);
      return { descriptor: c.descriptor, connected: c.hasActiveRemote(), status: await c.getAuthStatus(url.host) };
    });
    mountConnector('/api/connectors/:slug', { configPath: '/config', verifyPath: '/verify' });
    if (mountLegacyAliases) {
      for (const { prefix, connector } of registry.legacyPrefixOwners()) mountConnector(prefix, { fixedId: connector.descriptor.id, configPath: '/oauth/config', verifyPath: '/mcp/verify' });
    }
  };
}
