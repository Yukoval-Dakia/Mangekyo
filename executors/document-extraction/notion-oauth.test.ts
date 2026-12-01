import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { disconnectNotionOAuth, getNotionOAuthStatus, notionGrantId, resolveNotionAccessToken } from './notion-oauth.ts';
import { mockNotion } from './notion.test-fixture.ts';
import { openNotionReadTransport } from './notion.ts';
import { legacyNotionAccessToken } from './notion-rest-oauth.ts';

it('binds PKCE and issuer to the browser, rotates once, and clears invalid or disconnected grants', async ({ onTestFinished }) => {
  const pageId = '00000000-0000-0000-0000-000000000001';
  const fixture = await mockNotion(() => ({
    url: `https://www.notion.so/${pageId}`, title: 'Study', text: '<page><content>private</content></page>',
    page_last_edited_at: '2026-12-01T00:00:00Z',
  }), true);
  onTestFinished(fixture.close);
  const legacyFile = join(fixture.folder, 'legacy-rest.json');
  const legacyGrant = JSON.stringify({accessToken: 'fixture-rest-token'});
  await writeFile(legacyFile, legacyGrant);
  vi.stubEnv('MANGEKYO_NOTION_OAUTH_FILE', legacyFile);
  vi.stubEnv('MANGEKYO_NOTION_TOKEN', 'fixture-rest-env-token');
  onTestFinished(() => { vi.unstubAllEnvs(); });
  expect(legacyNotionAccessToken()).toBe('fixture-rest-token');
  const stale = join(fixture.folder, 'write.lock');
  await writeFile(stale, '');
  await utimes(stale, 0, 0);
  const crashed = spawn(process.execPath, ['-e', "process.exit(0)"]);
  await once(crashed, 'exit');
  const deadTicket = join(fixture.folder, `write.lock.${crashed.pid}.dead`);
  await writeFile(deadTicket, '1');
  const invalid = await fixture.begin();
  expect(invalid.params.get('code_challenge_method')).toBe('S256');
  expect(await invalid.finish('wrong-browser')).toMatchObject({ ok: false });
  expect(await invalid.finish(undefined, 'https://other.example')).toMatchObject({ ok: false });
  expect(fixture.state.exchanges).toBe(0);
  await expect(readFile(deadTicket)).rejects.toMatchObject({code: 'ENOENT'});
  const started = await fixture.begin();
  expect(fixture.state.registration).toBe(1);
  expect(await started.finish()).toEqual({ ok: true });
  expect(await started.finish()).toMatchObject({ ok: false });
  expect(await readFile(join(fixture.folder, 'grant'), 'utf8')).not.toContain('fixture-access');
  const id = notionGrantId()!;
  const read = () => openNotionReadTransport(fixture.endpoint, rejected => resolveNotionAccessToken(id, rejected),
    (_status, message) => new Error(message)).read((function* (): Generator<{ method: 'GET'; path: string }, unknown, { status: number; body: unknown }> {
    return yield { method: 'GET' as const, path: `/v1/pages/${pageId}` };
  })(), async () => {});
  expect(await read()).toMatchObject({ status: 200, body: { id: pageId } });
  fixture.state.legacy = true;
  expect(await read()).toMatchObject({ status: 200, body: { id: pageId } });
  fixture.state.legacy = false;
  fixture.state.truncated = true;
  expect(await read()).toEqual({ status: 502, body: null });
  expect(await Promise.all([1, 2, 3].map(() => resolveNotionAccessToken(id, 'fixture-access-0'))))
    .toEqual(Array(3).fill('fixture-access-1'));
  expect(fixture.state.refreshes).toBe(1);
  fixture.state.reject = true;
  await expect(resolveNotionAccessToken(id, 'fixture-access-1')).rejects.toThrow();
  expect(getNotionOAuthStatus()).toMatchObject({ state: 'reauth_required' });
  fixture.state.reject = false;
  expect(await (await fixture.begin()).finish()).toEqual({ ok: true });
  const replacement = notionGrantId()!;
  const before = fixture.state.calls;
  await expect(disconnectNotionOAuth(async () => { throw new Error('DB unavailable'); })).rejects.toThrow('DB unavailable');
  expect(getNotionOAuthStatus()).toMatchObject({ state: 'disconnecting', connected: false });
  expect(notionGrantId()).toBeUndefined();
  await expect(resolveNotionAccessToken(replacement)).rejects.toThrow('Notion 连接已变更');
  expect(fixture.state.revoked).toBe(false);
  expect(await disconnectNotionOAuth(async () => {})).toMatchObject({ disconnected: true, revision: expect.any(String), remoteRevoked: true });
  await expect(read()).rejects.toThrow();
  expect(fixture.state.calls).toBe(before);
  expect(getNotionOAuthStatus()).toMatchObject({ state: 'none' });
  expect(legacyNotionAccessToken()).toBe('fixture-rest-token');
  expect(await readFile(legacyFile, 'utf8')).toBe(legacyGrant);
  fixture.state.omitExpiry = fixture.state.omitRefresh = true;
  expect(await (await fixture.begin()).finish()).toEqual({ ok: true });
  const optionalToken = notionGrantId()!;
  expect(await resolveNotionAccessToken(optionalToken)).toMatch(/^fixture-access-/);
  await expect(resolveNotionAccessToken(optionalToken, `fixture-access-${fixture.state.refreshes}`)).rejects.toThrow('重新连接');
  expect(getNotionOAuthStatus()).toMatchObject({ state: 'reauth_required' });
});
