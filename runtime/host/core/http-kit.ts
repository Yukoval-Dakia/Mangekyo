import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { SIM_SHELL } from '@mangekyo/presentation-runtime/mkx';
import { MICRO_CANVAS_KIT_SCRIPT } from '@mangekyo/presentation-runtime/micro-canvas-kit';
import {
  DurableJobFailure, LifecycleError,
  type Db, type DbTransaction, type Json, type LearnerId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { EffectIdentityMismatch, runEffect } from '@mangekyo/kernel/host-api';
import { activeActivityAttempt } from '@mangekyo/temporal';
import { createLearnerHost } from './learner-host.ts';

export type HttpStatusErrorFactory = (status: number, message: string, code?: string, field?: string) => Error;
export type HttpRouteAction = (req: IncomingMessage, res: ServerResponse, params: readonly string[], url: URL) => Promise<void>;
export type CompiledHttpRoute = {
  readonly method: string; readonly match: (path: string) => string[] | undefined; readonly action: HttpRouteAction
};
export type EndpointFailureRecord = { status: number; message: string; code?: string };

export const MEMORIZE_UPLOAD_MAX_BYTES = 64 * 1024 * 1024;
const memorizeBinaryMediaTypes = new Set([
  'multipart/form-data',
  'application/octet-stream',
  'application/zip',
  'application/x-zip-compressed',
]);

export function resolveHttpBodyLimit(req: IncomingMessage, limit: number): number {
  const pathname = (req.url ?? '').split('?', 1)[0] ?? '';
  if (!pathname.startsWith('/api/memorize/')) return limit;
  const mediaType = (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return memorizeBinaryMediaTypes.has(mediaType) ? Math.max(limit, MEMORIZE_UPLOAD_MAX_BYTES) : limit;
}

export async function readHttpBody(req: IncomingMessage, limit: number, onTooLarge: () => Error): Promise<Buffer> {
  const effectiveLimit = resolveHttpBodyLimit(req, limit);
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > effectiveLimit) {
    // Closing a non-persistent connection during the client's write can reset it before
    // the 413 arrives. Discard in-flight bytes without buffering or waiting on a stalled sender.
    if (!req.destroyed && !req.readableEnded) await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(deadline);
        req.off('end', finish).off('close', finish).off('error', finish);
        resolve();
      };
      const deadline = setTimeout(finish, 100);
      req.once('end', finish).once('close', finish).once('error', finish).resume();
    });
    throw onTooLarge();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > effectiveLimit) {
      req.resume();
      throw onTooLarge();
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function readHttpJsonObject(
  req: IncomingMessage, makeError: HttpStatusErrorFactory, maxBytes = 1024 * 1024,
): Promise<Record<string, unknown>> {
  const contentType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') throw makeError(415, '暂不支持这种提交格式，请刷新后重试。');
  const raw = await readHttpBody(req, maxBytes, () => makeError(413, '请求内容过长。'));
  try {
    const value = JSON.parse(raw.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Not a JSON object');
    return value as Record<string, unknown>;
  } catch {
    throw makeError(400, '请求格式无效。', 'invalid_body');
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
  options: {
    readonly readJson: (req: IncomingMessage) => Promise<Record<string, unknown>>;
    readonly parseWatermark: (input: Record<string, unknown>) => string
  },
) {
  const raw = (method: string, path: string, action: HttpRouteAction) => {
    routes.push({ method, match: compileHttpPattern(path).match, action });
  };
  const json = (method: string, path: string, run: (params: readonly string[], url: URL) => Promise<unknown> | unknown) =>
    raw(method, path, async (_req, res, params, url) => sendHttpJson(res, 200, await run(params, url)));
  type StatusSpec = number | ((result: unknown) => number);
  type BodyHandler = (
    input: Record<string, unknown>, params: readonly string[], req: IncomingMessage, res: ServerResponse
  ) => Promise<unknown>;
  const withBody = (method: 'POST' | 'PUT', path: string, run: BodyHandler, status: StatusSpec = 200) =>
    raw(method, path, async (req, res, params) => {
      const result = await run(await options.readJson(req), params, req, res);
      sendHttpJson(res, typeof status === 'function' ? status(result) : status, result);
    });
  const get = (path: string, run: (params: readonly string[], url: URL) => Promise<unknown> | unknown) => json('GET', path, run);
  const post = (path: string, run: BodyHandler, status: StatusSpec = 200) => withBody('POST', path, run, status);
  const put = (path: string, run: (input: Record<string, unknown>, params: readonly string[]) => Promise<unknown>) =>
    withBody('PUT', path, run);
  const offline = (
    path: string,
    run: (input: Record<string, unknown>, watermark: string, params: readonly string[]) => Promise<unknown>,
    status: StatusSpec = 200,
  ) =>
    post(path, async (input, params, _req, res) => {
      const watermark = options.parseWatermark(input);
      res.setHeader('X-Deletion-Watermark', watermark);
      return run(input, watermark, params);
    }, status);
  return {
    raw, json, get, post, put, offline, routes, runAbortable: runHttpAbortable,
    pendingStatus: (result: unknown) => ((result as { state?: string }).state === 'pending' ? 202 : 200),
    getOne: (path: string, read: (id: string) => Promise<unknown>) => get(path, ([id]) => read(id!)),
    putOne: (path: string, writeOne: (id: string, input: Record<string, unknown>) => Promise<unknown>) =>
      put(path, (input, [id]) => writeOne(id!, input)),
    postOne: (path: string, writeOne: (id: string, input: Record<string, unknown>) => Promise<unknown>, status: StatusSpec = 200) =>
      post(path, (input, [id]) => writeOne(id!, input), status),
  };
}

export async function runDurableEndpointEffect(
  db: Db, identity: { ownerId: string; stepKey: string; label: string; input: Json; learner: LearnerId },
  invoke: (providerEffectId: string, checkDispatch: (tx: DbTransaction) => Promise<void>) => Promise<Json>,
  hooks: {
    readonly makeError: HttpStatusErrorFactory; readonly mapError: (error: unknown) => Error | undefined;
    readonly isKnownRequestError: (error: unknown) => boolean; readonly authorize?: (tx: ReadTransaction) => Promise<void>;
    readonly signal?: AbortSignal; readonly localZeroCost?: boolean; readonly hasDispatched?: () => boolean;
  },
): Promise<Json> {
  const { learner, ...rest } = identity;
  let thrown: unknown;
  hooks.signal?.throwIfAborted();
  const attempt = hooks.localZeroCost ? activeActivityAttempt() : undefined;
  const localAttempt = attempt?.identity;
  const cancellation = hooks.signal && {
    signal: hooks.signal,
    safeToRelease: () => hooks.localZeroCost === true || hooks.hasDispatched?.() === false,
  };
  const effect = await runEffect(db, {
    learner, ownerKind: 'session', ...rest, ...(localAttempt && { localAttempt }), ...(cancellation && { cancellation }),
  }, async (providerEffectId, checkDispatch) => {
    try { return await invoke(providerEffectId, checkDispatch); }
    catch (error) {
      thrown = error;
      throw error;
    }
  }, hooks.authorize).catch(error => {
    if (error instanceof EffectIdentityMismatch) throw hooks.makeError(409, '这次的设置和上次不同，请重新提交。', 'duplicate_request_conflict');
    throw hooks.mapError(error) ?? error;
  });
  if (effect.kind === 'done') return effect.result;
  // A displaced worker must not mark the newer attempt's durable job failed.
  if (effect.superseded && attempt) {
    attempt.abort();
    throw new Error('Effect reservation no longer active');
  }
  if (thrown !== undefined) {
    if (hooks.signal?.aborted) throw thrown;
    const mapped = hooks.mapError(thrown);
    if (mapped) throw mapped;
    if (hooks.isKnownRequestError(thrown)) throw thrown;
  }
  throw hooks.makeError(409, '刚才这次生成没确认成功，请重新试一次。', 'effect_outcome_unknown');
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
const microCanvasShellCsp =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; " +
  "font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'";
const microCanvasShellBuf = Buffer.from([
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1"></head>',
  '<body><div id="mc-root"></div><script>',
  '(function(){var mounted=false,NONCE="",state={},styleEl=null,baseCss="",lastScript="",mathTargets={};',
  SIM_SHELL,
  'var simMode=false,simMessage;',
  'function post(p){try{window.parent.postMessage(NONCE?Object.assign({nonce:NONCE},p):p,"*");}catch(_){}}',
  'function applyTheme(t,tok){document.documentElement.dataset.theme=t==="dark"?"dark":"light";',
  'if(tok&&typeof tok==="object")Object.keys(tok).forEach(function(k){',
  'if(k.indexOf("--")===0)document.documentElement.style.setProperty(k,String(tok[k]));});}',
  'function applyLocked(lk){var r=document.getElementById("mc-root");if(!r)return;',
  'r.inert=!!lk;if(r.style){r.style.pointerEvents=lk?"none":"";r.style.opacity=lk?"0.86":"";}}',
  'function measure(){var r=document.getElementById("mc-root")||document.body;if(!r||!NONCE)return;',
  'var bh=document.body?document.body.offsetHeight:0;',
  'post({type:"mangekyo:height",height:Math.min(6000,Math.max(r.scrollHeight,r.offsetHeight,bh,120)+12)});}',
  'function syncHeight(){measure();if(typeof requestAnimationFrame==="function")requestAnimationFrame(measure);}',
  'function setBody(h,mp){var r=document.getElementById("mc-root")||document.body,c=mp&&window.MangekyoCanvas;' +
    'if(c&&c.morph)c.morph(r,h);else if(r)r.innerHTML=h;}',
  'function runScript(s){if(typeof s==="string"&&s.trim()&&s!==lastScript){lastScript=s;',
  'var sc=document.createElement("script");sc.textContent=s;document.body.appendChild(sc);}}',
  'window.addEventListener("error",function(ev){',
  'if(simMode){ev.preventDefault();post({type:"mangekyo:sim",action:"error"});return;}',
  'if(NONCE)post({type:"mangekyo:error",message:ev&&ev.message?ev.message:"script error"});});',
  'window.addEventListener("unhandledrejection",function(ev){if(!NONCE)return;',
  'if(simMode){ev.preventDefault();post({type:"mangekyo:sim",action:"error"});return;}',
  'post({type:"mangekyo:error",message:ev&&ev.reason?(ev.reason.message||String(ev.reason)):"unhandled rejection"});});',
  'window.addEventListener("message",function(ev){if(ev.source!==window.parent)return;',
  'var m=ev&&ev.data;if(!m||typeof m!=="object")return;',
  'if(simMode){if(m.type==="mangekyo:sim"&&m.nonce===NONCE&&simMessage)simMessage(m);return;}',
  'if(m.type==="mangekyo:sim"&&m.action==="init"){',
  'if(mounted||typeof m.nonce!=="string"||!m.nonce)return;',
  'mounted=true;simMode=true;NONCE=m.nonce;',
  'try{simMessage=mountSim(m,post);}catch{post({type:"mangekyo:sim",action:"error"});}return;}',
  'if(m.type==="mangekyo:mount"){if(mounted||typeof m.nonce!=="string"||!m.nonce)return;',
  'mounted=true;NONCE=m.nonce;baseCss=String(m.baseCss||"");',
  'state=Object.assign({},m.initialState&&typeof m.initialState==="object"?m.initialState:{});',
  'applyTheme(m.theme,m.tokens);',
  'window.MangekyoCalc=Object.freeze(m.calcSnapshots&&typeof m.calcSnapshots==="object"?m.calcSnapshots:{});',
  MICRO_CANVAS_KIT_SCRIPT,
  'window.MangekyoBridge=Object.freeze({getState:function(){return Object.assign({},state);},',
  'setState:function(p){if(!p||typeof p!=="object")return;state=Object.assign({},state,p);',
  'post({type:"mangekyo:setState",patch:p});},',
  'submit:function(p){if(p&&typeof p==="object")post({type:"mangekyo:submit",capturePayload:p});},',
  'reportHeight:function(px){if(typeof px==="number"&&isFinite(px))post({type:"mangekyo:height",height:px});},',
  'reportError:function(msg){post({type:"mangekyo:error",message:String(msg||"runtime error")});}});',
  'var st=document.createElement("style");st.id="mc-st";st.textContent=baseCss+String(m.userStyle||"");',
  'styleEl=st;document.head.appendChild(st);setBody(String(m.bodyMarkup||""));',
  'if(m.locked!==undefined)applyLocked(!!m.locked);runScript(m.userScript);hydrateAuto();',
  'post({type:"mangekyo:ready"});syncHeight();',
  'if(typeof ResizeObserver==="function"){var r=document.getElementById("mc-root"),obs=new ResizeObserver(measure);',
  'if(r)obs.observe(r);obs.observe(document.documentElement);}return;}',
  'if(!mounted||m.nonce!==NONCE)return;',
  'if(m.type==="mangekyo:theme")applyTheme(m.theme,m.tokens);',
  'else if(m.type==="mangekyo:locked")applyLocked(!!m.locked);',
  'else if(m.type==="mangekyo:mathResult"&&typeof m.id==="string"&&mathTargets[m.id]){',
  'mathTargets[m.id].innerHTML=String(m.html||"");delete mathTargets[m.id];syncHeight();}',
  'else if(m.type==="mangekyo:patch"){if(typeof m.baseCss==="string")baseCss=m.baseCss;',
  'var stEl=styleEl||document.getElementById("mc-st");',
  'if(stEl&&(typeof m.userStyle==="string"||typeof m.baseCss==="string"))stEl.textContent=baseCss+String(m.userStyle||"");',
  'if(typeof m.bodyMarkup==="string")setBody(m.bodyMarkup,true);runScript(m.userScript);',
  'if(window.MangekyoCanvas&&window.MangekyoCanvas.hydrateAuto)window.MangekyoCanvas.hydrateAuto();syncHeight();}',
  'else if(m.type==="mangekyo:state"&&m.state&&typeof m.state==="object"){',
  'state=Object.assign({},state,m.state);',
  'window.dispatchEvent(new CustomEvent("mangekyo:state",{detail:Object.assign({},state)}));}});',
  'post({type:"mangekyo:shell-ready"});})();</script></body></html>',
].join('\n'), 'utf8');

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
  const a = createHash('sha256').update(actual, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
};
const readAuthCookie = (cookieHeader: string | undefined): string | undefined => {
  const raw = /(?:^|;\s*)mangekyo_token=([^;\s]+)/.exec(cookieHeader ?? '')?.[1];
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};
const extractRequestToken = (req: IncomingMessage): string | undefined =>
  /^\s*Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '')?.[1] ?? readAuthCookie(req.headers.cookie);
const isHttpsRequest = (req: IncomingMessage, origin: string | undefined): boolean => {
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',', 1)[0]?.trim().toLowerCase();
  const encrypted = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
  return encrypted || forwarded === 'https' || Boolean(origin?.startsWith('https://'));
};
const authSessionCookie = (value: string, secure: boolean, clear = false): string => {
  const lifetime = clear ? 'Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT' : 'Max-Age=2592000';
  return `mangekyo_token=${value}; HttpOnly; SameSite=Lax; Path=/; ${lifetime}${secure ? '; Secure' : ''}`;
};

export type SpaServerOptions = {
  readonly port: number; readonly allowedHostsEnv?: string | undefined; readonly accessToken?: string | undefined;
  readonly webDistRoot: string; readonly spaPages: ReadonlySet<string>; readonly spaPageRegex: RegExp;
  readonly oauthCallbackPath?: string; readonly oauthCallbackPaths?: readonly string[]; readonly oauthCallbackPattern?: RegExp;
  readonly routes: readonly CompiledHttpRoute[];
  readonly beforeRoutes?: (req: IncomingMessage, res: ServerResponse, path: string, method: string | undefined) => Promise<boolean>;
  readonly makeError: HttpStatusErrorFactory;
  readonly customErrorResponse?: (error: unknown) => { status: number; body: unknown } | undefined;
  readonly isExpectedRequestError: (error: unknown) =>
    { status: number; message: string; responseCode?: string; field?: string } | undefined;
};

export function createLocalSpaHttpServer(options: SpaServerOptions) {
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
    if (error instanceof LifecycleError) {
      const field = 'field' in error && typeof error.field === 'string' ? error.field : undefined;
      return { status: error.status, body: requestErrorBody(error.status, error.message, error.code, field) };
    }
    if (error instanceof DurableJobFailure) {
      return {
        status: error.status,
        body: {
          error: error.message, code: error.code,
          ...(error.next ? { next: error.next } : {}), ...(error.stage ? { stage: error.stage } : {}),
        },
      };
    }
    const expected = options.isExpectedRequestError(error);
    if (!expected) console.error('studio request failed', error instanceof Error ? error.name : 'error');
    const status = expected?.status ?? 500;
    return {
      status,
      body: {
        ...requestErrorBody(status, expected?.message ?? '这次操作没能完成，请稍后重试。', expected?.responseCode, expected?.field),
        ...(expected?.responseCode === 'model_unavailable' ? { next: 'settings' } : {}),
      },
    };
  }

  function checkRequest(req: IncomingMessage) {
    const { method } = req;
    const host = req.headers.host?.toLowerCase();
    const origin = req.headers.origin?.toLowerCase();
    if (!host || !hosts.has(host)) throw denyLocalOnly('host', { method: req.method, path: (req.url ?? '/').split('?', 1)[0], host });
    const url = new URL(req.url ?? '/', 'http://' + host);
    const { pathname: path } = url;
    const isApi = path === '/api' || path.startsWith('/api/');
    const isOAuth = path === options.oauthCallbackPath || options.oauthCallbackPaths?.includes(path)
      || options.oauthCallbackPattern?.test(path);
    const canRead = method === 'GET' || method === 'HEAD';
    const isPageGet = canRead && (!isApi || isOAuth);
    if (origin && origin !== 'http://' + host && !(isPageGet && origin === 'null')
      && !(extraHosts.has(host) && origin === 'https://' + host)) {
      throw denyLocalOnly('origin', { method, path, host, origin });
    }
    const { 'sec-fetch-site': secSite, 'sec-fetch-mode': secMode, 'sec-fetch-dest': secDest } = req.headers;
    if (secSite && secSite !== 'same-origin' && secSite !== 'none'
      && !(isPageGet && (secMode === 'navigate' || (!secMode && !secDest)))) {
      throw denyLocalOnly('fetch-site', { method, path, secSite, secMode, secDest });
    }
    return { url, path, origin, isApi, isOAuth, canRead };
  }

  const authenticated = (req: IncomingMessage) => !accessToken || tokenMatches(extractRequestToken(req), accessToken);
  async function handleSession(req: IncomingMessage, res: ServerResponse, origin?: string) {
    const reply = (active: boolean) => sendHttpJson(res, 200, { authenticated: active, required: Boolean(accessToken) });
    if (req.method === 'GET') return reply(authenticated(req));
    const secure = isHttpsRequest(req, origin);
    if (req.method === 'DELETE') {
      res.setHeader('Set-Cookie', authSessionCookie('', secure, true));
      return reply(false);
    }
    if (req.method !== 'POST') throw options.makeError(405, '这个入口只接受指定操作。');
    const body = await readHttpJsonObject(req, options.makeError, 4096);
    if (accessToken) {
      if (typeof body.token !== 'string' || !tokenMatches(body.token.trim(), accessToken)) {
        throw options.makeError(401, '配对令牌不正确，请核对后重试。', 'auth_invalid_token');
      }
      res.setHeader('Set-Cookie', authSessionCookie(encodeURIComponent(accessToken), secure));
    }
    reply(true);
  }

  async function serveStatic(req: IncomingMessage, res: ServerResponse, path: string) {
    let decodedPath: string;
    try { decodedPath = decodeURIComponent(path); } catch { throw options.makeError(400, '请求路径无效。'); }
    const isKnownSpa = options.spaPages.has(path) || options.spaPageRegex.test(path);
    let asset = await resolveStatic(isKnownSpa ? '/index.html' : decodedPath);
    if (!asset) {
      const accept = (req.headers.accept ?? '').toLowerCase();
      const wantsSpa = !path.startsWith('/assets/')
        && (accept.includes('text/html') || (!extname(decodedPath) && !accept.includes('application/json')));
      if (!wantsSpa) throw options.makeError(404, isKnownSpa ? '找不到页面，请先构建界面。' : '找不到页面。');
      asset = await resolveStatic('/index.html');
      if (!asset) throw options.makeError(404, '找不到页面，请先构建界面。');
    }
    const { entry } = asset;
    const compressible = compressibleExts.has(asset.ext) && entry.raw.length >= 256;
    const encoding = compressible ? selectEncoding(req.headers['accept-encoding']) : undefined;
    const etag = encoding ? `${entry.etag.slice(0, -1)}-${encoding}"` : entry.etag;
    const webCommit = process.env.MANGEKYO_COMMIT_SHA?.trim();
    const headers: Record<string, string | number> = {
      'Content-Type': asset.mime, 'Cache-Control': staticCacheControl(asset.rel), ETag: etag,
      ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
      ...(webCommit ? { 'X-Mangekyo-Web-Commit': webCommit } : {}),
    };
    if (etagMatches(req.headers['if-none-match'], etag)) return void res.writeHead(304, headers).end();
    const payload = encoding === 'br'
      ? (entry.br ??= brotliCompressSync(entry.raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }))
      : encoding === 'gzip' ? (entry.gzip ??= gzipSync(entry.raw, { level: 6 })) : entry.raw;
    if (encoding) headers['Content-Encoding'] = encoding;
    headers['Content-Length'] = payload.length;
    res.writeHead(200, headers).end(req.method === 'HEAD' ? undefined : payload);
  }

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff').setHeader('Referrer-Policy', 'no-referrer')
      .setHeader('Content-Security-Policy', defaultCsp);
    try {
      const { url, path, origin, isApi, isOAuth, canRead } = checkRequest(req);
      const { method } = req;
      if (path === '/api/auth/session') return await handleSession(req, res, origin);
      if (isApi && !isOAuth && !authenticated(req)) throw options.makeError(401, '需要有效访问令牌。', 'auth_required');
      if (path === '/sandbox/micro-canvas' && canRead) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Security-Policy': microCanvasShellCsp, 'Content-Length': microCanvasShellBuf.length,
        }).end(method === 'HEAD' ? undefined : microCanvasShellBuf);
        return;
      }
      if (options.beforeRoutes && (await options.beforeRoutes(req, res, path, method))) return;
      for (const route of options.routes) {
        const params = route.method === method ? route.match(path) : undefined;
        if (params) return await route.action(req, res, params, url);
      }
      if (!canRead || isApi) throw options.makeError(404, '这个入口不存在。');
      await serveStatic(req, res, path);
    } catch (error) {
      if (!req.complete) {
        res.setHeader('Connection', 'close');
        req.resume();
      }
      const { status, body } = formatError(error);
      sendHttpJson(res, status, body);
    }
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  return server;
}

export function requestErrorBody(status: number, message: string, code?: string, field?: string) {
  const responseCode = code ?? (status === 400 ? 'invalid_request' : undefined);
  return { error: message, ...(responseCode ? { code: responseCode } : {}), ...(field ? { field } : {}) };
}
