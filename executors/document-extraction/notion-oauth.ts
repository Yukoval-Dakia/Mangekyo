import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type StoredNotionOAuth = {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly redirectUri?: string;
  readonly accessToken?: string;
  readonly workspaceId?: string;
  readonly workspaceName?: string;
  readonly botId?: string;
  readonly connectedAt?: string;
};

export type PublicNotionOAuthStatus = {
  readonly hasClientConfig: boolean;
  readonly connected: boolean;
  readonly authSource: 'oauth' | 'env_token' | 'none';
  readonly workspaceName?: string;
  readonly workspaceId?: string;
  readonly connectedAt?: string;
  readonly redirectUri: string;
};

type PendingState = {
  readonly redirectUri: string;
  readonly expiresAt: number;
};

const STATE_TTL_MS = 10 * 60_000;
const MAX_PENDING_STATES = 32;
const pendingStates = new Map<string, PendingState>();

function oauthFilePath(): string {
  return process.env.MANGEKYO_NOTION_OAUTH_FILE || join(homedir(), '.config', 'mangekyo', 'notion-oauth.json');
}

function cleanText(value: unknown, max = 512): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\r\n\u0000-\u001f\u007f]/.test(trimmed)) return '';
  return trimmed;
}

export function readStoredNotionOAuth(): StoredNotionOAuth {
  try {
    const raw = JSON.parse(readFileSync(oauthFilePath(), 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const clientId = cleanText(raw.clientId, 256);
    const clientSecret = cleanText(raw.clientSecret, 1024);
    const redirectUri = cleanText(raw.redirectUri, 512);
    const accessToken = cleanText(raw.accessToken, 4096);
    const workspaceId = cleanText(raw.workspaceId, 128);
    const workspaceName = cleanText(raw.workspaceName, 256);
    const botId = cleanText(raw.botId, 128);
    const connectedAt = cleanText(raw.connectedAt, 64);
    return {
      ...(clientId ? { clientId } : {}),
      ...(clientSecret ? { clientSecret } : {}),
      ...(redirectUri ? { redirectUri } : {}),
      ...(accessToken ? { accessToken } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(workspaceName ? { workspaceName } : {}),
      ...(botId ? { botId } : {}),
      ...(connectedAt ? { connectedAt } : {}),
    };
  } catch {
    return {};
  }
}

function writeStoredNotionOAuth(data: StoredNotionOAuth): void {
  const file = oauthFilePath();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* ignore on non-POSIX */ }
}

function resolveClientConfig(stored = readStoredNotionOAuth()) {
  const clientId = cleanText(process.env.MANGEKYO_NOTION_OAUTH_CLIENT_ID, 256) || stored.clientId || '';
  const clientSecret = cleanText(process.env.MANGEKYO_NOTION_OAUTH_CLIENT_SECRET, 1024) || stored.clientSecret || '';
  const configuredRedirect = cleanText(process.env.MANGEKYO_NOTION_REDIRECT_URI, 512) || stored.redirectUri || '';
  return { clientId, clientSecret, configuredRedirect };
}

export function resolveNotionAccessToken(): string | undefined {
  const stored = readStoredNotionOAuth();
  if (stored.accessToken) return stored.accessToken;
  const envToken = cleanText(process.env.MANGEKYO_NOTION_TOKEN, 4096);
  return envToken || undefined;
}

export function defaultNotionRedirectUri(host = '127.0.0.1:4317'): string {
  const cleanHost = cleanText(host, 200) || '127.0.0.1:4317';
  const proto = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(cleanHost) ? 'http' : 'https';
  return `${proto}://${cleanHost}/api/notion/oauth/callback`;
}

export function getNotionOAuthStatus(host?: string): PublicNotionOAuthStatus {
  const stored = readStoredNotionOAuth();
  const { clientId, clientSecret, configuredRedirect } = resolveClientConfig(stored);
  const envToken = cleanText(process.env.MANGEKYO_NOTION_TOKEN, 4096);
  const hasOAuthToken = Boolean(stored.accessToken);
  const authSource: PublicNotionOAuthStatus['authSource'] = hasOAuthToken
    ? 'oauth'
    : envToken
      ? 'env_token'
      : 'none';
  return {
    hasClientConfig: Boolean(clientId && clientSecret),
    connected: authSource !== 'none',
    authSource,
    ...(authSource === 'oauth' && stored.workspaceName ? { workspaceName: stored.workspaceName } : {}),
    ...(authSource === 'oauth' && stored.workspaceId ? { workspaceId: stored.workspaceId } : {}),
    ...(authSource === 'oauth' && stored.connectedAt ? { connectedAt: stored.connectedAt } : {}),
    redirectUri: configuredRedirect || defaultNotionRedirectUri(host),
  };
}

export function saveNotionOAuthConfig(input: Record<string, unknown>, host?: string): PublicNotionOAuthStatus {
  const prior = readStoredNotionOAuth();
  const clientId = input.clientId === undefined ? prior.clientId : cleanText(input.clientId, 256);
  const clientSecret = input.clientSecret === undefined ? prior.clientSecret : cleanText(input.clientSecret, 1024);
  if (!clientId || !clientSecret) {
    throw new Error('请填写有效的 Notion OAuth Client ID 与 Client Secret。');
  }
  let redirectUri = prior.redirectUri;
  if (input.redirectUri !== undefined) {
    const raw = cleanText(input.redirectUri, 512);
    if (raw) {
      const parsed = new URL(raw);
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
      if (parsed.username || parsed.password || parsed.hash || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local))) {
        throw new Error('回调地址须为 HTTPS（本机地址允许 HTTP）且不能含凭据。');
      }
      redirectUri = parsed.href;
    } else {
      redirectUri = undefined;
    }
  }
  writeStoredNotionOAuth({
    ...prior,
    clientId,
    clientSecret,
    ...(redirectUri ? { redirectUri } : {}),
  });
  return getNotionOAuthStatus(host);
}

