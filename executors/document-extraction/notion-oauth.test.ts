import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  completeNotionOAuthCallback,
  disconnectNotionOAuth,
  getNotionOAuthStatus,
  resolveNotionAccessToken,
  saveNotionOAuthConfig,
  startNotionOAuth,
} from './notion-oauth.ts';

describe('notion-oauth', () => {
  const dirs: string[] = [];
  const prevFile = process.env.MANGEKYO_NOTION_OAUTH_FILE;
  const prevToken = process.env.MANGEKYO_NOTION_TOKEN;

  afterEach(() => {
    if (prevFile === undefined) delete process.env.MANGEKYO_NOTION_OAUTH_FILE;
    else process.env.MANGEKYO_NOTION_OAUTH_FILE = prevFile;
    if (prevToken === undefined) delete process.env.MANGEKYO_NOTION_TOKEN;
    else process.env.MANGEKYO_NOTION_TOKEN = prevToken;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('runs config -> authorize -> callback token exchange -> disconnect and blocks replayed state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'notion-oauth-'));
    dirs.push(dir);
    process.env.MANGEKYO_NOTION_OAUTH_FILE = join(dir, 'notion-oauth.json');
    delete process.env.MANGEKYO_NOTION_TOKEN;

    expect(getNotionOAuthStatus('127.0.0.1:4317')).toMatchObject({
      hasClientConfig: false, connected: false, authSource: 'none',
      redirectUri: 'http://127.0.0.1:4317/api/notion/oauth/callback',
    });

    const configured = saveNotionOAuthConfig({ clientId: 'cid-1', clientSecret: 'sec-1' }, '127.0.0.1:4317');
    expect(configured.hasClientConfig).toBe(true);

    const { authorizeUrl } = startNotionOAuth('127.0.0.1:4317');
    const parsed = new URL(authorizeUrl);
    expect(parsed.searchParams.get('client_id')).toBe('cid-1');
    const state = parsed.searchParams.get('state')!;
    expect(state.length).toBeGreaterThan(16);

    const done = await completeNotionOAuthCallback(new URLSearchParams({ code: 'auth-code-1', state }), {
      fetchImpl: async () => new Response(JSON.stringify({
        access_token: 'ntn_oauth_token_123', workspace_id: 'ws-1', workspace_name: 'Study Vault', bot_id: 'bot-1',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    expect(done).toMatchObject({ ok: true, status: { connected: true, authSource: 'oauth', workspaceName: 'Study Vault' } });
    process.env.MANGEKYO_NOTION_TOKEN = 'ntn_env_fallback';
    expect(resolveNotionAccessToken()).toBe('ntn_oauth_token_123');
    expect(getNotionOAuthStatus('127.0.0.1:4317').authSource).toBe('oauth');

    // Replayed state must fail closed.
    const replay = await completeNotionOAuthCallback(new URLSearchParams({ code: 'auth-code-1', state }));
    expect(replay.ok).toBe(false);

    const disconnected = disconnectNotionOAuth('127.0.0.1:4317');
    expect(disconnected).toMatchObject({ connected: true, authSource: 'env_token', hasClientConfig: true });
    expect(disconnected.workspaceName).toBeUndefined();
    expect(resolveNotionAccessToken()).toBe('ntn_env_fallback');
    delete process.env.MANGEKYO_NOTION_TOKEN;
    expect(resolveNotionAccessToken()).toBeUndefined();
  });
});
