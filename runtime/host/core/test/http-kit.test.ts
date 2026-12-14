import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { createLocalSpaHttpServer, MEMORIZE_UPLOAD_MAX_BYTES, readHttpBody, resolveHttpBodyLimit } from '../http-kit.ts';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';

function httpReq(
  method: 'GET' | 'HEAD' | 'POST' | 'DELETE',
  port: number,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk as Buffer));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const httpGet = (port: number, path: string, headers?: Record<string, string>) => httpReq('GET', port, path, headers);

function checkSimChannel(shell: string) {
  const posted: unknown[] = [];
  const parent = { postMessage: (msg: unknown) => posted.push(msg) };
  const listeners: Record<string, (event: unknown) => void> = {};
  const context = createContext({
    parent, TextEncoder, performance: { now: () => 0 }, length: 0, name: 'ambient', status: 'ok',
    addEventListener: (key: string, fn: (event: unknown) => void) => { listeners[key] = fn; },
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    document: {
      body: { style: {}, replaceChildren() {} },
      createElement: () => ({ style: {}, remove() {}, getContext: () => ({ reset() {} }), addEventListener() {} }),
      head: {
        appendChild(module: { type: string; textContent: string }) {
          expect(module.type).toBe('module');
          runInContext('(function(){"use strict";\n' + module.textContent + '\n})();', context);
        },
      },
    },
  });
  runInContext('globalThis.window = globalThis;\n' + shell, context);
  const channel = { type: 'mangekyo:sim', nonce: 'sim-1' };
  const send = (data: object, source = parent) => listeners.message!({ source, data: { ...channel, ...data } });
  const init = {
    action: 'init', fps: 60, width: 320, height: 180, bind: ['x'],
    script: [
      'const length = 2; let name = "pendulum"; var status = "ready";',
      'if (typeof performance !== "undefined") throw Error("ambient leak");',
      'function onReset(s){s.x=length-2}',
      'function onStep(dt,s){if(name && status) s.x++}',
      'function onDraw(ctx,s,sim){sim.setState({x:s.x, leaked:2})}',
    ].join('\n'),
  };
  send(init, { postMessage: () => 0 });
  send({ ...init, nonce: '' });
  send({ ...init, type: 'mangekyo:mount' });
  expect(posted).toEqual([{ type: 'mangekyo:shell-ready' }]);
  send(init);
  expect(posted.at(-1)).toMatchObject({ ...channel, action: 'ready' });
  const before = posted.length;
  send({ action: 'step', nonce: 'wrong' });
  send({ action: 'state', nonce: 'wrong', patch: { x: 100 } });
  send({ type: 'mangekyo:patch', userScript: 'throw Error()' });
  expect(posted).toHaveLength(before);
  send({ action: 'step' });
  expect(posted.at(-1)).toEqual({ ...channel, action: 'state', patch: { x: 1 } });
}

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
      isExpectedRequestError: e =>
        typeof (e as { status?: unknown })?.status === 'number' ? { status: (e as { status: number }).status, message: (e as Error).message } : undefined,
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

      const notMod = await httpGet(port, '/assets/app-abc123.js', { 'accept-encoding': 'gzip, br', 'if-none-match': String(brRes.headers.etag),
      });
      expect(notMod.status).toBe(304);
      expect(notMod.body.length).toBe(0);

      const spaFallback = await httpGet(port, '/does-not-exist-xyz', { accept: 'text/html' });
      expect(spaFallback.status).toBe(200);
      expect(spaFallback.headers['cache-control']).toBe('no-cache');
      expect(spaFallback.body.toString('utf8')).toBe(html);

      const apiMissing = await httpGet(port, '/api/does-not-exist', { accept: 'text/html' });
      expect(apiMissing.status).toBe(404);

      // Parent SPA keeps strict defaultCsp without unsafe-inline in script-src.
      const spaCsp = String(spaFallback.headers['content-security-policy'] ?? '');
      expect(spaCsp).toContain("script-src 'self'");
      expect(spaCsp).toContain("frame-ancestors 'none'");

      // Dedicated /sandbox/micro-canvas shell serves its own sandbox CSP.
      const shellRes = await httpGet(port, '/sandbox/micro-canvas', { 'sec-fetch-site': 'same-origin' });
      expect(shellRes.status).toBe(200);
      expect(String(shellRes.headers['content-type'])).toBe('text/html; charset=utf-8');
      expect(shellRes.headers['cache-control']).toBe('no-store');
      const shellCsp = String(shellRes.headers['content-security-policy'] ?? '');
      expect(shellCsp).toBe(
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; " +
          "font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
      );
      const shellHtml = shellRes.body.toString('utf8');
      expect(shellHtml).toContain('<meta name="viewport" content="width=device-width,initial-scale=1">');
      expect(shellHtml).toContain('mangekyo:shell-ready');
      expect(shellHtml).not.toMatch(/mangekyo:(mount|patch|locked|mathResult)|MangekyoBridge|innerHTML/);

      const shellHead = await httpReq('HEAD', port, '/sandbox/micro-canvas', { 'sec-fetch-site': 'same-origin' });
      expect(shellHead.status).toBe(200);
      expect(shellHead.body.length).toBe(0);
      expect(shellHead.headers['content-security-policy']).toBe(shellCsp);

      const shellCrossSite = await httpGet(port, '/sandbox/micro-canvas', {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'cors',
      });
      expect(shellCrossSite.status).toBe(403);

      const scriptMatch = /<script>([\s\S]+)<\/script>/.exec(shellHtml);
      expect(scriptMatch).toBeTruthy();
      checkSimChannel(scriptMatch![1]!);
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
  });

  it('supports LAN/Tailscale cookie pairing session and enforces 64MiB memorize upload vs 1MiB JSON limits', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'mangekyo-http-auth-'));
    dirs.push(dist);
    writeFileSync(join(dist, 'index.html'), '<!doctype html><html><body>SPA</body></html>');
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createNetServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const assigned = (probe.address() as { port: number }).port;
        probe.close(() => resolve(assigned));
      });
    });
    const server = createLocalSpaHttpServer({
      port,
      allowedHostsEnv: `study.tailnet.ts.net:${port}`,
      accessToken: 'pair-secret-token+1',
      webDistRoot: dist,
      spaPages: new Set(['/']),
      spaPageRegex: /^\/today$/,
      routes: [
        {
          method: 'GET',
          match: path => (path === '/api/ping' ? [] : undefined),
          action: async (_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }));
          },
        },
      ],
      makeError: (status, message, code) => Object.assign(new Error(message), { status, code }),
      isExpectedRequestError: e => {
        if (typeof (e as { status?: unknown })?.status !== 'number') return undefined;
        const code = (e as { code?: unknown }).code;
        return {
          status: (e as { status: number }).status,
          message: (e as Error).message,
          ...(typeof code === 'string' ? { responseCode: code } : {}),
        };
      },
    });
    await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
    try {
      expect((await httpGet(port, '/', { accept: 'text/html' })).status).toBe(200);
      const unauth = await httpGet(port, '/api/ping');
      expect(unauth.status).toBe(401);
      expect(JSON.parse(unauth.body.toString('utf8'))).toMatchObject({ code: 'auth_required' });
      expect(JSON.parse((await httpGet(port, '/api/auth/session')).body.toString('utf8'))).toEqual({
        authenticated: false,
        required: true,
      });

      const badLogin = await httpReq(
        'POST',
        port,
        '/api/auth/session',
        { 'content-type': 'application/json' },
        JSON.stringify({ token: 'wrong-token' }),
      );
      expect(badLogin.status).toBe(401);
      expect(badLogin.headers['set-cookie']).toBeUndefined();

      const lanLogin = await httpReq(
        'POST',
        port,
        '/api/auth/session',
        { 'content-type': 'application/json' },
        JSON.stringify({ token: 'pair-secret-token+1' }),
      );
      expect(lanLogin.status).toBe(200);
      const lanCookie = String(Array.isArray(lanLogin.headers['set-cookie']) ? lanLogin.headers['set-cookie'][0] : lanLogin.headers['set-cookie']);
      expect(lanCookie).toContain('mangekyo_token=');
      expect(lanCookie).toContain('HttpOnly; SameSite=Lax; Path=/');
      expect(lanCookie).not.toContain('Secure');

      const cookiePair = lanCookie.split(';', 1)[0]!;
      expect((await httpGet(port, '/api/ping', { cookie: cookiePair })).status).toBe(200);
      expect((await httpGet(port, '/api/ping', { authorization: 'Bearer pair-secret-token+1' })).status).toBe(200);

      const httpsLogin = await httpReq(
        'POST',
        port,
        '/api/auth/session',
        {
          host: `study.tailnet.ts.net:${port}`,
          origin: `https://study.tailnet.ts.net:${port}`,
          'x-forwarded-proto': 'https',
          'content-type': 'application/json',
        },
        JSON.stringify({ token: 'pair-secret-token+1' }),
      );
      expect(httpsLogin.status).toBe(200);
      const httpsCookie = String(
        Array.isArray(httpsLogin.headers['set-cookie']) ? httpsLogin.headers['set-cookie'][0] : httpsLogin.headers['set-cookie'],
      );
      expect(httpsCookie).toContain('HttpOnly; SameSite=Lax; Path=/');
      expect(httpsCookie).toContain('; Secure');

      const logout = await httpReq('DELETE', port, '/api/auth/session', { cookie: cookiePair });
      expect(logout.status).toBe(200);
      const clearCookie = String(Array.isArray(logout.headers['set-cookie']) ? logout.headers['set-cookie'][0] : logout.headers['set-cookie']);
      expect(clearCookie).toContain('mangekyo_token=;');
      expect(clearCookie).toContain('Max-Age=0');
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }

    const fakeReq = (url: string, contentType: string, contentLength?: number): IncomingMessage =>
      Object.assign(Readable.from([Buffer.from('ok')]), {
        url,
        headers: { 'content-type': contentType, ...(contentLength !== undefined ? { 'content-length': String(contentLength) } : {}) },
      }) as unknown as IncomingMessage;
    expect(resolveHttpBodyLimit(fakeReq('/api/memorize/import/preview', 'multipart/form-data; boundary=abc'), 50 * 1024 * 1024)).toBe(
      MEMORIZE_UPLOAD_MAX_BYTES,
    );
    expect(resolveHttpBodyLimit(fakeReq('/api/memorize/import/preview', 'application/octet-stream'), 1024 * 1024)).toBe(
      MEMORIZE_UPLOAD_MAX_BYTES,
    );
    expect(resolveHttpBodyLimit(fakeReq('/api/memorize/import/commit', 'application/json'), 1024 * 1024)).toBe(1024 * 1024);
    expect(resolveHttpBodyLimit(fakeReq('/api/settings', 'application/json'), 1024 * 1024)).toBe(1024 * 1024);
    await expect(
      readHttpBody(fakeReq('/api/memorize/import/preview', 'multipart/form-data', MEMORIZE_UPLOAD_MAX_BYTES + 1), 50 * 1024 * 1024, () =>
        new Error('too_large'),
      ),
    ).rejects.toThrow('too_large');
  });

  it('exposes X-Mangekyo-Web-Commit on HEAD /today when MANGEKYO_COMMIT_SHA is set', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'mangekyo-http-commit-'));
    dirs.push(dist);
    writeFileSync(join(dist, 'index.html'), '<!doctype html><html><body>SPA</body></html>');
    const port = await new Promise<number>((resolve, reject) => {
      const probe = createNetServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const assigned = (probe.address() as { port: number }).port;
        probe.close(() => resolve(assigned));
      });
    });
    const server = createLocalSpaHttpServer({
      port,
      webDistRoot: dist,
      spaPages: new Set(['/']),
      spaPageRegex: /^\/today$/,
      routes: [],
      makeError: (status, message) => Object.assign(new Error(message), { status }),
      isExpectedRequestError: e =>
        typeof (e as { status?: unknown })?.status === 'number'
          ? { status: (e as { status: number }).status, message: (e as Error).message }
          : undefined,
    });
    await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
    const prevCommit = process.env.MANGEKYO_COMMIT_SHA;
    try {
      delete process.env.MANGEKYO_COMMIT_SHA;
      const withoutEnv = await httpReq('HEAD', port, '/today');
      expect(withoutEnv.status).toBe(200);
      expect(withoutEnv.headers['x-mangekyo-web-commit']).toBeUndefined();

      process.env.MANGEKYO_COMMIT_SHA = '  0123456789abcdef0123456789abcdef01234567  ';
      const withEnv = await httpReq('HEAD', port, '/today');
      expect(withEnv.status).toBe(200);
      expect(withEnv.headers['x-mangekyo-web-commit']).toBe('0123456789abcdef0123456789abcdef01234567');
    } finally {
      if (prevCommit === undefined) delete process.env.MANGEKYO_COMMIT_SHA;
      else process.env.MANGEKYO_COMMIT_SHA = prevCommit;
      await new Promise<void>(r => server.close(() => r()));
    }
  });

  it('serves a self-contained SIM_SHELL under tsx keepNames without external helpers', () => {
    const hostRoot = resolve(dirname(new URL(import.meta.url).pathname), '../..');
    const tsxLoader = createRequire(join(hostRoot, 'package.json')).resolve('tsx');
    const tsxShell = execFileSync(
      process.execPath,
      [
        '--import',
        tsxLoader,
        '-e',
        'import { SIM_SHELL } from "@mangekyo/presentation-runtime/mkx"; process.stdout.write(SIM_SHELL);',
      ],
      { cwd: hostRoot, encoding: 'utf8' },
    );
    expect(tsxShell).not.toContain('__name');
    const posted: unknown[] = [];
    const context = createContext({
      TextEncoder,
      performance: { now: () => 0 },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      document: {
        body: { style: {}, replaceChildren() {} },
        createElement: () => ({ style: {}, remove() {}, getContext: () => ({ reset() {} }), addEventListener() {} }),
        head: {
          appendChild(module: { type: string; textContent: string }) {
            expect(module.type).toBe('module');
            runInContext('(function(){"use strict";\n' + module.textContent + '\n})();', context);
          },
        },
      },
    });
    const mount = runInContext('globalThis.window = globalThis;\n' + tsxShell + '\nmountSim', context) as (
      init: object,
      send: (msg: unknown) => void,
    ) => (msg: object) => void;
    const handle = mount(
      {
        action: 'init',
        fps: 60,
        width: 320,
        height: 180,
        bind: ['x'],
        state: { x: 0, 'bad key': 9, constructor: 7, leaked: 2 },
        script: [
          'function onReset(s){ s.x = 0; }',
          'function onStep(dt,s){ s.x += 1; }',
          'function onDraw(ctx,s,sim){ sim.setState({ x: s.x, "bad key": 9, leaked: 2 }); }',
        ].join('\n'),
      },
      msg => posted.push(msg),
    );
    expect(posted.at(-1)).toMatchObject({ type: 'mangekyo:sim', action: 'ready' });
    handle({ action: 'step' });
    expect(posted.at(-1)).toEqual({ type: 'mangekyo:sim', action: 'state', patch: { x: 1 } });
  });
});
