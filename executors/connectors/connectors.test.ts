import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  assertPublicUrl,
  assertSafeEndpointUrl,
  createConnectorRegistry,
  createCredentialVault,
  isPrivateIp,
  MCP_LATEST_PROTOCOL,
  McpTransport,
  McpTransportError,
  registerBuiltinConnectors,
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
    expect(registry.descriptors().map(d => d.id)).toEqual(expect.arrayContaining(['notion', 'mineru', 'exa', 'speech', 'vision-ocr']));
    expect(registry.legacyPrefixOwners().map(o => o.prefix)).toEqual(['/api/notion']);
  });
});
