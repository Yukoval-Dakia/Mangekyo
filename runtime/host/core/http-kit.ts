import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import {
  createLearnerHost, DurableJobFailure, LifecycleError,
  type Db, type DbTransaction, type Json, type LearnerId, type ReadTransaction,
} from '../../../kernel/src/host-api.ts';
import { EffectIdentityMismatch, runEffect } from '../../../kernel/src/work/effects.ts';

export type HttpStatusErrorFactory = (status: number, message: string, code?: string) => Error;
export type HttpRouteAction = (req: IncomingMessage, res: ServerResponse, params: readonly string[], url: URL) => Promise<void>;
export type CompiledHttpRoute = { readonly method: string; readonly match: (path: string) => string[] | undefined; readonly action: HttpRouteAction };
export type EndpointFailureRecord = { status: number; message: string; code?: string };

export async function readHttpBody(req: IncomingMessage, limit: number, onTooLarge: () => Error): Promise<Buffer> {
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

export async function readHttpJsonObject(req: IncomingMessage, makeError: HttpStatusErrorFactory, maxBytes = 1024 * 1024): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw makeError(415, '需要 JSON 请求。');
  const raw = await readHttpBody(req, maxBytes, () => makeError(413, '请求内容过长。'));
  try {
    const value = JSON.parse(raw.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Not a JSON object');
    return value as Record<string, unknown>;
  } catch {
    throw makeError(400, '请求格式无效。');
  }
}

export function sendHttpJson(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }).end(JSON.stringify(data));
}

export async function runHttpAbortable(res: ServerResponse, run: (signal: AbortSignal) => Promise<unknown>, status = 200): Promise<void> {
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
  ':ulid': '([0-9A-HJKMNP-TV-Z]{26})', ':slug': '([A-Za-z0-9][A-Za-z0-9_-]{0,79})',
  ':item': '([A-Za-z0-9_.-]{1,128})', ':seg': '([^/]+)',
};

export function compileHttpPattern(path: string) {
  const regex = new RegExp(`^${path.replaceAll('/', '\\/').replaceAll(/:(ulid|slug|item|seg)/g, t => patternTypes[t]!)}$`);
  return { regex, match: (value: string) => regex.exec(value)?.slice(1) };
}

export function createHttpRouteKit(
  routes: CompiledHttpRoute[],
  options: { readonly readJson: (req: IncomingMessage) => Promise<Record<string, unknown>>; readonly parseWatermark: (input: Record<string, unknown>) => string },
) {
  const raw = (method: string, path: string, action: HttpRouteAction) => { routes.push({ method, match: compileHttpPattern(path).match, action }); };
  const json = (method: string, path: string, run: (params: readonly string[], url: URL) => Promise<unknown> | unknown) =>
    raw(method, path, async (_req, res, params, url) => sendHttpJson(res, 200, await run(params, url)));
  type BodyHandler = (input: Record<string, unknown>, params: readonly string[], req: IncomingMessage, res: ServerResponse) => Promise<unknown>;
  const withBody = (method: 'POST' | 'PUT', path: string, run: BodyHandler, status: number | ((result: unknown) => number) = 200) =>
    raw(method, path, async (req, res, params) => {
      const result = await run(await options.readJson(req), params, req, res);
      sendHttpJson(res, typeof status === 'function' ? status(result) : status, result);
    });
  const get = (path: string, run: (params: readonly string[], url: URL) => Promise<unknown> | unknown) => json('GET', path, run);
  const post = (path: string, run: BodyHandler, status: number | ((result: unknown) => number) = 200) => withBody('POST', path, run, status);
  const put = (path: string, run: (input: Record<string, unknown>, params: readonly string[]) => Promise<unknown>) => withBody('PUT', path, run);
  const offline = (path: string, run: (input: Record<string, unknown>, watermark: string, params: readonly string[]) => Promise<unknown>, status: number | ((result: unknown) => number) = 200) =>
    post(path, async (input, params, _req, res) => {
      const watermark = options.parseWatermark(input);
      res.setHeader('X-Deletion-Watermark', watermark);
      return run(input, watermark, params);
    }, status);
  return {
    raw, json, get, post, put, offline, routes, runAbortable: runHttpAbortable,
    pendingStatus: (result: unknown) => ((result as { state?: string }).state === 'pending' ? 202 : 200),
    getOne: (path: string, read: (id: string) => Promise<unknown>) => get(path, ([id]) => read(id!)),
    putOne: (path: string, writeOne: (id: string, input: Record<string, unknown>) => Promise<unknown>) => put(path, (input, [id]) => writeOne(id!, input)),
    postOne: (path: string, writeOne: (id: string, input: Record<string, unknown>) => Promise<unknown>, status: number | ((result: unknown) => number) = 200) =>
      post(path, (input, [id]) => writeOne(id!, input), status),
  };
}

