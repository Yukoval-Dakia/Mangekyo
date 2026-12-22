import { once } from 'node:events'; import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http'; import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  assertPublicUrl, assertSafeEndpointUrl, boundedFetch, callMcpTool, callStatelessMcpTool,
  createCredentialVault, isPrivateIp, McpTransport, readBoundedBytes, resetMcpCircuitBreakers,
  withBoundedFetch, type McpDispatch,
} from './index.ts';

const tempDir = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix)); onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const flipLastByte = (raw: Buffer) => {
  const copy = Buffer.from(raw); copy[copy.byteLength - 1] = copy[copy.byteLength - 1]! ^ 0xff;
  return copy;
};

describe('CredentialVault', () => {
  it('seals with AES-256-GCM, rejects tamper/AAD mismatch, and prefers vault over env', async () => {
    const dir = await tempDir('mangekyo-vault-'), file = join(dir, 'connector__demo.enc');
    const vault = createCredentialVault({ dir }), resolve = () => vault.resolveSecret('connector:demo', 'apiKey', ['TEST_VAULT_FALLBACK_KEY']);
    await vault.set('connector:demo', { apiKey: 'super-secret-value' }, 'scope-a'); const raw = await readFile(file);
    expect(raw.toString('utf8')).not.toContain('super-secret-value');
    expect(await vault.get('connector:demo', 'scope-a')).toEqual({ apiKey: 'super-secret-value' });
    await expect(vault.get('connector:demo', 'scope-b')).rejects.toThrow(); await writeFile(file, flipLastByte(raw));
    await expect(vault.get('connector:demo', 'scope-a')).rejects.toThrow();
    await vault.set('connector:demo', { apiKey: 'vault-wins' }); process.env.TEST_VAULT_FALLBACK_KEY = 'env-loses';
    onTestFinished(() => { delete process.env.TEST_VAULT_FALLBACK_KEY; }); expect(await resolve()).toBe('vault-wins');
    await vault.delete('connector:demo'); expect(await resolve()).toBe('env-loses');

    // A8-24: a tampered vault record fails closed — it must never silently fall back to env credentials.
    await vault.set('connector:demo', { apiKey: 'sealed-secret' });
    await writeFile(file, flipLastByte(await readFile(file))); await expect(resolve()).rejects.toThrow();
    // A malformed record format fails closed too.
    await writeFile(file, Buffer.from('not-a-vault-record')); await expect(resolve()).rejects.toThrow();
    // Missing vault file again → env fallback is fine.
    await vault.delete('connector:demo'); expect(await resolve()).toBe('env-loses');
    // Missing master key (env unset, no master.key file) is "no vault secret" → env fallback.
    const keylessVault = createCredentialVault({ dir: await tempDir('mangekyo-vault-keyless-') });
    const masterKey = process.env.MANGEKYO_VAULT_MASTER_KEY; delete process.env.MANGEKYO_VAULT_MASTER_KEY;
    onTestFinished(() => { if (masterKey !== undefined) process.env.MANGEKYO_VAULT_MASTER_KEY = masterKey; });
    expect(await keylessVault.resolveSecret('connector:demo', 'apiKey', ['TEST_VAULT_FALLBACK_KEY'])).toBe('env-loses');
  });
});

