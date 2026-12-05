import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import type { Db, DbTransaction, LearnerId, ReadTransaction } from '../../kernel/src/db/types.ts';
import type { Json } from '../../kernel/src/declarations/types.ts';
import { createLearnerHost } from '../../kernel/src/host.ts';
import { LifecycleError } from '../../kernel/src/lifecycle.ts';
import { DurableJobFailure } from '../../kernel/src/durable-jobs.ts';
import { EffectIdentityMismatch, runEffect } from '../../kernel/src/work/effects.ts';

export type HttpStatusErrorFactory = (status: number, message: string, code?: string) => Error;

export async function readHttpBody(
  req: IncomingMessage,
  limit: number,
  onTooLarge: () => Error,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) {
      req.resume();
      throw onTooLarge();
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function readHttpJsonObject(
  req: IncomingMessage,
  makeError: HttpStatusErrorFactory,
  maxBytes = 1024 * 1024,
): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw makeError(415, '需要 JSON 请求。');
  }
  const raw = await readHttpBody(req, maxBytes, () => makeError(413, '请求内容过长。'));
  try {
    const value = JSON.parse(raw.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Not a JSON object');
    }
    return value as Record<string, unknown>;
  } catch {
    throw makeError(400, '请求格式无效。');
  }
}

export function sendHttpJson(response: ServerResponse, status: number, data: unknown): void {
  response
    .writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    .end(JSON.stringify(data));
}

export async function runHttpAbortable(
  res: ServerResponse,
  run: (signal: AbortSignal) => Promise<unknown>,
  status = 200,
): Promise<void> {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  try {
    const result = await run(controller.signal);
    if (!controller.signal.aborted) sendHttpJson(res, status, result);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  }
}

const patternTypes: Record<string, string> = {
  ':ulid': '([0-9A-HJKMNP-TV-Z]{26})',
  ':slug': '([A-Za-z0-9][A-Za-z0-9_-]{0,79})',
  ':item': '([A-Za-z0-9_.-]{1,128})',
  ':seg': '([^/]+)',
};

export function compileHttpPattern(path: string) {
  const regex = new RegExp(`^${path.replaceAll('/', '\\/').replaceAll(/:(ulid|slug|item|seg)/g, t => patternTypes[t]!)}$`);
  return { regex, match: (value: string) => regex.exec(value)?.slice(1) };
}

export type HttpRouteAction = (
  req: IncomingMessage,
  res: ServerResponse,
  params: readonly string[],
  url: URL,
) => Promise<void>;

export type CompiledHttpRoute = {
  readonly method: string;
  readonly match: (path: string) => string[] | undefined;
  readonly action: HttpRouteAction;
};

