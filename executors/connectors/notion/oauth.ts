import { createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { assertSafeEndpointUrl, cancelBody, readBoundedText } from '../bounded-http.ts';
import { createCredentialVault, withVaultLock, type CredentialVault } from '../credential-vault.ts';

export const officialNotionEndpoint = 'https://mcp.notion.com/mcp';
const MCP_NAMESPACE = 'connector:notion:mcp';
const REST_NAMESPACE = 'connector:notion:rest';
const REST_FIELDS = ['clientId', 'clientSecret', 'redirectUri', 'accessToken', 'workspaceId', 'workspaceName', 'botId', 'connectedAt'] as const;

type Fields = Record<string, unknown>;
type Server = { issuer: string; authorize: string; token: string; register: string; revoke?: string; requireIssuer: boolean };
type Client = { id: string; redirect: string; resource: string; server: Server };
type Grant = { id: string; access: string; refresh?: string; issued: number; expires?: number; workspaceName?: string; workspaceId?: string };
type McpStore = { client?: Client; grant?: Grant; reauth?: true; disconnecting?: string; revision?: string };
type PendingMcp = { verifier: string; binder: string; expires: number; server: Server; client: Client; revision: string | undefined };
type StoredRest = Record<string, string>;

const pendingMcp = new Map<string, PendingMcp>();
const pendingRest = new Map<string, { redirectUri: string; expires: number }>();

export class NotionOAuthError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
    this.name = 'NotionOAuthError';
  }
}

const nonce = () => randomBytes(32).toString('base64url');
const challenge = (value: string) => createHash('sha256').update(value).digest('base64url');
const text = (value: unknown, max = 4096) =>
  typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : '';
const fields = (value: unknown): Fields => (value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {});
const contains = (value: unknown, item: string) => Array.isArray(value) && value.includes(item);

