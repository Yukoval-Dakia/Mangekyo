import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  assertPublicUrl,
  assertSafeEndpointUrl,
  boundedFetch,
  callMcpTool,
  createCredentialVault,
  isPrivateIp,
  McpTransport,
  readBoundedBytes,
  resetMcpCircuitBreakers,
  withBoundedFetch,
} from './index.ts';

describe('CredentialVault', () => {
  it('seals with AES-256-GCM, rejects tamper/AAD mismatch, and prefers vault over env', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mangekyo-vault-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const vault = createCredentialVault({ dir });
    await vault.set('connector:demo', { apiKey: 'super-secret-value' }, 'scope-a');
    const raw = await readFile(join(dir, 'connector__demo.enc'));
    expect(raw.toString('utf8')).not.toContain('super-secret-value');
    expect(await vault.get('connector:demo', 'scope-a')).toEqual({ apiKey: 'super-secret-value' });
    await expect(vault.get('connector:demo', 'scope-b')).rejects.toThrow();
    const tampered = Buffer.from(raw);
    tampered[tampered.byteLength - 1] = tampered[tampered.byteLength - 1]! ^ 0xff;
    await writeFile(join(dir, 'connector__demo.enc'), tampered);
    await expect(vault.get('connector:demo', 'scope-a')).rejects.toThrow();
    await vault.set('connector:demo', { apiKey: 'vault-wins' });
    process.env.TEST_VAULT_FALLBACK_KEY = 'env-loses';
    onTestFinished(() => { delete process.env.TEST_VAULT_FALLBACK_KEY; });
    expect(await vault.resolveSecret('connector:demo', 'apiKey', ['TEST_VAULT_FALLBACK_KEY'])).toBe('vault-wins');
    await vault.delete('connector:demo');
    expect(await vault.resolveSecret('connector:demo', 'apiKey', ['TEST_VAULT_FALLBACK_KEY'])).toBe('env-loses');

    // A8-24: a tampered vault record fails closed — it must never silently fall back to env credentials.
    await vault.set('connector:demo', { apiKey: 'sealed-secret' });
    const sealedRaw = await readFile(join(dir, 'connector__demo.enc'));
    const corrupted = Buffer.from(sealedRaw);
    corrupted[corrupted.byteLength - 1] = corrupted[corrupted.byteLength - 1]! ^ 0xff;
    await writeFile(join(dir, 'connector__demo.enc'), corrupted);
    await expect(vault.resolveSecret('connector:demo', 'apiKey', ['TEST_VAULT_FALLBACK_KEY'])).rejects.toThrow();
    // A malformed record format fails closed too.
    await writeFile(join(dir, 'connector__demo.enc'), Buffer.from('not-a-vault-record'));
    await expect(vault.resolveSecret('connector:demo', 'apiKey', ['TEST_VAULT_FALLBACK_KEY'])).rejects.toThrow();
    // Missing vault file again → env fallback is fine.
    await vault.delete('connector:demo');
    expect(await vault.resolveSecret('connector:demo', 'apiKey', ['TEST_VAULT_FALLBACK_KEY'])).toBe('env-loses');
    // Missing master key (env unset, no master.key file) is "no vault secret" → env fallback.
    const keyless = await mkdtemp(join(tmpdir(), 'mangekyo-vault-keyless-'));
    onTestFinished(() => rm(keyless, { recursive: true, force: true }));
    const keylessVault = createCredentialVault({ dir: keyless });
    const masterKey = process.env.MANGEKYO_VAULT_MASTER_KEY;
    delete process.env.MANGEKYO_VAULT_MASTER_KEY;
    onTestFinished(() => { if (masterKey !== undefined) process.env.MANGEKYO_VAULT_MASTER_KEY = masterKey; });
    expect(await keylessVault.resolveSecret('connector:demo', 'apiKey', ['TEST_VAULT_FALLBACK_KEY'])).toBe('env-loses');
  });
});