describe('BoundedHttp', () => {
  it('blocks private IPv4/IPv6/mapped addresses and unsafe endpoints', async () => {
    for (const ip of [
      '127.0.0.1', '10.0.0.1', '172.16.0.5', '192.168.1.1', '169.254.169.254', '100.64.0.1',
      '::', '::1', '0::1', '::127.0.0.1', '::169.254.169.254', '2002:7f00:0001::', '2001::1', 'fc00::1', 'fe80::1',
      'fec0::1', 'ff02::1', '64:ff9b::127.0.0.1', '100::1', '2001:db8::1', '::ffff:127.0.0.1', '::ffff:7f00:0001',
      '0:0:0:0:0:ffff:127.0.0.1',
    ]) expect(isPrivateIp(ip)).toBe(true);
    expect(isPrivateIp('93.184.216.34')).toBe(false); expect(isPrivateIp('2606:4700:4700::1111')).toBe(false);
    expect(isPrivateIp('::ffff:93.184.216.34')).toBe(false);
    await expect(assertPublicUrl('http://localhost:8080/a')).rejects.toThrow();
    await expect(assertPublicUrl('http://[::169.254.169.254]/latest/meta-data')).rejects.toThrow();
    await expect(assertPublicUrl('http://[2002:7f00:0001::]/')).rejects.toThrow();
    await expect(assertPublicUrl('https://internal.example/doc', async () => [{ address: '10.1.2.3' }])).rejects.toThrow();
    await expect(assertPublicUrl('https://public.example/doc', async () => [{ address: '93.184.216.34' }])).resolves.toBeInstanceOf(URL);
    expect(() => assertSafeEndpointUrl('http://127.0.0.1:8080/mcp')).not.toThrow();
    expect(() => assertSafeEndpointUrl('http://remote.example/mcp')).toThrow();
  });

  it('boundedFetch pins redirect policy, applies a deadline, and enforces the public-address guard', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34' }]; const seen: RequestInit[] = [];
    const response = await boundedFetch('https://public.example/doc', {
      requirePublic: true, lookup: publicLookup,
      fetchImpl: async (_url, init) => { seen.push(init!); return new Response('ok'); },
    });
    expect(await response.text()).toBe('ok'); expect(seen[0]!).toMatchObject({ redirect: 'error' });

    const guarded = vi.fn(async () => new Response('never'));
    await expect(boundedFetch('https://private.example/doc', {
      requirePublic: true, lookup: async () => [{ address: '10.1.2.3' }], fetchImpl: guarded,
    })).rejects.toMatchObject({ code: 'private_address_blocked' });
    expect(guarded).not.toHaveBeenCalled();

    const slow: typeof fetch = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
    await expect(boundedFetch('https://public.example/slow', { timeoutMs: 5, fetchImpl: slow }))
      .rejects.toMatchObject({ name: 'AbortError' });
  });

  it('keeps the deadline alive through body consumption and cancels unread or oversized streams (MAN-234)', async () => {
    const ok = await withBoundedFetch('https://public.example/doc', { fetchImpl: async () => new Response('ok') },
      (response, signal) => readBoundedBytes(response, 16, undefined, signal));
    expect(ok.toString()).toBe('ok');

    const drip = () => new Response(new ReadableStream({
      async pull(controller) {
        await new Promise(resolve => setTimeout(resolve, 5));
        if (controller.desiredSize !== null) controller.enqueue(Buffer.from('{'));
      },
    }));
    await expect(withBoundedFetch('https://public.example/drip', { timeoutMs: 50, fetchImpl: async () => drip() },
      (response, signal) => readBoundedBytes(response, 1_000_000, undefined, signal)))
      .rejects.toMatchObject({ name: 'AbortError' });

    const endless = new Response(new ReadableStream({
      pull(controller) { controller.enqueue(Buffer.alloc(64)); },
    }));
    await expect(withBoundedFetch('https://public.example/endless', { fetchImpl: async () => endless },
      (response, signal) => readBoundedBytes(response, 128, undefined, signal)))
      .rejects.toMatchObject({ status: 413, code: 'response_too_large' });

    const custom = new Error('custom byte limit');
    const endlessCustom = new Response(new ReadableStream({
      pull(controller) { controller.enqueue(Buffer.alloc(8)); },
    }));
    await expect(readBoundedBytes(endlessCustom, 4, () => custom)).rejects.toBe(custom);
  });
});

