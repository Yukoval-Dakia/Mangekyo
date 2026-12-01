import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withNotionOAuthLock } from './notion-oauth-lock.ts';

export const officialNotionEndpoint = 'https://mcp.notion.com/mcp';
type Fields = Record<string, unknown>;
type Server = { issuer: string; authorize: string; token: string; register: string; revoke?: string; requireIssuer: boolean };
type Client = { id: string; redirect: string; resource: string; server: Server };
type Grant = { id: string; access: string; refresh?: string; issued: number; expires?: number; workspaceName?: string; workspaceId?: string };
type Store = { client?: Client; grant?: Grant; reauth?: true; disconnecting?: string; revision?: string };
type Pending = { verifier: string; binder: string; expires: number; server: Server; client: Client; revision: string | undefined };
const pending = new Map<string, Pending>();
export class NotionOAuthError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) { super(message); }
}
const nonce = () => randomBytes(32).toString('base64url');
const challenge = (value: string) => createHash('sha256').update(value).digest('base64url');
const text = (value: unknown, max = 4096) => typeof value === 'string' && value.length <= max &&
  !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : '';
const fields = (value: unknown): Fields => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
const contains = (value: unknown, item: string) => Array.isArray(value) && value.includes(item);

export const testNotionEndpoint = () => {
  const value = process.env.MANGEKYO_NOTION_MCP_TEST_ORIGIN;
  if (!value) return undefined;
  const url = new URL(value);
  if (!process.env.MANGEKYO_NOTION_TEST_DIR || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
      !url.port || url.port === '4317' || url.port === '55432' || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/mcp') throw new Error('Invalid isolated Notion fixture');
  return url.href;
};
const resource = () => testNotionEndpoint() ?? officialNotionEndpoint;
const directory = () => testNotionEndpoint() ? process.env.MANGEKYO_NOTION_TEST_DIR! : join(homedir(), '.config', 'mangekyo', 'notion-mcp');
const storePath = () => join(directory(), 'grant');
const keyPath = () => join(directory(), 'key');
const missing = (error: unknown) => fields(error).code === 'ENOENT';

function readStore(): Store {
  let sealed: Buffer;
  try { sealed = readFileSync(storePath()); }
  catch (error) { if (missing(error)) return {}; throw error; }
  const decipher = createDecipheriv('aes-256-gcm', readFileSync(keyPath()), sealed.subarray(0, 12));
  decipher.setAAD(Buffer.from(resource()));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8')) as Store;
}

function writeStore(store: Store) {
  let key: Buffer;
  try { key = readFileSync(keyPath()); }
  catch (error) {
    if (!missing(error)) throw error;
    key = randomBytes(32);
    writeFileSync(keyPath(), key, { mode: 0o600, flag: 'wx', flush: true });
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(resource()));
  const body = Buffer.concat([cipher.update(JSON.stringify(store)), cipher.final()]);
  const temporary = `${storePath()}.${nonce()}`;
  try {
    writeFileSync(temporary, Buffer.concat([iv, cipher.getAuthTag(), body]), { mode: 0o600, flag: 'wx', flush: true });
    renameSync(temporary, storePath());
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (!missing(error)) throw error; }
  }
}

function exclusive<T>(run: () => Promise<T>): Promise<T> {
  return withNotionOAuthLock(directory(), () => new NotionOAuthError('Notion 授权正在更新，请重试。', 503, 'notion_oauth_locked'), run);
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
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 64 * 1024) throw new Error('Notion OAuth 响应超过上限。');
      chunks.push(value);
    }
  } finally { await reader?.cancel().catch(() => {}); }
  const raw = Buffer.concat(chunks).toString('utf8');
  return { ok: response.ok, data: fields(raw && response.headers.get('content-type')?.includes('json') ? JSON.parse(raw) : null) };
}

async function discover(): Promise<Server> {
  const endpoint = resource();
  const origin = new URL(endpoint).origin;
  const probe = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"Mangekyo","version":"1"}}}}',
  });
  await probe.body?.cancel();
  const metadata = /\bresource_metadata="([^"]+)"/i.exec(probe.headers.get('www-authenticate') ?? '')?.[1];
  if (probe.status !== 401 || !metadata) throw new NotionOAuthError('无法确认 Notion MCP 授权资源。', 502, 'notion_oauth_resource_missing');
  const protectedResource = await exchange(sameOrigin(metadata, origin));
  const issuers = protectedResource.data.authorization_servers;
  if (!protectedResource.ok || protectedResource.data.resource !== endpoint || !Array.isArray(issuers))
    throw new NotionOAuthError('Notion 授权资源校验失败。', 502, 'notion_oauth_resource_invalid');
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

