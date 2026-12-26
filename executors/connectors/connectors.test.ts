import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { localOrigin, tempDir } from './test/local.ts';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  assertPublicUrl, assertSafeEndpointUrl, boundedFetch, callMcpTool, callStatelessMcpTool,
  createCredentialVault, isPrivateIp, McpTransport, readBoundedBytes, resetMcpCircuitBreakers,
  withBoundedFetch, type McpDispatch,
} from './index.ts';

const lookup = (address: string) => async () => [{ address }];
const publicUrl = 'https://public.example/doc';
const blocked = { code: 'private_address_blocked' };
const flipLastByte = (raw: Buffer) => {
  const copy = Buffer.from(raw); copy[copy.byteLength - 1] = copy[copy.byteLength - 1]! ^ 0xff;
  return copy;
};

describe('CredentialVault', () => {
  it('seals with AES-256-GCM, rejects tamper/AAD mismatch, and prefers vault over env', async () => {
    const dir = await tempDir('mangekyo-vault-'), file = join(dir, 'connector__demo.enc');
    const vault = createCredentialVault({ dir });
    const resolve = (store = vault) => store.resolveSecret('connector:demo', 'apiKey', ['TEST_VAULT_FALLBACK_KEY']);
    await vault.set('connector:demo', { apiKey: 'super-secret-value' }, 'scope-a'); const raw = await readFile(file);
    expect(raw.toString('utf8')).not.toContain('super-secret-value');
    expect(await vault.get('connector:demo', 'scope-a')).toEqual({ apiKey: 'super-secret-value' });
    await expect(vault.get('connector:demo', 'scope-b')).rejects.toThrow(); await writeFile(file, flipLastByte(raw));
    await expect(vault.get('connector:demo', 'scope-a')).rejects.toThrow();
    onTestFinished(() => { vi.unstubAllEnvs(); });
    vi.stubEnv('TEST_VAULT_FALLBACK_KEY', 'env-loses');
    await vault.set('connector:demo', { apiKey: 'vault-wins' });
    expect(await resolve()).toBe('vault-wins');
    await vault.delete('connector:demo');
    expect(await resolve()).toBe('env-loses');

    await vault.set('connector:demo', { apiKey: 'sealed-secret' });
    for (const invalid of [flipLastByte(await readFile(file)), Buffer.from('not-a-vault-record')]) {
      await writeFile(file, invalid);
      await expect(resolve()).rejects.toThrow();
    }
    await vault.delete('connector:demo');
    expect(await resolve()).toBe('env-loses');
    vi.stubEnv('MANGEKYO_VAULT_MASTER_KEY', undefined);
    expect(await resolve(createCredentialVault({ dir: await tempDir('vault-keyless-') }))).toBe('env-loses');
  });
});