export const testNotionEndpoint = (): string | undefined => {
  const value = process.env.MANGEKYO_NOTION_MCP_TEST_ORIGIN;
  if (!value) return undefined;
  const url = new URL(value);
  if (!process.env.MANGEKYO_NOTION_TEST_DIR || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
      !url.port || url.port === '4317' || url.port === '55432' || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/mcp') throw new Error('Invalid test Notion fixture');
  return url.href;
};

const resource = () => testNotionEndpoint() ?? officialNotionEndpoint;
const mcpDir = (vault?: CredentialVault) => testNotionEndpoint() ? process.env.MANGEKYO_NOTION_TEST_DIR! : (vault?.dir ?? createCredentialVault().dir);
const mcpVault = (vault?: CredentialVault) => testNotionEndpoint() ? createCredentialVault({ dir: process.env.MANGEKYO_NOTION_TEST_DIR! }) : (vault ?? createCredentialVault());
const restLegacyPath = () => process.env.MANGEKYO_NOTION_OAUTH_FILE || join(homedir(), '.config', 'mangekyo', 'notion-oauth.json');
const restVault = (vault?: CredentialVault) =>
  process.env.MANGEKYO_NOTION_OAUTH_FILE
    ? createCredentialVault({ dir: join(dirname(process.env.MANGEKYO_NOTION_OAUTH_FILE), '.vault') })
    : (vault ?? createCredentialVault());

function readLegacyMcpGrant(): McpStore | null {
  if (testNotionEndpoint()) return null;
  const legacyDir = join(homedir(), '.config', 'mangekyo', 'notion-mcp');
  try {
    const sealed = readFileSync(join(legacyDir, 'grant'));
    const decipher = createDecipheriv('aes-256-gcm', readFileSync(join(legacyDir, 'key')), sealed.subarray(0, 12));
    decipher.setAAD(Buffer.from(resource()));
    decipher.setAuthTag(sealed.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8')) as McpStore;
  } catch { return null; }
}

function readMcpStore(vault?: CredentialVault): McpStore {
  const v = mcpVault(vault);
  const stored = v.getSync<McpStore>(MCP_NAMESPACE, resource());
  if (stored) return stored;
  return readLegacyMcpGrant() ?? {};
}

function writeMcpStore(store: McpStore, vault?: CredentialVault): void {
  mcpVault(vault).setSync(MCP_NAMESPACE, store, resource());
}

function exclusiveMcp<T>(run: () => Promise<T>, vault?: CredentialVault): Promise<T> {
  return withVaultLock(mcpDir(vault), () => new NotionOAuthError('Notion 授权正在更新，请重试。', 503, 'notion_oauth_locked'), run);
}

function sameOrigin(value: unknown, origin: string) {
  const url = new URL(text(value));
  if (url.origin !== origin || url.username || url.password || url.hash) throw new Error('Notion OAuth 端点校验失败。');
  return url.href;
}

async function exchange(url: string, body?: URLSearchParams | Fields) {
  const headers = new Headers({ accept: 'application/json', 'user-agent': 'Mangekyo-Notion-MCP/1.0' });
  if (body) headers.set('content-type', body instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json');
  const response = await fetch(url, {
    redirect: 'error', signal: AbortSignal.timeout(8_000), headers,
    ...(body ? { method: 'POST', body: body instanceof URLSearchParams ? body : JSON.stringify(body) } : {}),
  });
  const raw = await readBoundedText(response, 64 * 1024, () => new Error('Notion OAuth 响应超过上限。'));
  return { ok: response.ok, data: fields(raw && response.headers.get('content-type')?.includes('json') ? JSON.parse(raw) : null) };
}

async function discover(): Promise<Server> {
  const endpoint = resource();
  const origin = new URL(endpoint).origin;
  const probe = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
    headers: {
      accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list',
    },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"Mangekyo","version":"1"}}}}',
  });
  await cancelBody(probe);
  const metadata = /\bresource_metadata="([^"]+)"/i.exec(probe.headers.get('www-authenticate') ?? '')?.[1];
  if (probe.status !== 401 || !metadata) throw new NotionOAuthError('无法确认 Notion MCP 授权资源。', 502, 'notion_oauth_resource_missing');
  const protectedResource = await exchange(sameOrigin(metadata, origin));
  const issuers = protectedResource.data.authorization_servers;
  if (!protectedResource.ok || protectedResource.data.resource !== endpoint || !Array.isArray(issuers)) {
    throw new NotionOAuthError('Notion 授权资源校验失败。', 502, 'notion_oauth_resource_invalid');
  }
  for (const value of issuers.slice(0, 4)) {
    const issuer = text(value);
    try {
      const base = new URL(issuer);
      if ((base.protocol !== 'https:' && !(testNotionEndpoint() && base.protocol === 'http:' && base.hostname === '127.0.0.1' &&
          !['4317', '55432'].includes(base.port))) || base.username || base.password || base.search || base.hash) continue;
      const { ok, data } = await exchange(`${base.origin}/.well-known/oauth-authorization-server${base.pathname === '/' ? '' : base.pathname}`);
      if (!ok || data.issuer !== issuer || !contains(data.code_challenge_methods_supported, 'S256') ||
          (data.token_endpoint_auth_methods_supported !== undefined && !contains(data.token_endpoint_auth_methods_supported, 'none'))) continue;
      return {
        issuer, authorize: sameOrigin(data.authorization_endpoint, base.origin), token: sameOrigin(data.token_endpoint, base.origin),
        register: sameOrigin(data.registration_endpoint, base.origin), requireIssuer: data.authorization_response_iss_parameter_supported === true,
        ...(data.revocation_endpoint ? { revoke: sameOrigin(data.revocation_endpoint, base.origin) } : {}),
      };
    } catch { continue; }
  }
  throw new NotionOAuthError('Notion 授权服务器元数据校验失败。', 502, 'notion_oauth_metadata_invalid');
}