describe('BoundedHttp', () => {
  it('blocks private IPv4/IPv6/mapped addresses and unsafe endpoints', async () => {
    for (const ip of [
      '127.0.0.1', '10.0.0.1', '172.16.0.5', '192.168.1.1', '169.254.169.254', '100.64.0.1',
      '::', '::1', '0::1', '::127.0.0.1', '::169.254.169.254', '2002:7f00:0001::', '2001::1',
      'fc00::1', 'fe80::1', 'fec0::1', 'ff02::1', '64:ff9b::127.0.0.1', '100::1', '2001:db8::1',
      '::ffff:127.0.0.1', '::ffff:7f00:0001', '0:0:0:0:0:ffff:127.0.0.1',
    ]) {
      expect(isPrivateIp(ip)).toBe(true);
    }
    expect(isPrivateIp('93.184.216.34')).toBe(false);
    expect(isPrivateIp('2606:4700:4700::1111')).toBe(false);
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
    const publicLookup = async () => [{ address: '93.184.216.34' }];
    const seen: RequestInit[] = [];
    const response = await boundedFetch('https://public.example/doc', {
      requirePublic: true,
      lookup: publicLookup,
      fetchImpl: async (_url, init) => {
        seen.push(init!);
        return new Response('ok');
      },
    });
    expect(await response.text()).toBe('ok');
    expect(seen[0]!).toMatchObject({ redirect: 'error' });

    const guarded = vi.fn(async () => new Response('never'));
    await expect(boundedFetch('https://private.example/doc', {
      requirePublic: true, lookup: async () => [{ address: '10.1.2.3' }], fetchImpl: guarded,
    })).rejects.toMatchObject({ code: 'private_address_blocked' });
    expect(guarded).not.toHaveBeenCalled();

    const slow: typeof fetch = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
    await expect(boundedFetch('https://public.example/slow', { timeoutMs: 5, fetchImpl: slow })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('keeps the deadline alive through body consumption and cancels unread or oversized streams (MAN-234)', async () => {
    const ok = await withBoundedFetch('https://public.example/doc', {
      fetchImpl: async () => new Response('ok'),
    }, (response, signal) => readBoundedBytes(response, 16, undefined, signal));
    expect(ok.toString()).toBe('ok');

    const drip = () => new Response(new ReadableStream({
      async pull(controller) {
        await new Promise(resolve => setTimeout(resolve, 5));
        if (controller.desiredSize !== null) controller.enqueue(Buffer.from('{'));
      },
    }));
    await expect(withBoundedFetch('https://public.example/drip', {
      timeoutMs: 50, fetchImpl: async () => drip(),
    }, (response, signal) => readBoundedBytes(response, 1_000_000, undefined, signal)))
      .rejects.toMatchObject({ name: 'AbortError' });

    const endless = new Response(new ReadableStream({
      pull(controller) { controller.enqueue(Buffer.alloc(64)); },
    }));
    await expect(withBoundedFetch('https://public.example/endless', {
      fetchImpl: async () => endless,
    }, (response, signal) => readBoundedBytes(response, 128, undefined, signal)))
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
      'https://127.0.0.1/mcp',
      'https://10.0.0.1/mcp',
      'https://169.254.169.254/latest/meta-data',
      'https://192.168.1.10/mcp',
      'https://[::1]/mcp',
      'https://[fe80::1]/mcp',
      'https://[fc00::1]/mcp',
      'https://[::ffff:127.0.0.1]/mcp',
      'https://metadata.google.internal/mcp',
    ]) {
      expect(() => new McpTransport({ url: blocked })).toThrow(/SSRF/i);
      await expect(callMcpTool({ id: 'ssrf', url: blocked, allowedTools: ['ping'] }, 'ping', {})).rejects.toMatchObject({
        code: 'ssrf_blocked',
      });
    }
    expect(() => new McpTransport({ url: 'http://127.0.0.1:9999/mcp', allowLoopbackHttp: false })).toThrow();

    await expect(
      callMcpTool(
        {
          id: 'dns-rebind',
          url: 'https://rebind.example/mcp',
          allowedTools: ['ping'],
          lookup: async () => [{ address: '169.254.169.254' }],
        },
        'ping',
        {},
      ),
    ).rejects.toMatchObject({ code: 'ssrf_blocked' });

    const leakServer = createServer(async (req, res) => {
      if (req.method === 'DELETE') {
        res.writeHead(204).end();
        return;
      }
      const body = JSON.parse((await req.setEncoding('utf8').toArray()).join('')) as { id?: number; method: string };
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } },
          }),
        );
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: 'echo secret-mcp-bearer-99' }] },
        }),
      );
    });
    await once(leakServer.listen(0, '127.0.0.1'), 'listening');
    onTestFinished(
      () =>
        new Promise<void>(resolve => {
          leakServer.close(() => resolve());
          leakServer.closeAllConnections();
        }),
    );
    const leakUrl = `http://127.0.0.1:${(leakServer.address() as AddressInfo).port}/mcp`;
    await expect(
      callMcpTool({ id: 'leaky', url: leakUrl, token: 'secret-mcp-bearer-99', allowedTools: ['search'] }, 'search', {}),
    ).rejects.toMatchObject({ code: 'credential_leak' });

    // Timeout degrades gracefully to a controlled tool error and opens circuit breaker after threshold.
    const slowServer = createServer((_req, _res) => {
      /* intentionally hang until client timeout */
    });
    await once(slowServer.listen(0, '127.0.0.1'), 'listening');
    onTestFinished(
      () =>
        new Promise<void>(resolve => {
          slowServer.close(() => resolve());
          slowServer.closeAllConnections();
        }),
    );
    const slowUrl = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}/mcp`;
    const slowCfg = { id: 'slow', url: slowUrl, allowedTools: ['search'], timeoutMs: 80 };
    for (let i = 0; i < 3; i++) {
      const degraded = JSON.parse(await callMcpTool(slowCfg, 'search', {})) as { ok: boolean; code: string; message: string };
      expect(degraded.ok).toBe(false);
      expect(degraded.code).toBe('execution_failed');
      expect(degraded.message).toContain('跳过');
    }
    const circuitDegraded = JSON.parse(await callMcpTool(slowCfg, 'search', {})) as {
      ok: boolean;
      code: string;
      message: string;
    };
    expect(circuitDegraded.ok).toBe(false);
    expect(circuitDegraded.code).toBe('execution_failed');
    expect(circuitDegraded.message).toContain('熔断');
    resetMcpCircuitBreakers();
  });
});