function callbackUrl(host: string | undefined) {
  if (!host || !/^(?:[a-z0-9.-]+|\[::1\])(?::\d{1,5})?$/i.test(host))
    throw new NotionOAuthError('Notion 回调地址无效。', 400, 'notion_oauth_redirect_invalid');
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host);
  return new URL(`${local ? 'http' : 'https'}://${host}/api/notion/oauth/callback`).href;
}

export async function startNotionOAuth(host: string | undefined, binder: string) {
  const redirect = callbackUrl(host);
  const endpoint = resource();
  const server = await discover();
  return exclusive(async () => {
    const store = readStore();
    if (store.disconnecting) throw new NotionOAuthError('请先完成断开 Notion MCP 连接。', 409, 'notion_oauth_disconnecting');
    let client = store.client;
    if (client?.redirect !== redirect || client.resource !== endpoint || client.server.issuer !== server.issuer) {
      if (store.grant) throw new NotionOAuthError('Notion MCP 连接已绑定到另一个回调地址或发行方。', 409, 'notion_oauth_redirect_conflict');
      const { ok, data } = await exchange(server.register, {
        client_name: 'Mangekyō', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'], token_endpoint_auth_method: 'none',
      });
      const id = text(data.client_id, 512);
      if (!ok || !id || (data.token_endpoint_auth_method !== undefined && data.token_endpoint_auth_method !== 'none'))
        throw new NotionOAuthError('无法注册 Notion OAuth 客户端。', 502, 'notion_oauth_registration_failed');
      client = { id, redirect, resource: endpoint, server };
      writeStore({ ...store, client });
    }
    const now = Date.now();
    for (const [state, session] of pending) if (session.expires <= now || session.binder === binder) pending.delete(state);
    if (pending.size >= 32) throw new Error('Notion 授权会话已满，请稍后重试。');
    const verifier = nonce(), state = `mcp-${nonce()}`;
    pending.set(state, { verifier, binder, server, client, revision: store.revision, expires: now + 600_000 });
    const authorizationUrl = new URL(server.authorize);
    authorizationUrl.search = new URLSearchParams({
      response_type: 'code', resource: endpoint, client_id: client.id, redirect_uri: redirect, state,
      code_challenge: challenge(verifier), code_challenge_method: 'S256', prompt: 'consent',
    }).toString();
    return { authorizeUrl: authorizationUrl.href, redirectUri: redirect };
  });
}

function tokens(data: Fields, id: string, prior?: Grant): Grant {
  const access = text(data.access_token);
  const refresh = text(data.refresh_token) || prior?.refresh;
  const lifetime = data.expires_in;
  if (!/^[\x21-\x7e]+$/.test(access) || text(data.token_type).toLowerCase() !== 'bearer' ||
      (data.refresh_token !== undefined && !text(data.refresh_token)) ||
      (lifetime !== undefined && (typeof lifetime !== 'number' || !Number.isSafeInteger(lifetime) || lifetime <= 0 || lifetime > 31_536_000)))
    throw new Error('Notion 返回了无效的令牌响应。');
  const workspaceName = prior?.workspaceName ?? text(data.workspace_name, 256);
  const workspaceId = prior?.workspaceId ?? text(data.workspace_id, 128);
  const issued = Date.now();
  return { id, access, issued, ...(refresh ? { refresh } : {}), ...(lifetime === undefined ? {} : { expires: issued + lifetime * 1000 }),
    ...(workspaceName ? { workspaceName } : {}), ...(workspaceId ? { workspaceId } : {}) };
}