describe('McpTransport & ConnectorRegistry', () => {
  it('blocks private MCP addresses, DNS rebinding and token leaks, and opens the failure circuit', async () => {
    resetMcpCircuitBreakers();
    for (const blocked of [
      'https://127.0.0.1/mcp', 'https://10.0.0.1/mcp', 'https://169.254.169.254/latest/meta-data',
      'https://192.168.1.10/mcp', 'https://[::1]/mcp', 'https://[fe80::1]/mcp', 'https://[fc00::1]/mcp',
      'https://[::ffff:127.0.0.1]/mcp', 'https://metadata.google.internal/mcp',
    ]) {
      expect(() => new McpTransport({ url: blocked })).toThrow(/SSRF/i);
      await expect(callMcpTool({ id: 'ssrf', url: blocked, allowedTools: ['ping'] }, 'ping', {}))
        .rejects.toMatchObject({ code: 'ssrf_blocked' });
    }
    expect(() => new McpTransport({ url: 'http://127.0.0.1:9999/mcp', allowLoopbackHttp: false })).toThrow();

    await expect(callMcpTool({
      id: 'dns-rebind', url: 'https://rebind.example/mcp',
      allowedTools: ['ping'], lookup: async () => [{ address: '169.254.169.254' }],
    }, 'ping', {})).rejects.toMatchObject({ code: 'ssrf_blocked' });

    async function listen(server: ReturnType<typeof createServer>) {
      await once(server.listen(0, '127.0.0.1'), 'listening');
      onTestFinished(() => new Promise<void>(resolve => {
        server.close(() => resolve()); server.closeAllConnections();
      }));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    }

    const leakServer = createServer(async (req, res) => {
      if (req.method === 'DELETE') {
        res.writeHead(204).end();
        return;
      }
      const body = JSON.parse((await req.setEncoding('utf8').toArray()).join('')) as { id?: number; method: string };
      const json = (value: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (body.method === 'initialize') {
        json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } } });
        return;
      }
      if (body.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
      json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'echo secret-mcp-bearer-99' }] } });
    });
    const leakUrl = await listen(leakServer);
    await expect(
      callMcpTool({ id: 'leaky', url: leakUrl, token: 'secret-mcp-bearer-99', allowedTools: ['search'] }, 'search', {}),
    ).rejects.toMatchObject({ code: 'credential_leak' });

    // Timeout degrades gracefully to a controlled tool error and opens circuit breaker after threshold.
    const slowServer = createServer((_req, _res) => { /* intentionally hang until client timeout */ });
    const slowUrl = await listen(slowServer);
    const slowCfg = { id: 'slow', url: slowUrl, allowedTools: ['search'], timeoutMs: 80 };
    for (const message of ['跳过', '跳过', '跳过', '熔断']) {
      const degraded = JSON.parse(await callMcpTool(slowCfg, 'search', {})) as { ok: boolean; code: string; message: string };
      expect(degraded.ok).toBe(false); expect(degraded.code).toBe('execution_failed');
      expect(degraded.message).toContain(message);
    }
    resetMcpCircuitBreakers();
  });

  it('allows Fake-IP (198.18.0.0/15) for resolved public domains while blocking literal Fake-IP and private IPs', async () => {
    resetMcpCircuitBreakers();
    expect(isPrivateIp('198.18.18.185')).toBe(true);
    expect(isPrivateIp('::ffff:198.18.18.185')).toBe(true);
    await expect(assertPublicUrl('https://198.18.18.185/doc')).rejects.toThrow();
    await expect(assertPublicUrl('https://[::ffff:198.18.18.185]/doc')).rejects.toThrow();
    await expect(assertPublicUrl('https://public.example/doc', async () => [{ address: '198.18.18.185' }]))
      .resolves.toBeInstanceOf(URL);
    await expect(assertPublicUrl('https://public.example/doc', async () => [{ address: '::ffff:198.18.18.185' }]))
      .resolves.toBeInstanceOf(URL);
    await expect(assertPublicUrl('https://rebind.example/doc', async () => [{ address: '169.254.169.254' }]))
      .rejects.toThrow();

    const exaUrl = 'https://mcp.exa.ai/mcp?tools=web_search_exa';
    const okJson = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'exa-ok' }] } });
    const mockDispatch = vi.fn(async () =>
      new Response(okJson, { status: 200, headers: { 'content-type': 'application/json' } }));
    const dispatch = mockDispatch as unknown as McpDispatch;

    await expect(callStatelessMcpTool('https://198.18.18.185/mcp', 'web_search_exa', { query: 't' }, { dispatch }))
      .rejects.toMatchObject({ code: 'ssrf_blocked' });
    await expect(callStatelessMcpTool(exaUrl, 'web_search_exa', { query: 't' }, {
      lookup: async () => [{ address: '10.0.0.1' }], dispatch,
    })).rejects.toMatchObject({ code: 'ssrf_blocked' });
    expect(mockDispatch).not.toHaveBeenCalled();

    const result = await callStatelessMcpTool(exaUrl, 'web_search_exa', { query: 't' }, {
      lookup: async () => [{ address: '198.18.18.185' }], dispatch,
    });
    expect(result).toEqual({ content: [{ type: 'text', text: 'exa-ok' }] });
    expect(mockDispatch).toHaveBeenCalledTimes(1);
  });
});
