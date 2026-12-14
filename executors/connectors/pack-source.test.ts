import { afterEach, expect, it, vi } from 'vitest';
import { createCredentialVault, packSource } from './index.ts';

const dns = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({ lookup: dns }));
afterEach(() => vi.unstubAllGlobals());

it('MAN-304 选源绑定 URL，读前后复验授权，拒绝内网、越限响应和失效来源', async () => {
  const endpoint = { id: 'test-notes', label: 'Notes', url: 'https://docs.example.org/notes' };
  const source = packSource(endpoint, createCredentialVault());
  const root = (await source.getAuthStatus()).root as { kind: string; id: string };
  const authorize = vi.fn(async () => true);
  const input = { root, authorize };
  const fetchText = vi.fn(async () => new Response('notes'));
  vi.stubGlobal('fetch', fetchText);
  dns.mockResolvedValue([{ address: '127.0.0.1' }]);
  await expect(source.fetchSelectionResources!(input)).rejects.toThrow();
  expect(fetchText).not.toHaveBeenCalled();
  dns.mockResolvedValue([{ address: '8.8.8.8' }]);
  authorize.mockClear();
  expect(await source.fetchSelectionResources!(input)).toMatchObject([{ resourceId: root.id, blocks: [{ text: 'notes' }] }]);
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(fetchText).toHaveBeenCalledWith(endpoint.url, expect.objectContaining({ method: 'GET', redirect: 'error' }));
  const changed = packSource({ ...endpoint, url: endpoint.url + '/new' }, source.vault);
  await expect(changed.fetchSelectionResources!(input)).rejects.toThrow('mismatch');
  fetchText.mockResolvedValueOnce(new Response('x'.repeat(65537)));
  await expect(source.fetchSelectionResources!(input)).rejects.toThrow();
  fetchText.mockResolvedValueOnce(new Response('', { status: 403 }));
  expect(await source.confirmResourceAccess!({ ...input, resourceId: root.id })).toBe('withdrawn');
});