export async function completeNotionOAuthCallback(params: URLSearchParams, binder: string, host: string | undefined,
  beforeConnect: () => Promise<unknown>) {
  const state = params.get('state') ?? '';
  return exclusive(async () => {
    const session = pending.get(state);
    if (!session || session.binder !== binder) return { ok: false, reason: 'Notion 授权会话无效。' } as const;
    pending.delete(state);
    const { client, server } = session;
    const issuer = params.get('iss');
    const store = readStore();
    if (store.disconnecting || session.expires <= Date.now() || session.revision !== store.revision || client.id !== store.client?.id ||
        callbackUrl(host) !== client.redirect || client.resource !== resource() ||
        ((server.requireIssuer || issuer !== null) && issuer !== server.issuer))
      return { ok: false, reason: 'Notion 授权会话校验失败。' } as const;
    const code = text(params.get('code'));
    if (params.has('error') || !code) return { ok: false, reason: 'Notion 授权未完成。' } as const;
    try {
      const { ok, data } = await exchange(server.token, new URLSearchParams({
        grant_type: 'authorization_code', client_id: client.id, resource: client.resource,
        code, redirect_uri: client.redirect, code_verifier: session.verifier,
      }));
      if (!ok) throw new Error();
      const grant = tokens(data, nonce());
      await beforeConnect();
      writeStore({ client: { ...client, server }, grant, revision: nonce() });
      pending.clear();
      return { ok: true } as const;
    } catch { return { ok: false, reason: '未能完成 Notion 授权，请重试。' } as const; }
  });
}

export function notionGrantId() {
  try { const store = readStore(); return store.disconnecting ? undefined : store.grant?.id; } catch { return undefined; }
}

export async function resolveNotionAccessToken(id: string, rejected?: string) {
  const usable = (grant: Grant) => grant.access !== rejected &&
    (grant.expires === undefined || grant.expires - Date.now() > Math.min(300_000, (grant.expires - grant.issued) / 10));
  const stored = readStore();
  const current = stored.disconnecting ? undefined : stored.grant;
  if (!current || current.id !== id) throw new Error('Notion 连接已变更。');
  if (usable(current)) return current.access;
  return exclusive(async () => {
    const store = readStore();
    const { client, grant } = store;
    if (store.disconnecting || !grant || grant.id !== id || !client) throw new Error('Notion 连接已变更。');
    if (usable(grant)) return grant.access;
    if (!grant.refresh) {
      writeStore({ client, reauth: true, revision: nonce() });
      throw new Error('Notion 授权已过期，需要重新连接。');
    }
    const { ok, data } = await exchange(client.server.token, new URLSearchParams({
      grant_type: 'refresh_token', client_id: client.id, resource: client.resource, refresh_token: grant.refresh,
    }));
    if (ok) {
      const updated = tokens(data, id, grant);
      writeStore({ ...store, grant: updated });
      return updated.access;
    }
    if (data.error === 'invalid_grant' || data.error === 'invalid_client') writeStore({ client, reauth: true, revision: nonce() });
    throw new Error('未能续期 Notion 授权。');
  });
}

export async function disconnectNotionOAuth(clear: () => Promise<void>) {
  const { client, grant, revision } = await exclusive(async () => {
    const store = readStore();
    const { client, grant } = store;
    pending.clear();
    if (!store.disconnecting) writeStore({ ...store, disconnecting: nonce() });
    await clear();
    const revision = nonce();
    writeStore({ ...(client ? { client } : {}), revision });
    return { client, grant, revision };
  });
  let remoteRevoked = false;
  if (client && grant) {
    try {
      if (client.server.revoke) remoteRevoked = (await exchange(client.server.revoke, new URLSearchParams({
        token: grant.refresh ?? grant.access, token_type_hint: grant.refresh ? 'refresh_token' : 'access_token', client_id: client.id,
      }))).ok;
    } catch { /* The local fence is already committed. */ }
  }
  return { disconnected: true, revision, remoteRevoked };
}

export function getNotionOAuthStatus() {
  const store = (() => { try { return readStore(); } catch { return { reauth: true } as Store; } })();
  const grant = store.grant;
  if (!grant || store.disconnecting) return { state: store.disconnecting ? 'disconnecting' : store.reauth ? 'reauth_required' : 'none',
    connected: false, endpoint: officialNotionEndpoint, revision: store.disconnecting ?? store.revision };
  return { state: 'connected', connected: true, workspaceName: grant.workspaceName, endpoint: officialNotionEndpoint, revision: store.revision };
}