describe('BoundedHttp', () => {
  it('blocks private IPv4/IPv6/mapped addresses and unsafe endpoints', async () => {
    for (const ip of [
      '127.0.0.1', '10.0.0.1', '172.16.0.5', '192.168.1.1', '169.254.169.254', '100.64.0.1',
      '::', '::1', '0::1', '::127.0.0.1', '::169.254.169.254', '2002:7f00:0001::', '2001::1', 'fc00::1', 'fe80::1',
      'fec0::1', 'ff02::1', '64:ff9b::127.0.0.1', '100::1', '2001:db8::1', '::ffff:127.0.0.1', '::ffff:7f00:0001',
      '0:0:0:0:0:ffff:127.0.0.1',
    ]) expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ['93.184.216.34', '2606:4700:4700::1111', '::ffff:93.184.216.34']) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
    for (const url of [
      'http://localhost:8080/a', 'http://[::169.254.169.254]/latest/meta-data', 'http://[2002:7f00:0001::]/',
    ]) {
      await expect(assertPublicUrl(url), url).rejects.toMatchObject(blocked);
    }
    await expect(assertPublicUrl('https://internal.example/doc', lookup('10.1.2.3'))).rejects.toMatchObject(blocked);
    await expect(assertPublicUrl(publicUrl, lookup('93.184.216.34'))).resolves.toBeInstanceOf(URL);
    expect(() => assertSafeEndpointUrl('http://127.0.0.1:8080/mcp')).not.toThrow();
    expect(() => assertSafeEndpointUrl('http://remote.example/mcp')).toThrow();
  });

  it('boundedFetch pins redirect policy, applies a deadline, and enforces the public-address guard', async () => {
    const fetchImpl = vi.fn(async () => new Response('ok'));
    const response = await boundedFetch(publicUrl, { requirePublic: true, lookup: lookup('93.184.216.34'), fetchImpl });
    expect(await response.text()).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: 'error' }));

    const guarded = vi.fn(async () => new Response('never'));
    await expect(boundedFetch('https://private.example/doc', {
      requirePublic: true, lookup: lookup('10.1.2.3'), fetchImpl: guarded,
    })).rejects.toMatchObject({ code: 'private_address_blocked' });
    expect(guarded).not.toHaveBeenCalled();

    const slow: typeof fetch = (_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
    await expect(boundedFetch('https://public.example/slow', { timeoutMs: 5, fetchImpl: slow }))
      .rejects.toMatchObject({ name: 'AbortError' });
  });

  it('MAN-234 cancels slow and oversized response bodies', async () => {
    const consume = (response: Response, max: number, timeoutMs?: number) =>
      withBoundedFetch(publicUrl, { fetchImpl: async () => response, ...(timeoutMs && { timeoutMs }) },
        (res, signal) => readBoundedBytes(res, max, undefined, signal));
    expect((await consume(new Response('ok'), 16)).toString()).toBe('ok');
    const cancel = vi.fn();
    const endless = (size: number, slow = false) => new Response(new ReadableStream({
      cancel,
      async pull(controller) {
        if (slow) await new Promise(resolve => setTimeout(resolve, 5));
        if (controller.desiredSize !== null) controller.enqueue(Buffer.alloc(size));
      },
    }));
    await expect(consume(endless(1, true), 1_000_000, 50)).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledOnce();
    await expect(consume(endless(64), 128)).rejects.toMatchObject({ status: 413, code: 'response_too_large' });
    expect(cancel).toHaveBeenCalledTimes(2);
    const custom = new Error('custom byte limit');
    await expect(readBoundedBytes(endless(8), 4, () => custom)).rejects.toBe(custom);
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
      allowedTools: ['ping'], lookup: lookup('169.254.169.254'),
    }, 'ping', {})).rejects.toMatchObject({ code: 'ssrf_blocked' });

    const origin = await localOrigin(async (req, res) => {
      if (req.method === 'DELETE') {
        res.writeHead(204).end();
        return;
      }
      const body = JSON.parse((await req.setEncoding('utf8').toArray()).join('')) as { id?: number; method: string };
      const json = (value: unknown) =>
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (body.method === 'initialize') {
        json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} } } });
        return;
      }
      if (body.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
      json({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'echo secret-mcp-bearer-99' }] } });
    });
    const leakUrl = origin + '/mcp';
    await expect(
      callMcpTool({ id: 'leaky', url: leakUrl, token: 'secret-mcp-bearer-99', allowedTools: ['search'] }, 'search', {}),
    ).rejects.toMatchObject({ code: 'credential_leak' });

    const stalled = vi.fn();
    const slowUrl = await localOrigin(stalled) + '/mcp';
    const slowCfg = { id: 'slow', url: slowUrl, allowedTools: ['search'], timeoutMs: 80 };
    for (const message of ['跳过', '跳过', '跳过', '熔断']) {
      const degraded = JSON.parse(await callMcpTool(slowCfg, 'search', {}));
      expect(degraded).toMatchObject({ ok: false, code: 'execution_failed' });
      expect(degraded.message).toContain(message);
    }
    expect(stalled).toHaveBeenCalledTimes(3);
    resetMcpCircuitBreakers();
  });

  it('allows Fake-IP (198.18.0.0/15) for resolved domains while blocking literal Fake-IP & private IPs', async () => {
    resetMcpCircuitBreakers();
    for (const ip of ['198.18.18.185', '::ffff:198.18.18.185']) {
      const host = ip.includes(':') ? '[' + ip + ']' : ip;
      expect(isPrivateIp(ip)).toBe(true);
      await expect(assertPublicUrl(`https://${host}/doc`)).rejects.toMatchObject(blocked);
      await expect(assertPublicUrl(publicUrl, lookup(ip))).resolves.toBeInstanceOf(URL);
    }
    await expect(assertPublicUrl('https://rebind.example/doc', lookup('169.254.169.254')))
      .rejects.toMatchObject(blocked);

    const exaUrl = 'https://mcp.exa.ai/mcp?tools=web_search_exa';
    const result = { content: [{ type: 'text', text: 'exa-ok' }] };
    const mockDispatch = vi.fn(async () => Response.json({ jsonrpc: '2.0', id: 1, result }));
    const dispatch = mockDispatch as unknown as McpDispatch;
    const search = (url: string, address?: string) =>
      callStatelessMcpTool(url, 'web_search_exa', { query: 't' }, {
        dispatch, ...(address && { lookup: lookup(address) }),
      });
    await expect(search('https://198.18.18.185/mcp')).rejects.toMatchObject({ code: 'ssrf_blocked' });
    await expect(search(exaUrl, '10.0.0.1')).rejects.toMatchObject({ code: 'ssrf_blocked' });
    expect(mockDispatch).not.toHaveBeenCalled();
    await expect(search(exaUrl, '198.18.18.185')).resolves.toEqual(result);
    expect(mockDispatch).toHaveBeenCalledTimes(1);
  });
});
