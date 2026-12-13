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
  createConnectorRegistry,
  createCredentialVault,
  isPrivateIp,
  MCP_LATEST_PROTOCOL,
  McpTransport,
  McpTransportError,
  readBoundedBytes,
  registerBuiltinConnectors,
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
      requirePublic: true, lookup: publicLookup,
      fetchImpl: async (_url, init) => { seen.push(init!); return new Response('ok'); },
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
    await expect(boundedFetch('https://public.example/slow', { timeoutMs: 5, fetchImpl: slow })).rejects.toMatchObject({ name: 'AbortError' });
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

  it('cancels the response body when the caller aborts after headers (MAN-234)', async () => {
    let release!: () => void;
    const firstChunk = new Promise<void>(resolve => { release = resolve; });
    let pulls = 0;
    const stream = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) {
          controller.enqueue(Buffer.from('{'));
          release();
        }
      },
    });
    const outer = new AbortController();
    const pending = withBoundedFetch('https://public.example/abort-after-headers', {
      timeoutMs: 5_000, signal: outer.signal, fetchImpl: async () => new Response(stream),
    }, (response, signal) => readBoundedBytes(response, 1_000_000, undefined, signal));
    await firstChunk;
    outer.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('Notion REST transport & incremental rows (A8-10/11/13)', () => {
  it('fails malformed 200 JSON through the controlled 502 boundary, never a raw SyntaxError', async () => {
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('not-json-at-all');
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    onTestFinished(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const { openRestNotionReadTransport } = await import('./notion/transport.ts');
    const { notionConfirmPageAccess } = await import('./notion/api.ts');
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const unavailable = (status: 502 | 503, message: string) => Object.assign(new Error(message), { status });
    const transport = openRestNotionReadTransport(origin, 'secret-token', '2026-03-11', unavailable);
    await expect(transport.read(
      notionConfirmPageAccess({ kind: 'page', id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
      async () => {},
    )).rejects.toMatchObject({ cause: expect.objectContaining({ status: 502 }) });
  });

  it('lists moved-in rows with older timestamps instead of skipping them at a server-side watermark', async () => {
    const queries: unknown[] = [];
    const server = createServer(async (req, res) => {
      const body = JSON.parse((await req.setEncoding('utf8').toArray()).join(''));
      if (req.url?.startsWith('/v1/data_sources/')) {
        queries.push(body);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          object: 'list', has_more: false, next_cursor: null,
          results: [
            { object: 'page', id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', archived: false, in_trash: false,
              last_edited_time: '2026-11-01T00:00:00.000Z', parent: { type: 'data_source_id', data_source_id: 'dddddddd-dddd-dddd-dddd-dddddddddddd' },
              properties: { title: { id: 'title', type: 'title', title: [{ plain_text: 'old moved-in page' }] } } },
            { object: 'page', id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', archived: false, in_trash: false,
              last_edited_time: '2026-12-01T10:00:00.000Z', parent: { type: 'data_source_id', data_source_id: 'dddddddd-dddd-dddd-dddd-dddddddddddd' },
              properties: { title: { id: 'title', type: 'title', title: [{ plain_text: 'checkpoint page' }] } } },
          ],
        }));
        return;
      }
      res.writeHead(404).end();
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    onTestFinished(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const { openRestNotionReadTransport } = await import('./notion/transport.ts');
    const { notionReadRows } = await import('./notion/api.ts');
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const unavailable = (status: 502 | 503, message: string) => Object.assign(new Error(message), { status });
    const transport = openRestNotionReadTransport(origin, 'secret-token', '2026-03-11', unavailable);
    const root = { kind: 'data-source', id: 'dddddddd-dddd-dddd-dddd-dddddddddddd' } as const;
    const since = { pageId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', lastEditedTime: '2026-12-01T10:00:00.000Z' };
    const rows = await transport.read(notionReadRows(root, since), async () => {});
    // A8-11: the older page moved into the data source is NOT hidden by the checkpoint timestamp,
    // and no server-side last_edited_time filter is sent.
    expect(rows.map(r => r.pageId).sort()).toEqual(['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa']);
    const allRows = await transport.read(notionReadRows(root), async () => {});
    expect(allRows.map(r => r.pageId).sort()).toEqual(['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb']);
    for (const q of queries) expect(JSON.stringify(q)).not.toContain('on_or_after');
  });
});

describe('McpTransport & ConnectorRegistry', () => {
  it('handles SSE framing, -32022 fallback, 401 token rotation, and credential leak block', async () => {
    let calls = 0;
    const server = createServer(async (req, res) => {
      if (req.method === 'DELETE') { res.writeHead(204).end(); return; }
      const body = JSON.parse((await req.setEncoding('utf8').toArray()).join('')) as { id?: number; method: string; params?: { name?: string } };
      const auth = req.headers.authorization;
      if (auth === 'Bearer expired-token') { res.writeHead(401).end(); return; }
      if (body.method === 'tools/call' && req.headers['mcp-protocol-version'] === MCP_LATEST_PROTOCOL) {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id, error: { code: -32022, data: { supported: ['2025-11-25'] } },
        }));
        return;
      }
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } },
        }));
        return;
      }
      if (body.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
      calls++;
      const payload = body.params?.name === 'leak' ? { content: [{ type: 'text', text: 'leaked fresh-token' }] } : { content: [{ type: 'text', text: 'ok-sse' }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: payload })}\n\n`);
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    onTestFinished(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    let rotated = false;
    const transport = new McpTransport({
      url,
      protocol: MCP_LATEST_PROTOCOL,
      tokenProvider: async rejected => { if (rejected) rotated = true; return rotated ? 'fresh-token' : 'expired-token'; },
    });
    expect(await transport.callTool('ping', {})).toEqual({ content: [{ type: 'text', text: 'ok-sse' }] });
    expect(rotated).toBe(true);
    expect(calls).toBe(1);
    await expect(transport.callTool('leak', {})).rejects.toMatchObject({ code: 'credential_leak' } satisfies Partial<McpTransportError>);
    await transport.close();

    const dir = await mkdtemp(join(tmpdir(), 'mangekyo-reg-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const registry = createConnectorRegistry();
    registerBuiltinConnectors(registry, createCredentialVault({ dir }));
    expect(registry.descriptors().map(d => d.id)).toEqual(expect.arrayContaining(['notion', 'mineru', 'exa']));
    expect(registry.descriptors().find(d => d.id === 'mineru')!.configSchema.map(field => field.key)).toEqual(['apiKey']);
    // 语音转写与视觉 OCR 凭据没有 connector 运行时解析点，不得重新注册为孤立连接器。
    expect(registry.descriptors().map(d => d.id)).not.toEqual(expect.arrayContaining(['speech', 'vision-ocr']));
    expect(registry.legacyPrefixOwners().map(o => o.prefix)).toEqual(['/api/notion']);
  });

  it('blocks MCP SSRF (private/loopback/link-local & DNS rebinding), blocks callMcpTool token leaks, and degrades/opens circuit on failures', async () => {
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
      if (req.method === 'DELETE') { res.writeHead(204).end(); return; }
      const body = JSON.parse((await req.setEncoding('utf8').toArray()).join('')) as { id?: number; method: string };
      if (body.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } },
        }));
        return;
      }
      if (body.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'echo secret-mcp-bearer-99' }] },
      }));
    });
    await once(leakServer.listen(0, '127.0.0.1'), 'listening');
    onTestFinished(() => new Promise<void>(resolve => { leakServer.close(() => resolve()); leakServer.closeAllConnections(); }));
    const leakUrl = `http://127.0.0.1:${(leakServer.address() as AddressInfo).port}/mcp`;
    await expect(
      callMcpTool({ id: 'leaky', url: leakUrl, token: 'secret-mcp-bearer-99', allowedTools: ['search'] }, 'search', {}),
    ).rejects.toMatchObject({ code: 'credential_leak' });

    // Timeout degrades gracefully to a controlled tool error and opens circuit breaker after threshold.
    const slowServer = createServer((_req, _res) => { /* intentionally hang until client timeout */ });
    await once(slowServer.listen(0, '127.0.0.1'), 'listening');
    onTestFinished(() => new Promise<void>(resolve => { slowServer.close(() => resolve()); slowServer.closeAllConnections(); }));
    const slowUrl = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}/mcp`;
    const slowCfg = { id: 'slow', url: slowUrl, allowedTools: ['search'], timeoutMs: 80 };
    for (let i = 0; i < 3; i++) {
      const degraded = JSON.parse(await callMcpTool(slowCfg, 'search', {})) as { ok: boolean; code: string; message: string };
      expect(degraded.ok).toBe(false);
      expect(degraded.code).toBe('execution_failed');
      expect(degraded.message).toContain('跳过');
    }
    const circuitDegraded = JSON.parse(await callMcpTool(slowCfg, 'search', {})) as { ok: boolean; code: string; message: string };
    expect(circuitDegraded.ok).toBe(false);
    expect(circuitDegraded.code).toBe('execution_failed');
    expect(circuitDegraded.message).toContain('熔断');
    resetMcpCircuitBreakers();
  });
});