function pruneStates(now: number): void {
  for (const [key, entry] of pendingStates) {
    if (entry.expiresAt <= now) pendingStates.delete(key);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldest = pendingStates.keys().next().value;
    if (!oldest) break;
    pendingStates.delete(oldest);
  }
}

export function startNotionOAuth(host?: string): { readonly authorizeUrl: string; readonly redirectUri: string } {
  const { clientId, clientSecret, configuredRedirect } = resolveClientConfig();
  if (!clientId || !clientSecret) {
    throw new Error('尚未配置 Notion OAuth Client ID / Secret，请先填写或配置环境变量。');
  }
  const redirectUri = configuredRedirect || defaultNotionRedirectUri(host);
  const now = Date.now();
  pruneStates(now);
  const state = randomBytes(24).toString('base64url');
  pendingStates.set(state, { redirectUri, expiresAt: now + STATE_TTL_MS });

  const authBase = cleanText(process.env.MANGEKYO_NOTION_OAUTH_ORIGIN, 256) || 'https://api.notion.com';
  const url = new URL('/v1/oauth/authorize', authBase);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('owner', 'user');
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  return { authorizeUrl: url.href, redirectUri };
}

export async function completeNotionOAuthCallback(
  params: URLSearchParams,
  options: { readonly fetchImpl?: typeof fetch; readonly notionVersion?: string } = {},
): Promise<{ readonly ok: true; readonly status: PublicNotionOAuthStatus } | { readonly ok: false; readonly reason: string }> {
  const err = cleanText(params.get('error'), 120);
  if (err) return { ok: false, reason: err === 'access_denied' ? '已取消 Notion 授权。' : `Notion 授权失败：${err}` };
  const code = cleanText(params.get('code'), 1024);
  const state = cleanText(params.get('state'), 256);
  if (!code || !state) return { ok: false, reason: '缺少 Notion OAuth 授权码或状态参数。' };

  const pending = pendingStates.get(state);
  pendingStates.delete(state);
  if (!pending || pending.expiresAt <= Date.now()) {
    return { ok: false, reason: 'Notion 授权会话已过期或无效，请重新点击登录。' };
  }

  const stored = readStoredNotionOAuth();
  const { clientId, clientSecret } = resolveClientConfig(stored);
  if (!clientId || !clientSecret) return { ok: false, reason: '缺少 Notion OAuth 应用凭据。' };

  const tokenOrigin = cleanText(process.env.MANGEKYO_NOTION_OAUTH_ORIGIN, 256) || 'https://api.notion.com';
  const tokenUrl = new URL('/v1/oauth/token', tokenOrigin).href;
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const fetchFn = options.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchFn(tokenUrl, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/json',
        'Notion-Version': options.notionVersion ?? '2022-06-28',
      },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        redirect_uri: pending.redirectUri,
      }),
    });
  } catch {
    return { ok: false, reason: '无法连接 Notion OAuth 服务，请检查网络后重试。' };
  }

  let payload: Record<string, unknown>;
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: `Notion 返回了无效的令牌响应（HTTP ${response.status}）。` };
  }
  const accessToken = cleanText(payload.access_token, 4096);
  if (!response.ok || !accessToken) {
    const msg = cleanText(payload.error_description, 200) || cleanText(payload.error, 120) || `HTTP ${response.status}`;
    return { ok: false, reason: `Notion 换取访问令牌失败：${msg}` };
  }

  const workspaceId = cleanText(payload.workspace_id, 128);
  const workspaceName = cleanText(payload.workspace_name, 256);
  const botId = cleanText(payload.bot_id, 128);
  const connectedAt = new Date().toISOString();
  writeStoredNotionOAuth({
    ...stored,
    accessToken,
    ...(workspaceId ? { workspaceId } : {}),
    ...(workspaceName ? { workspaceName } : {}),
    ...(botId ? { botId } : {}),
    connectedAt,
  });
  return { ok: true, status: getNotionOAuthStatus() };
}

export function disconnectNotionOAuth(host?: string): PublicNotionOAuthStatus {
  const prior = readStoredNotionOAuth();
  const next: StoredNotionOAuth = {
    ...(prior.clientId ? { clientId: prior.clientId } : {}),
    ...(prior.clientSecret ? { clientSecret: prior.clientSecret } : {}),
    ...(prior.redirectUri ? { redirectUri: prior.redirectUri } : {}),
  };
  writeStoredNotionOAuth(next);
  return getNotionOAuthStatus(host);
}
