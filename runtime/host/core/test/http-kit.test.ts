import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createLocalSpaHttpServer } from '../http-kit.ts';

function httpReq(method: 'GET' | 'HEAD', port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk as Buffer));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}
const httpGet = (port: number, path: string, headers?: Record<string, string>) => httpReq('GET', port, path, headers);

describe('http-kit static compression, immutable cache/ETag, and SPA 404 fallback', () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

  it('serves br/gzip + ETag 304 + immutable assets and falls back unknown HTML paths to index.html', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'mangekyo-http-kit-'));
    dirs.push(dist);
    mkdirSync(join(dist, 'assets'));
    const html = '<!doctype html><html><body><div id="root">SPA</div></body></html>'.repeat(6);
    const js = 'export const lesson = "mangekyo-static-compression-test";\n'.repeat(20);
    writeFileSync(join(dist, 'index.html'), html);
    writeFileSync(join(dist, 'assets', 'app-abc123.js'), js);

    const port = await new Promise<number>((resolve, reject) => {
      const probe = createNetServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const assigned = (probe.address() as { port: number }).port;
        probe.close(() => resolve(assigned));
      });
    });
    const server = createLocalSpaHttpServer({
      port, webDistRoot: dist, spaPages: new Set(['/']), spaPageRegex: /^\/today$/, routes: [],
      makeError: (status, message) => Object.assign(new Error(message), { status }),
      isExpectedRequestError: e => (typeof (e as { status?: unknown })?.status === 'number' ? { status: (e as { status: number }).status, message: (e as Error).message } : undefined),
    });
    await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
    try {
      const brRes = await httpGet(port, '/assets/app-abc123.js', { 'accept-encoding': 'gzip, br' });
      expect(brRes.status).toBe(200);
      expect(brRes.headers['content-encoding']).toBe('br');
      expect(brRes.headers['vary']).toBe('Accept-Encoding');
      expect(brRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(brotliDecompressSync(brRes.body).toString('utf8')).toBe(js);

      const gzipRes = await httpGet(port, '/assets/app-abc123.js', { 'accept-encoding': 'gzip' });
      expect(gzipRes.headers['content-encoding']).toBe('gzip');
      expect(gzipRes.headers.etag).not.toBe(brRes.headers.etag);
      expect(gunzipSync(gzipRes.body).toString('utf8')).toBe(js);

      const headAsset = await httpReq('HEAD', port, '/assets/app-abc123.js', { 'accept-encoding': 'gzip' });
      expect(headAsset.status).toBe(200);
      expect(headAsset.headers['content-encoding']).toBe('gzip');
      expect(headAsset.headers.etag).toBe(gzipRes.headers.etag);
      expect(headAsset.body.length).toBe(0);

      const headSpa = await httpReq('HEAD', port, '/does-not-exist-xyz', { accept: 'text/html' });
      expect(headSpa.status).toBe(200);
      expect(String(headSpa.headers['content-type'])).toContain('text/html');
      expect(headSpa.body.length).toBe(0);

      const notMod = await httpGet(port, '/assets/app-abc123.js', { 'accept-encoding': 'gzip, br', 'if-none-match': String(brRes.headers.etag) });
      expect(notMod.status).toBe(304);
      expect(notMod.body.length).toBe(0);

      const spaFallback = await httpGet(port, '/does-not-exist-xyz', { accept: 'text/html' });
      expect(spaFallback.status).toBe(200);
      expect(spaFallback.headers['cache-control']).toBe('no-cache');
      expect(spaFallback.body.toString('utf8')).toBe(html);

      const apiMissing = await httpGet(port, '/api/does-not-exist', { accept: 'text/html' });
      expect(apiMissing.status).toBe(404);
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
  });
});