export function createHttpRouteKit(
  routes: CompiledHttpRoute[],
  options: {
    readonly readJson: (req: IncomingMessage) => Promise<Record<string, unknown>>;
    readonly parseWatermark: (input: Record<string, unknown>) => string;
  },
) {
  const raw = (method: string, path: string, action: HttpRouteAction) => {
    routes.push({ method, match: compileHttpPattern(path).match, action });
  };
  const json = (method: string, path: string, run: (params: readonly string[], url: URL) => Promise<unknown> | unknown) =>
    raw(method, path, async (_req, res, params, url) => sendHttpJson(res, 200, await run(params, url)));
  const get = (path: string, run: (params: readonly string[], url: URL) => Promise<unknown> | unknown) =>
    json('GET', path, run);
  type PostHandler = (
    input: Record<string, unknown>,
    params: readonly string[],
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<unknown>;
  const post = (path: string, run: PostHandler, status: number | ((result: unknown) => number) = 200) =>
    raw('POST', path, async (req, res, params) => {
      const result = await run(await options.readJson(req), params, req, res);
      sendHttpJson(res, typeof status === 'function' ? status(result) : status, result);
    });
  const put = (path: string, run: (input: Record<string, unknown>, params: readonly string[]) => Promise<unknown>) =>
    raw('PUT', path, async (req, res, params) => sendHttpJson(res, 200, await run(await options.readJson(req), params)));
  const offline = (
    path: string,
    run: (input: Record<string, unknown>, watermark: string, params: readonly string[]) => Promise<unknown>,
    status: number | ((result: unknown) => number) = 200,
  ) =>
    post(path, async (input, params, _req, res) => {
      const watermark = options.parseWatermark(input);
      res.setHeader('X-Deletion-Watermark', watermark);
      return run(input, watermark, params);
    }, status);
  const pendingStatus = (result: unknown) => ((result as { state?: string }).state === 'pending' ? 202 : 200);
  const getOne = (path: string, read: (id: string) => Promise<unknown>) => get(path, ([id]) => read(id!));
  const putOne = (path: string, writeOne: (id: string, input: Record<string, unknown>) => Promise<unknown>) =>
    put(path, (input, [id]) => writeOne(id!, input));
  const postOne = (
    path: string,
    writeOne: (id: string, input: Record<string, unknown>) => Promise<unknown>,
    status: number | ((result: unknown) => number) = 200,
  ) => post(path, (input, [id]) => writeOne(id!, input), status);
  return { raw, json, get, post, put, offline, getOne, putOne, postOne, runAbortable: runHttpAbortable, pendingStatus, routes };
}

export type EndpointFailureRecord = { status: number; message: string; code?: string };

export async function runDurableEndpointEffect(
  db: Db,
  identity: { ownerId: string; stepKey: string; label: string; input: Json; learner: LearnerId },
  invoke: (providerEffectId: string, checkDispatch: (tx: DbTransaction) => Promise<void>) => Promise<Json>,
  hooks: {
    readonly makeError: HttpStatusErrorFactory;
    readonly mapError: (error: unknown) => Error | undefined;
    readonly isKnownRequestError: (error: unknown) => boolean;
    readonly authorize?: (tx: ReadTransaction) => Promise<void>;
    readonly signal?: AbortSignal;
  },
): Promise<Json> {
  const { learner, ...rest } = identity;
  let thrown: unknown;
  const effect = await runEffect(
    db,
    { learner, ownerKind: 'session', ...rest },
    async (providerEffectId, checkDispatch) => {
      try {
        return await invoke(providerEffectId, checkDispatch);
      } catch (error) {
        thrown = error;
        throw error;
      }
    },
    hooks.authorize,
  ).catch(error => {
    if (error instanceof EffectIdentityMismatch) {
      throw hooks.makeError(409, '同一请求标识已用于不同的参数。', 'duplicate_request_conflict');
    }
    throw hooks.mapError(error) ?? error;
  });
  if (effect.kind === 'done') return effect.result;
  if (thrown !== undefined) {
    if (hooks.signal?.aborted) throw thrown;
    const mapped = hooks.mapError(thrown);
    if (mapped) throw mapped;
    if (hooks.isKnownRequestError(thrown)) throw thrown;
  }
  throw hooks.makeError(409, '上次请求结果未能确认，为避免重复扣费请更换请求标识。', 'effect_outcome_unknown');
}

export function dispatchLockedEffect<T, R>(
  db: Db,
  learner: LearnerId,
  checkDispatch: (tx: DbTransaction) => Promise<void>,
  authorize: (tx: DbTransaction) => Promise<void>,
  invoke: () => Promise<T>,
  settle: (started: Promise<T>) => Promise<R>,
): Promise<R> {
  return createLearnerHost(db, learner).startLockedEffect(
    async tx => {
      await checkDispatch(tx);
      await authorize(tx);
      const started = invoke();
      void started.catch(() => {});
      return { started };
    },
    ({ started }) => settle(started as Promise<T>),
  );
}

const staticMimeTypes: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

const compressibleExts = new Set(['.js', '.css', '.html', '.json', '.svg', '.webmanifest']);

type StaticCacheEntry = {
  readonly stamp: string;
  readonly etag: string;
  readonly raw: Buffer;
  br?: Buffer;
  gzip?: Buffer;
};

function selectEncoding(acceptEncoding: string | undefined): 'br' | 'gzip' | undefined {
  if (!acceptEncoding) return undefined;
  if (/\bbr\b/i.test(acceptEncoding)) return 'br';
  if (/\bgzip\b/i.test(acceptEncoding)) return 'gzip';
  return undefined;
}

function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const clean = etag.replace(/^W\//, '');
  return ifNoneMatch
    .split(',')
    .map(part => part.trim())
    .some(part => part === '*' || part === etag || part.replace(/^W\//, '') === clean);
}

function staticCacheControl(targetRel: string): string {
  if (targetRel.startsWith('/assets/')) return 'public, max-age=31536000, immutable';
  if (targetRel === '/index.html' || targetRel === '/offline-shell.js') return 'no-cache';
  return 'public, max-age=3600';
}

const defaultCsp =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
  "media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'";

function tokenMatches(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createLocalSpaHttpServer(options: {
  readonly port: number;
  readonly allowedHostsEnv?: string | undefined;
  readonly accessToken?: string | undefined;
  readonly webDistRoot: string;
  readonly spaPages: ReadonlySet<string>;
  readonly spaPageRegex: RegExp;
  readonly oauthCallbackPath?: string;
  readonly oauthCallbackPaths?: readonly string[];
  readonly oauthCallbackPattern?: RegExp;
  readonly routes: readonly CompiledHttpRoute[];
  readonly beforeRoutes?: (req: IncomingMessage, res: ServerResponse, path: string, method: string | undefined) => Promise<boolean>;
  readonly makeError: HttpStatusErrorFactory;
  readonly customErrorResponse?: (error: unknown) => { status: number; body: unknown } | undefined;
  readonly isExpectedRequestError: (error: unknown) => { status: number; message: string; responseCode?: string } | undefined;
}) {
  const extraHosts = new Set(
    (options.allowedHostsEnv ?? '')
      .split(',')
      .map(h => h.trim().toLowerCase())
      .filter(Boolean),
  );
  const accessToken = (options.accessToken ?? process.env.MANGEKYO_ACCESS_TOKEN)?.trim() ?? '';
  const hosts = new Set([...['localhost', '127.0.0.1', '[::1]'].map(host => `${host}:${options.port}`), ...extraHosts]);
  const resolvedRoot = resolve(options.webDistRoot);
  const staticCache = new Map<string, StaticCacheEntry>();
  async function loadStaticAsset(file: string): Promise<StaticCacheEntry | undefined> {
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return undefined;
    const stamp = `${info.mtimeMs}:${info.size}`;
    const existing = staticCache.get(file);
    if (existing && existing.stamp === stamp) return existing;
    const raw = await readFile(file).catch(() => null);
    if (!raw) return undefined;
    const etag = `"${createHash('sha256').update(raw).digest('hex').slice(0, 16)}"`;
    const entry: StaticCacheEntry = { stamp, etag, raw };
    if (staticCache.size >= 256) {
      const oldest = staticCache.keys().next().value;
      if (oldest !== undefined) staticCache.delete(oldest);
    }
    staticCache.set(file, entry);
    return entry;
  }
  const server = createServer(async (req, res) => {
    res
      .setHeader('X-Content-Type-Options', 'nosniff')
      .setHeader('Referrer-Policy', 'no-referrer')
      .setHeader('Content-Security-Policy', defaultCsp);
    try {
      const host = req.headers.host?.toLowerCase();
      const origin = req.headers.origin?.toLowerCase();
      if (!host || !hosts.has(host)) {
        console.warn('[studio-http] 403 host', { method: req.method, path: (req.url ?? '/').split('?', 1)[0], host });
        throw options.makeError(403, '此入口仅供本机页面使用。');
      }
      const url = new URL(req.url ?? '/', 'http://' + host);
      const path = url.pathname;
      const method = req.method;
      const isOAuthCallback =
        (options.oauthCallbackPath !== undefined && path === options.oauthCallbackPath) ||
        (options.oauthCallbackPaths !== undefined && options.oauthCallbackPaths.includes(path)) ||
        (options.oauthCallbackPattern !== undefined && options.oauthCallbackPattern.test(path));
      const isPageGet =
        (method === 'GET' || method === 'HEAD') &&
        ((path !== '/api' && !path.startsWith('/api/')) || isOAuthCallback);
      const allowedOrigin =
        !origin ||
        origin === 'http://' + host ||
        (isPageGet && origin === 'null') ||
        (extraHosts.has(host) && origin === 'https://' + host);
      if (!allowedOrigin) {
        console.warn('[studio-http] 403 origin', { method, path, host, origin });
        throw options.makeError(403, '此入口仅供本机页面使用。');
      }
      const secSite = req.headers['sec-fetch-site'];
      const secMode = req.headers['sec-fetch-mode'];
      const secDest = req.headers['sec-fetch-dest'];
      const crossSiteNav = isPageGet && (secMode === 'navigate' || (!secMode && !secDest));
      if (secSite && secSite !== 'same-origin' && secSite !== 'none' && !crossSiteNav) {
        console.warn('[studio-http] 403 fetch-site', { method, path, secSite, secMode, secDest });
        throw options.makeError(403, '此入口仅供本机页面使用。');
      }
      if (
        accessToken &&
        (path === '/api' || path.startsWith('/api/')) &&
        !isOAuthCallback
      ) {
        const bearer = /^\s*Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '')?.[1];
        const cookieToken = /(?:^|;\s*)mangekyo_token=([^;\s]+)/.exec(req.headers.cookie ?? '')?.[1];
        if (!tokenMatches(bearer ?? cookieToken, accessToken)) {
          throw options.makeError(401, '需要有效访问令牌。');
        }
      }
      if (options.beforeRoutes && (await options.beforeRoutes(req, res, path, method))) return;
      for (const entry of options.routes) {
        if (entry.method === method) {
          const params = entry.match(path);
          if (params) {
            await entry.action(req, res, params, url);
            return;
          }
        }
      }
      const isHead = method === 'HEAD';
      if ((method !== 'GET' && !isHead) || path === '/api' || path.startsWith('/api/')) throw options.makeError(404, '这个入口不存在。');
      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(path);
      } catch {
        throw options.makeError(400, '请求路径无效。');
      }
      const isKnownSpa = options.spaPages.has(path) || options.spaPageRegex.test(path);
      let targetRel = isKnownSpa ? '/index.html' : decodedPath;
      let file = resolve(resolvedRoot, '.' + targetRel);
      let ext = extname(file).toLowerCase();
      let mime = file.startsWith(resolvedRoot + sep) ? staticMimeTypes[ext] : undefined;
      let entry = mime ? await loadStaticAsset(file) : undefined;
      if (!entry) {
        const accept = (req.headers.accept ?? '').toLowerCase();
        const wantsSpaFallback =
          !path.startsWith('/assets/') &&
          (accept.includes('text/html') || (!extname(decodedPath) && !accept.includes('application/json')));
        if (!wantsSpaFallback) throw options.makeError(404, isKnownSpa ? '找不到页面，请先构建界面。' : '找不到页面。');
        targetRel = '/index.html';
        file = resolve(resolvedRoot, './index.html');
        ext = '.html';
        mime = staticMimeTypes['.html']!;
        entry = await loadStaticAsset(file);
        if (!entry) throw options.makeError(404, '找不到页面，请先构建界面。');
      }
      const cacheControl = staticCacheControl(targetRel);
      const compressible = compressibleExts.has(ext) && entry.raw.length >= 256;
      const encoding = compressible ? selectEncoding(req.headers['accept-encoding']) : undefined;
      const etag = encoding ? `${entry.etag.slice(0, -1)}-${encoding}"` : entry.etag;
      const headers: Record<string, string | number> = {
        'Content-Type': mime!,
        'Cache-Control': cacheControl,
        ETag: etag,
        ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
      };
      if (etagMatches(req.headers['if-none-match'], etag)) {
        res.writeHead(304, headers).end();
        return;
      }
      let payload = entry.raw;
      if (encoding === 'br') {
        entry.br ??= brotliCompressSync(entry.raw, {
          params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
        });
        payload = entry.br;
        headers['Content-Encoding'] = 'br';
      } else if (encoding === 'gzip') {
        entry.gzip ??= gzipSync(entry.raw, { level: 6 });
        payload = entry.gzip;
        headers['Content-Encoding'] = 'gzip';
      }
      headers['Content-Length'] = payload.length;
      if (isHead) {
        res.writeHead(200, headers).end();
        return;
      }
      res.writeHead(200, headers).end(payload);
    } catch (error) {
      const custom = options.customErrorResponse?.(error);
      if (custom) {
        sendHttpJson(res, custom.status, custom.body);
        return;
      }
      if (error instanceof LifecycleError) {
        sendHttpJson(res, error.status, { error: error.message, code: error.code });
        return;
      }
      if (error instanceof DurableJobFailure) {
        sendHttpJson(res, error.status, {
          error: error.message,
          code: error.code,
          ...(error.next ? { next: error.next } : {}),
          ...(error.stage ? { stage: error.stage } : {}),
        });
        return;
      }
      const expected = options.isExpectedRequestError(error);
      if (!expected) console.error('studio request failed', error instanceof Error ? error.name : 'error');
      sendHttpJson(res, expected ? expected.status : 500, {
        error: expected ? expected.message : '服务未能完成请求。',
        ...(expected?.responseCode ? { code: expected.responseCode } : {}),
        ...(expected?.responseCode === 'model_unavailable' ? { next: 'settings' } : {}),
      });
    }
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  return server;
}