function callbackUrl(host: string | undefined, path = '/api/notion/oauth/callback') {
  if (!host || !/^(?:[a-z0-9.-]+|\[::1\])(?::\d{1,5})?$/i.test(host)) {
    throw new NotionOAuthError('Notion 回调地址无效。', 400, 'notion_oauth_redirect_invalid');
  }
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host);
  return new URL(`${local ? 'http' : 'https'}://${host}${path}`).href;
}

function parseTokens(data: Fields, id: string, prior?: Grant): Grant {
  const access = text(data.access_token);
  const refresh = text(data.refresh_token) || prior?.refresh;
  const lifetime = data.expires_in;
  if (!/^[\x21-\x7e]+$/.test(access) || text(data.token_type).toLowerCase() !== 'bearer' ||
      (data.refresh_token !== undefined && !text(data.refresh_token)) ||
      (lifetime !== undefined && (typeof lifetime !== 'number' || !Number.isSafeInteger(lifetime) || lifetime <= 0 || lifetime > 31_536_000))) {
    throw new Error('Notion 返回了无效的令牌响应。');
  }
  const workspaceName = prior?.workspaceName ?? text(data.workspace_name, 256);
  const workspaceId = prior?.workspaceId ?? text(data.workspace_id, 128);
  const issued = Date.now();
  return {
    id, access, issued,
    ...(refresh ? { refresh } : {}),
    ...(lifetime === undefined ? {} : { expires: issued + lifetime * 1000 }),
    ...(workspaceName ? { workspaceName } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
}

export async function startNotionOAuth(host: string | undefined, binder: string, vault?: CredentialVault, callbackPath = '/api/notion/oauth/callback') {
  const redirect = callbackUrl(host, callbackPath);
  const endpoint = resource();
  const server = await discover();
  return exclusiveMcp(async () => {
    const store = readMcpStore(vault);
    if (store.disconnecting) throw new NotionOAuthError('请先完成断开 Notion MCP 连接。', 409, 'notion_oauth_disconnecting');
    let client = store.client;
    if (client?.redirect !== redirect || client.resource !== endpoint || client.server.issuer !== server.issuer) {
      if (store.grant) throw new NotionOAuthError('Notion MCP 连接已绑定到另一个回调地址或发行方。', 409, 'notion_oauth_redirect_conflict');
      const { ok, data } = await exchange(server.register, {
        client_name: 'Mangekyō', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'], token_endpoint_auth_method: 'none',
      });
      const id = text(data.client_id, 512);
      if (!ok || !id || (data.token_endpoint_auth_method !== undefined && data.token_endpoint_auth_method !== 'none')) {
        throw new NotionOAuthError('无法注册 Notion OAuth 客户端。', 502, 'notion_oauth_registration_failed');
      }
      client = { id, redirect, resource: endpoint, server };
      writeMcpStore({ ...store, client }, vault);
    }
    const now = Date.now();
    for (const [state, session] of pendingMcp) if (session.expires <= now || session.binder === binder) pendingMcp.delete(state);
    if (pendingMcp.size >= 32) throw new Error('Notion 授权会话已满，请稍后重试。');
    const verifier = nonce(), state = `mcp-${nonce()}`;
    pendingMcp.set(state, { verifier, binder, server, client, revision: store.revision, expires: now + 600_000 });
    const authorizationUrl = new URL(server.authorize);
    authorizationUrl.search = new URLSearchParams({
      response_type: 'code', resource: endpoint, client_id: client.id, redirect_uri: redirect, state,
      code_challenge: challenge(verifier), code_challenge_method: 'S256', prompt: 'consent',
    }).toString();
    return { authorizeUrl: authorizationUrl.href, redirectUri: redirect };
  }, vault);
}

export async function completeNotionOAuthCallback(
  params: URLSearchParams, binder: string, host: string | undefined, beforeConnect: () => Promise<unknown>, vault?: CredentialVault, callbackPath = '/api/notion/oauth/callback',
) {
  const state = params.get('state') ?? '';
  return exclusiveMcp(async () => {
    const session = pendingMcp.get(state);
    if (!session || session.binder !== binder) return { ok: false, reason: 'Notion 授权会话无效。' } as const;
    pendingMcp.delete(state);
    const { client, server } = session;
    const issuer = params.get('iss');
    const store = readMcpStore(vault);
    if (store.disconnecting || session.expires <= Date.now() || session.revision !== store.revision || client.id !== store.client?.id ||
        callbackUrl(host, callbackPath) !== client.redirect || client.resource !== resource() ||
        ((server.requireIssuer || issuer !== null) && issuer !== server.issuer)) {
      return { ok: false, reason: 'Notion 授权会话校验失败。' } as const;
    }
    const code = text(params.get('code'));
    if (params.has('error') || !code) return { ok: false, reason: 'Notion 授权未完成。' } as const;
    try {
      const { ok, data } = await exchange(server.token, new URLSearchParams({
        grant_type: 'authorization_code', client_id: client.id, resource: client.resource,
        code, redirect_uri: client.redirect, code_verifier: session.verifier,
      }));
      if (!ok) throw new Error();
      const grant = parseTokens(data, nonce());
      await beforeConnect();
      writeMcpStore({ client: { ...client, server }, grant, revision: nonce() }, vault);
      pendingMcp.clear();
      return { ok: true } as const;
    } catch { return { ok: false, reason: '未能完成 Notion 授权，请重试。' } as const; }
  }, vault);
}

export function notionGrantId(vault?: CredentialVault): string | undefined {
  try { const store = readMcpStore(vault); return store.disconnecting ? undefined : store.grant?.id; }
  catch { return undefined; }
}

export async function resolveNotionAccessToken(id: string, rejected?: string, vault?: CredentialVault): Promise<string> {
  const usable = (grant: Grant) => grant.access !== rejected &&
    (grant.expires === undefined || grant.expires - Date.now() > Math.min(300_000, (grant.expires - grant.issued) / 10));
  const stored = readMcpStore(vault);
  const current = stored.disconnecting ? undefined : stored.grant;
  if (!current || current.id !== id) throw new Error('Notion 连接已变更。');
  if (usable(current)) return current.access;
  return exclusiveMcp(async () => {
    const store = readMcpStore(vault);
    const { client, grant } = store;
    if (store.disconnecting || !grant || grant.id !== id || !client) throw new Error('Notion 连接已变更。');
    if (usable(grant)) return grant.access;
    if (!grant.refresh) {
      writeMcpStore({ client, reauth: true, revision: nonce() }, vault);
      throw new Error('Notion 授权已过期，需要重新连接。');
    }
    const { ok, data } = await exchange(client.server.token, new URLSearchParams({
      grant_type: 'refresh_token', client_id: client.id, resource: client.resource, refresh_token: grant.refresh,
    }));
    if (ok) {
      const updated = parseTokens(data, id, grant);
      writeMcpStore({ ...store, grant: updated }, vault);
      return updated.access;
    }
    if (data.error === 'invalid_grant' || data.error === 'invalid_client') writeMcpStore({ client, reauth: true, revision: nonce() }, vault);
    throw new Error('未能续期 Notion 授权。');
  }, vault);
}

export async function disconnectNotionOAuth(clear: () => Promise<void>, vault?: CredentialVault) {
  const { client, grant, revision } = await exclusiveMcp(async () => {
    const store = readMcpStore(vault);
    const { client, grant } = store;
    pendingMcp.clear();
    if (!store.disconnecting) writeMcpStore({ ...store, disconnecting: nonce() }, vault);
    await clear();
    const nextRevision = nonce();
    writeMcpStore({ ...(client ? { client } : {}), revision: nextRevision }, vault);
    return { client, grant, revision: nextRevision };
  }, vault);
  let remoteRevoked = false;
  if (client && grant && client.server.revoke) {
    try {
      remoteRevoked = (await exchange(client.server.revoke, new URLSearchParams({
        token: grant.refresh ?? grant.access, token_type_hint: grant.refresh ? 'refresh_token' : 'access_token', client_id: client.id,
      }))).ok;
    } catch { /* Local fence already committed. */ }
  }
  return { disconnected: true as const, revision, remoteRevoked };
}

export function getNotionOAuthStatus(vault?: CredentialVault) {
  const store = (() => { try { return readMcpStore(vault); } catch { return { reauth: true } as McpStore; } })();
  const grant = store.grant;
  if (!grant || store.disconnecting) {
    return {
      state: store.disconnecting ? 'disconnecting' : store.reauth ? 'reauth_required' : 'none',
      connected: false, endpoint: officialNotionEndpoint, revision: store.disconnecting ?? store.revision,
    };
  }
  return { state: 'connected', connected: true, workspaceName: grant.workspaceName, endpoint: officialNotionEndpoint, revision: store.revision };
}

// Legacy REST OAuth lane backed by CredentialVault with read-only fallback to notion-oauth.json.
function readRestStore(vault?: CredentialVault): StoredRest {
  const sanitize = (raw: unknown): StoredRest => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    return Object.fromEntries(REST_FIELDS.flatMap(field => {
      const value = text(record[field], field === 'accessToken' ? 4096 : 1024);
      return value ? [[field, value]] : [];
    }));
  };
  try {
    const sealed = restVault(vault).getSync<Record<string, unknown>>(REST_NAMESPACE);
    if (sealed) return sanitize(sealed);
  } catch { /* fall back to legacy plaintext file */ }
  try { return sanitize(JSON.parse(readFileSync(restLegacyPath(), 'utf8'))); }
  catch { return {}; }
}

function writeRestStore(data: StoredRest, vault?: CredentialVault): void {
  restVault(vault).setSync(REST_NAMESPACE, data);
}

function restClient(stored: StoredRest) {
  return {
    id: text(process.env.MANGEKYO_NOTION_OAUTH_CLIENT_ID, 256) || stored.clientId || '',
    secret: text(process.env.MANGEKYO_NOTION_OAUTH_CLIENT_SECRET, 1024) || stored.clientSecret || '',
    redirect: text(process.env.MANGEKYO_NOTION_REDIRECT_URI, 512) || stored.redirectUri || '',
  };
}

const envRestToken = () => text(process.env.MANGEKYO_NOTION_TOKEN, 4096);
export const legacyNotionAccessToken = (vault?: CredentialVault) => readRestStore(vault).accessToken || envRestToken() || undefined;

function restRedirect(host = '127.0.0.1:4317', callbackPath = '/api/notion/oauth/callback') {
  const clean = text(host, 200) || '127.0.0.1:4317';
  const protocol = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(clean) ? 'http' : 'https';
  return `${protocol}://${clean}${callbackPath}`;
}

export function legacyNotionStatus(host?: string, vault?: CredentialVault) {
  const stored = readRestStore(vault), config = restClient(stored), token = stored.accessToken || envRestToken();
  return {
    hasClientConfig: Boolean(config.id && config.secret), connected: Boolean(token),
    authSource: stored.accessToken ? 'oauth' as const : token ? 'env_token' as const : 'none' as const,
    ...(stored.accessToken ? { workspaceName: stored.workspaceName, workspaceId: stored.workspaceId, connectedAt: stored.connectedAt } : {}),
    redirectUri: config.redirect || restRedirect(host),
  };
}

export function legacyNotionSaveConfig(input: Record<string, unknown>, host?: string, vault?: CredentialVault) {
  const prior = readRestStore(vault);
  const id = input.clientId === undefined ? prior.clientId : text(input.clientId, 256);
  const secret = input.clientSecret === undefined ? prior.clientSecret : text(input.clientSecret, 1024);
  if (!id || !secret) throw new Error('请填写有效的 Notion OAuth Client ID 与 Client Secret。');
  let uri = prior.redirectUri;
  if (input.redirectUri !== undefined) {
    const raw = text(input.redirectUri, 512);
    if (raw) {
      try { uri = assertSafeEndpointUrl(raw, { allowLoopbackHttp: true, allowSearch: true }).href; }
      catch { throw new Error('回调地址须为 HTTPS（本机地址允许 HTTP）且不能含凭据。'); }
    } else uri = undefined;
  }
  writeRestStore({ ...prior, clientId: id, clientSecret: secret, ...(uri ? { redirectUri: uri } : {}) }, vault);
  return legacyNotionStatus(host, vault);
}

export function legacyNotionStart(host?: string, vault?: CredentialVault, callbackPath = '/api/notion/oauth/callback') {
  const config = restClient(readRestStore(vault));
  if (!config.id || !config.secret) throw new Error('尚未配置 Notion OAuth Client ID / Secret，请先填写或配置环境变量。');
  const uri = config.redirect || restRedirect(host, callbackPath), now = Date.now();
  for (const [state, pending] of pendingRest) if (pending.expires <= now || pendingRest.size >= 32) pendingRest.delete(state);
  const state = randomBytes(24).toString('base64url');
  pendingRest.set(state, { redirectUri: uri, expires: now + 600_000 });
  const origin = text(process.env.MANGEKYO_NOTION_OAUTH_ORIGIN, 256) || 'https://api.notion.com';
  const url = new URL('/v1/oauth/authorize', origin);
  url.searchParams.set('client_id', config.id);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('owner', 'user');
  url.searchParams.set('redirect_uri', uri);
  url.searchParams.set('state', state);
  return { authorizeUrl: url.href, redirectUri: uri };
}

export async function legacyNotionCallback(params: URLSearchParams, vault?: CredentialVault) {
  const err = text(params.get('error'), 120);
  if (err) return { ok: false as const, reason: err === 'access_denied' ? '已取消 Notion 授权。' : `Notion 授权失败：${err}` };
  const code = text(params.get('code'), 1024), state = text(params.get('state'), 256);
  const pending = pendingRest.get(state);
  pendingRest.delete(state);
  if (!code || !pending || pending.expires <= Date.now()) return { ok: false as const, reason: 'Notion 授权会话已过期或无效，请重新点击登录。' };
  const { id, secret } = restClient(readRestStore(vault));
  if (!id || !secret) return { ok: false as const, reason: '缺少 Notion OAuth 应用凭据。' };
  try {
    const response = await fetch(new URL('/v1/oauth/token', text(process.env.MANGEKYO_NOTION_OAUTH_ORIGIN, 256) || 'https://api.notion.com'), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
      headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`, 'Content-Type': 'application/json', 'Notion-Version': '2026-03-11' },
      body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: pending.redirectUri }),
    });
    const payload = fields(JSON.parse(await readBoundedText(response, 64 * 1024)));
    const token = text(payload.access_token, 4096);
    if (!response.ok || !token) {
      return { ok: false as const, reason: `Notion 换取访问令牌失败：${text(payload.error_description, 200) || text(payload.error, 120) || response.status}` };
    }
    writeRestStore({
      ...readRestStore(vault), accessToken: token, workspaceId: text(payload.workspace_id, 128),
      workspaceName: text(payload.workspace_name, 256), botId: text(payload.bot_id, 128), connectedAt: new Date().toISOString(),
    }, vault);
    return { ok: true as const };
  } catch { return { ok: false as const, reason: '无法完成 Notion OAuth 登录。' }; }
}

export function legacyNotionDisconnect(host?: string, vault?: CredentialVault) {
  const { clientId, clientSecret, redirectUri } = readRestStore(vault);
  writeRestStore({ ...(clientId ? { clientId } : {}), ...(clientSecret ? { clientSecret } : {}), ...(redirectUri ? { redirectUri } : {}) }, vault);
  return legacyNotionStatus(host, vault);
}
