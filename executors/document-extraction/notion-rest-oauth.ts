import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

// Preserve the pre-MCP legacy REST credentials byte-for-byte. Legacy PAT/REST
// OAuth never authorizes the hosted MCP lane and is not migrated.
type Stored = Record<string, string>;
const fields = ['clientId', 'clientSecret', 'redirectUri', 'accessToken', 'workspaceId', 'workspaceName', 'botId', 'connectedAt'];
const states = new Map<string, { redirectUri: string; expires: number }>();
const path = () => process.env.MANGEKYO_NOTION_OAUTH_FILE || join(homedir(), '.config', 'mangekyo', 'notion-oauth.json');
const text = (value: unknown, max = 512) => typeof value === 'string' && value.trim() && value.trim().length <= max &&
  !/[\x00-\x1f\x7f]/.test(value.trim()) ? value.trim() : '';

function read(): Stored {
  try {
    const raw = JSON.parse(readFileSync(path(), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(fields.flatMap(field => {
      const value = text(raw[field], field === 'accessToken' ? 4096 : 1024);
      return value ? [[field, value]] : [];
    }));
  } catch { return {}; }
}

function write(data: Stored) {
  const file = path();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* non-POSIX */ }
}

function client(stored = read()) {
  return {
    id: text(process.env.MANGEKYO_NOTION_OAUTH_CLIENT_ID, 256) || stored.clientId || '',
    secret: text(process.env.MANGEKYO_NOTION_OAUTH_CLIENT_SECRET, 1024) || stored.clientSecret || '',
    redirect: text(process.env.MANGEKYO_NOTION_REDIRECT_URI, 512) || stored.redirectUri || '',
  };
}

const envToken = () => text(process.env.MANGEKYO_NOTION_TOKEN, 4096);
export const legacyNotionAccessToken = () => read().accessToken || envToken() || undefined;

function redirect(host = '127.0.0.1:4317') {
  const clean = text(host, 200) || '127.0.0.1:4317';
  const protocol = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(clean) ? 'http' : 'https';
  return `${protocol}://${clean}/api/notion/oauth/callback`;
}

export function legacyNotionStatus(host?: string) {
  const stored = read(), config = client(stored), token = stored.accessToken || envToken();
  return {
    hasClientConfig: Boolean(config.id && config.secret), connected: Boolean(token),
    authSource: stored.accessToken ? 'oauth' as const : token ? 'env_token' as const : 'none' as const,
    ...(stored.accessToken ? { workspaceName: stored.workspaceName, workspaceId: stored.workspaceId, connectedAt: stored.connectedAt } : {}),
    redirectUri: config.redirect || redirect(host),
  };
}

export function legacyNotionSaveConfig(input: Record<string, unknown>, host?: string) {
  const prior = read();
  const id = input.clientId === undefined ? prior.clientId : text(input.clientId, 256);
  const secret = input.clientSecret === undefined ? prior.clientSecret : text(input.clientSecret, 1024);
  if (!id || !secret) throw new Error('请填写有效的 Notion OAuth Client ID 与 Client Secret。');
  let uri = prior.redirectUri;
  if (input.redirectUri !== undefined) {
    const raw = text(input.redirectUri, 512);
    if (raw) {
      const parsed = new URL(raw), local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
      if (parsed.username || parsed.password || parsed.hash || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)))
        throw new Error('回调地址须为 HTTPS（本机地址允许 HTTP）且不能含凭据。');
      uri = parsed.href;
    } else uri = undefined;
  }
  write({ ...prior, clientId: id, clientSecret: secret, ...(uri ? { redirectUri: uri } : {}) });
  return legacyNotionStatus(host);
}

export function legacyNotionStart(host?: string) {
  const config = client();
  if (!config.id || !config.secret) throw new Error('尚未配置 Notion OAuth Client ID / Secret，请先填写或配置环境变量。');
  const uri = config.redirect || redirect(host), now = Date.now();
  for (const [state, pending] of states) if (pending.expires <= now || states.size >= 32) states.delete(state);
  const state = randomBytes(24).toString('base64url');
  states.set(state, { redirectUri: uri, expires: now + 600_000 });
  const origin = text(process.env.MANGEKYO_NOTION_OAUTH_ORIGIN, 256) || 'https://api.notion.com';
  const url = new URL('/v1/oauth/authorize', origin);
  url.searchParams.set('client_id', config.id);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('owner', 'user');
  url.searchParams.set('redirect_uri', uri);
  url.searchParams.set('state', state);
  return { authorizeUrl: url.href, redirectUri: uri };
}

export async function legacyNotionCallback(params: URLSearchParams) {
  const err = text(params.get('error'), 120);
  if (err) return { ok: false as const, reason: err === 'access_denied' ? '已取消 Notion 授权。' : `Notion 授权失败：${err}` };
  const code = text(params.get('code'), 1024), state = text(params.get('state'), 256);
  const pending = states.get(state);
  states.delete(state);
  if (!code || !pending || pending.expires <= Date.now()) return { ok: false as const, reason: 'Notion 授权会话已过期或无效，请重新点击登录。' };
  const { id, secret } = client();
  if (!id || !secret) return { ok: false as const, reason: '缺少 Notion OAuth 应用凭据。' };
  try {
    const response = await fetch(new URL('/v1/oauth/token', text(process.env.MANGEKYO_NOTION_OAUTH_ORIGIN, 256) || 'https://api.notion.com'), {
      method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
        'Content-Type': 'application/json', 'Notion-Version': '2026-03-11' },
      body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: pending.redirectUri }),
    });
    const payload = await response.json() as Record<string, unknown>;
    const token = text(payload.access_token, 4096);
    if (!response.ok || !token) return { ok: false as const, reason: `Notion 换取访问令牌失败：${text(payload.error_description, 200) || text(payload.error, 120) || response.status}` };
    write({ ...read(), accessToken: token, workspaceId: text(payload.workspace_id, 128),
      workspaceName: text(payload.workspace_name, 256), botId: text(payload.bot_id, 128), connectedAt: new Date().toISOString() });
    return { ok: true as const };
  } catch { return { ok: false as const, reason: '无法完成 Notion OAuth 登录。' }; }
}

export function legacyNotionDisconnect(host?: string) {
  const { clientId, clientSecret, redirectUri } = read();
  write({ ...(clientId ? { clientId } : {}), ...(clientSecret ? { clientSecret } : {}), ...(redirectUri ? { redirectUri } : {}) });
  return legacyNotionStatus(host);
}