export async function runDurableEndpointEffect(
  db: Db, identity: { ownerId: string; stepKey: string; label: string; input: Json; learner: LearnerId },
  invoke: (providerEffectId: string, checkDispatch: (tx: DbTransaction) => Promise<void>) => Promise<Json>,
  hooks: {
    readonly makeError: HttpStatusErrorFactory; readonly mapError: (error: unknown) => Error | undefined;
    readonly isKnownRequestError: (error: unknown) => boolean; readonly authorize?: (tx: ReadTransaction) => Promise<void>; readonly signal?: AbortSignal;
  },
): Promise<Json> {
  const { learner, ...rest } = identity;
  let thrown: unknown;
  const effect = await runEffect(db, { learner, ownerKind: 'session', ...rest }, async (providerEffectId, checkDispatch) => {
    try { return await invoke(providerEffectId, checkDispatch); }
    catch (error) {
      thrown = error;
      throw error;
    }
  }, hooks.authorize).catch(error => {
    if (error instanceof EffectIdentityMismatch) throw hooks.makeError(409, '同一请求标识已用于不同的参数。', 'duplicate_request_conflict');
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

export const dispatchLockedEffect = <T, R>(
  db: Db, learner: LearnerId, checkDispatch: (tx: DbTransaction) => Promise<void>, authorize: (tx: DbTransaction) => Promise<void>,
  invoke: () => Promise<T>, settle: (started: Promise<T>) => Promise<R>,
): Promise<R> => createLearnerHost(db, learner).startLockedEffect(async tx => {
  await checkDispatch(tx);
  await authorize(tx);
  const started = invoke();
  void started.catch(() => {});
  return { started };
}, ({ started }) => settle(started as Promise<T>));

const staticMimeTypes: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
  '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon',
};
const compressibleExts = new Set(['.js', '.css', '.html', '.json', '.svg', '.webmanifest']);
const defaultCsp =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
  "media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'";

type StaticCacheEntry = { readonly stamp: string; readonly etag: string; readonly raw: Buffer; br?: Buffer; gzip?: Buffer };
const selectEncoding = (header: string | undefined): 'br' | 'gzip' | undefined =>
  !header ? undefined : /\bbr\b/i.test(header) ? 'br' : /\bgzip\b/i.test(header) ? 'gzip' : undefined;
const etagMatches = (ifNoneMatch: string | undefined, etag: string): boolean => {
  if (!ifNoneMatch) return false;
  const clean = etag.replace(/^W\//, '');
  return ifNoneMatch.split(',').map(p => p.trim()).some(p => p === '*' || p === etag || p.replace(/^W\//, '') === clean);
};
const staticCacheControl = (rel: string) =>
  rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable'
    : rel === '/index.html' || rel === '/offline-shell.js' ? 'no-cache' : 'public, max-age=3600';
const tokenMatches = (actual: string | undefined, expected: string): boolean => {
  if (!actual) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
};

export function createLocalSpaHttpServer(options: {
  readonly port: number; readonly allowedHostsEnv?: string | undefined; readonly accessToken?: string | undefined;
  readonly webDistRoot: string; readonly spaPages: ReadonlySet<string>; readonly spaPageRegex: RegExp;
  readonly oauthCallbackPath?: string; readonly oauthCallbackPaths?: readonly string[]; readonly oauthCallbackPattern?: RegExp;
  readonly routes: readonly CompiledHttpRoute[];
  readonly beforeRoutes?: (req: IncomingMessage, res: ServerResponse, path: string, method: string | undefined) => Promise<boolean>;
  readonly makeError: HttpStatusErrorFactory;
  readonly customErrorResponse?: (error: unknown) => { status: number; body: unknown } | undefined;
  readonly isExpectedRequestError: (error: unknown) => { status: number; message: string; responseCode?: string } | undefined;
}) {
  const extraHosts = new Set((options.allowedHostsEnv ?? '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean));
  const accessToken = (options.accessToken ?? process.env.MANGEKYO_ACCESS_TOKEN)?.trim() ?? '';
  const hosts = new Set([...['localhost', '127.0.0.1', '[::1]'].map(host => `${host}:${options.port}`), ...extraHosts]);
  const resolvedRoot = resolve(options.webDistRoot);
  const staticCache = new Map<string, StaticCacheEntry>();
  const denyLocalOnly = (tag: string, meta: Record<string, unknown>) => {
    console.warn(`[studio-http] 403 ${tag}`, meta);
    return options.makeError(403, '此入口仅供本机页面使用。');
  };

  async function resolveStatic(rel: string) {
    const file = resolve(resolvedRoot, '.' + rel);
    const ext = extname(file).toLowerCase();
    const mime = file.startsWith(resolvedRoot + sep) ? staticMimeTypes[ext] : undefined;
    const info = mime ? await stat(file).catch(() => null) : null;
    if (!mime || !info?.isFile()) return undefined;
    const stamp = `${info.mtimeMs}:${info.size}`;
    let entry = staticCache.get(file);
    if (!entry || entry.stamp !== stamp) {
      const raw = await readFile(file).catch(() => null);
      if (!raw) return undefined;
      entry = { stamp, etag: `"${createHash('sha256').update(raw).digest('hex').slice(0, 16)}"`, raw };
      if (staticCache.size >= 256) staticCache.delete(staticCache.keys().next().value!);
      staticCache.set(file, entry);
    }
    return { rel, ext, mime, entry };
  }

  function formatError(error: unknown): { status: number; body: unknown } {
    const custom = options.customErrorResponse?.(error);
    if (custom) return custom;
    if (error instanceof LifecycleError) return { status: error.status, body: { error: error.message, code: error.code } };
    if (error instanceof DurableJobFailure) {
      return { status: error.status, body: { error: error.message, code: error.code, ...(error.next ? { next: error.next } : {}), ...(error.stage ? { stage: error.stage } : {}) } };
    }
    const expected = options.isExpectedRequestError(error);
    if (!expected) console.error('studio request failed', error instanceof Error ? error.name : 'error');
    const code = expected?.responseCode;
    return {
      status: expected?.status ?? 500,
      body: { error: expected?.message ?? '服务未能完成请求。', ...(code ? { code } : {}), ...(code === 'model_unavailable' ? { next: 'settings' } : {}) },
    };
  }

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff').setHeader('Referrer-Policy', 'no-referrer').setHeader('Content-Security-Policy', defaultCsp);
    try {
      const host = req.headers.host?.toLowerCase();
      const origin = req.headers.origin?.toLowerCase();
      if (!host || !hosts.has(host)) throw denyLocalOnly('host', { method: req.method, path: (req.url ?? '/').split('?', 1)[0], host });
      const url = new URL(req.url ?? '/', 'http://' + host);
      const { pathname: path } = url;
      const { method } = req;
      const isApi = path === '/api' || path.startsWith('/api/');
      const isOAuth = path === options.oauthCallbackPath || Boolean(options.oauthCallbackPaths?.includes(path)) || Boolean(options.oauthCallbackPattern?.test(path));
      const isPageGet = (method === 'GET' || method === 'HEAD') && (!isApi || isOAuth);
      if (origin && origin !== 'http://' + host && !(isPageGet && origin === 'null') && !(extraHosts.has(host) && origin === 'https://' + host)) {
        throw denyLocalOnly('origin', { method, path, host, origin });
      }
      const { 'sec-fetch-site': secSite, 'sec-fetch-mode': secMode, 'sec-fetch-dest': secDest } = req.headers;
      if (secSite && secSite !== 'same-origin' && secSite !== 'none' && !(isPageGet && (secMode === 'navigate' || (!secMode && !secDest)))) {
        throw denyLocalOnly('fetch-site', { method, path, secSite, secMode, secDest });
      }
      if (accessToken && isApi && !isOAuth) {
        const token = /^\s*Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '')?.[1] ?? /(?:^|;\s*)mangekyo_token=([^;\s]+)/.exec(req.headers.cookie ?? '')?.[1];
        if (!tokenMatches(token, accessToken)) throw options.makeError(401, '需要有效访问令牌。');
      }
      if (options.beforeRoutes && (await options.beforeRoutes(req, res, path, method))) return;
      for (const route of options.routes) {
        const params = route.method === method ? route.match(path) : undefined;
        if (params) return await route.action(req, res, params, url);
      }
      const isHead = method === 'HEAD';
      if ((method !== 'GET' && !isHead) || isApi) throw options.makeError(404, '这个入口不存在。');
      let decodedPath: string;
      try { decodedPath = decodeURIComponent(path); } catch { throw options.makeError(400, '请求路径无效。'); }
      const isKnownSpa = options.spaPages.has(path) || options.spaPageRegex.test(path);
      let asset = await resolveStatic(isKnownSpa ? '/index.html' : decodedPath);
      if (!asset) {
        const accept = (req.headers.accept ?? '').toLowerCase();
        const wantsSpa = !path.startsWith('/assets/') && (accept.includes('text/html') || (!extname(decodedPath) && !accept.includes('application/json')));
        if (!wantsSpa) throw options.makeError(404, isKnownSpa ? '找不到页面，请先构建界面。' : '找不到页面。');
        asset = await resolveStatic('/index.html');
        if (!asset) throw options.makeError(404, '找不到页面，请先构建界面。');
      }
      const compressible = compressibleExts.has(asset.ext) && asset.entry.raw.length >= 256;
      const encoding = compressible ? selectEncoding(req.headers['accept-encoding']) : undefined;
      const etag = encoding ? `${asset.entry.etag.slice(0, -1)}-${encoding}"` : asset.entry.etag;
      const headers: Record<string, string | number> = {
        'Content-Type': asset.mime, 'Cache-Control': staticCacheControl(asset.rel), ETag: etag,
        ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
      };
      if (etagMatches(req.headers['if-none-match'], etag)) return void res.writeHead(304, headers).end();
      const payload = encoding === 'br'
        ? (asset.entry.br ??= brotliCompressSync(asset.entry.raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }))
        : encoding === 'gzip' ? (asset.entry.gzip ??= gzipSync(asset.entry.raw, { level: 6 })) : asset.entry.raw;
      if (encoding) headers['Content-Encoding'] = encoding;
      headers['Content-Length'] = payload.length;
      res.writeHead(200, headers).end(isHead ? undefined : payload);
    } catch (error) {
      const { status, body } = formatError(error);
      sendHttpJson(res, status, body);
    }
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  return server;
}
