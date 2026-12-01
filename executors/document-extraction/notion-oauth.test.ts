import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { disconnectNotionOAuth, getNotionOAuthStatus, notionGrantId, resolveNotionAccessToken } from './notion-oauth.ts';
import { mockNotion } from './notion.test-fixture.ts';
import { openNotionReadTransport } from './notion.ts';

it('binds PKCE and issuer to the browser, rotates once, and clears invalid or disconnected grants', async ({ onTestFinished }) => {
  const pageId = '00000000-0000-0000-0000-000000000001';
  const fixture = await mockNotion(() => ({
    url: `https://www.notion.so/${pageId}`, title: 'Study', text: '<page><content>private</content></page>',
    page_last_edited_at: '2026-12-01T00:00:00Z',
  }));
  onTestFinished(fixture.close);
  const invalid = await fixture.begin();
  expect(invalid.params.get('code_challenge_method')).toBe('S256');
  expect(await invalid.finish('wrong-browser')).toMatchObject({ ok: false });
  expect(await invalid.finish(undefined, 'https://other.example')).toMatchObject({ ok: false });
  expect(fixture.state.exchanges).toBe(0);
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
  const before = fixture.state.calls;
  expect(await disconnectNotionOAuth(async () => '7')).toEqual({ disconnected: true, watermark: '7', remoteRevoked: true });
  await expect(read()).rejects.toThrow();
  expect(fixture.state.calls).toBe(before);
  expect(getNotionOAuthStatus()).toMatchObject({ state: 'none' });
});
