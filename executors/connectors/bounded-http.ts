import { lookup as dnsLookup } from 'node:dns/promises';
import type { ReadableStreamReadResult } from 'node:stream/web';

export type DnsLookup = (host: string) => Promise<readonly { readonly address: string }[]>;

export class HttpValidationError extends Error {
  constructor(message: string, readonly status = 403, readonly code = 'http_validation_error') {
    super(message);
    this.name = 'HttpValidationError';
  }
}

export const normalizeHost = (hostname: string): string =>
  hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
export const isLiteralIp = (host: string): boolean => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':');
export const isRestrictedHost = (host: string): boolean =>
  !host || host === 'localhost' || /\.(?:localhost|local|internal)$/.test(host);

export function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return true;
  const v4 = parseIpv4Octets(host);
  return v4 !== null && v4[0] === 127;
}
export const isLocalServiceHost = (hostname: string): boolean =>
  normalizeHost(hostname) === 'host.docker.internal' || isLoopbackHost(hostname);
function parseIpv4Octets(raw: string): readonly [number, number, number, number] | null {
  const parts = raw.split('.');
  if (parts.length !== 4 || parts.some(p => !/^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}
function isFakeIpIpv4Octets([a, b]: readonly [number, number, number, number]): boolean {
  return a === 198 && (b === 18 || b === 19);
}
function isPrivateIpv4Octets([a, b]: readonly [number, number, number, number]): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
    isFakeIpIpv4Octets([a, b, 0, 0]);
}
function isFakeIpAddress(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!;
  if (ip.includes(':')) {
    const h = parseIpv6Hextets(ip);
    if (!h) return false;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
    return (h0 | h1 | h2 | h3) === 0 && h4 === 0 && h5 === 0xffff
      && isFakeIpIpv4Octets([h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff]);
  }
  const v4 = parseIpv4Octets(ip);
  return v4 !== null && isFakeIpIpv4Octets(v4);
}

function parseIpv6Hextets(raw: string): readonly number[] | null {
  let addr = raw;
  const lastColon = addr.lastIndexOf(':');
  let tail: number[] = [];
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Octets(addr.slice(lastColon + 1));
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    addr = addr.slice(0, lastColon);
    if (addr.endsWith(':')) addr += ':';
    else if (!addr) return null;
  }
  const target = 8 - tail.length;
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parts = halves.map(part => {
    if (!part) return [];
    const items = part.split(':');
    return items.every(item => /^[0-9a-f]{1,4}$/.test(item)) ? items.map(item => parseInt(item, 16)) : null;
  });
  if (parts.some(p => !p)) return null;
  const [left, right] = parts as [number[], number[] | undefined];
  const missing = right === undefined ? 0 : target - left.length - right.length;
  if (right === undefined ? left.length !== target : missing < 1) return null;
  const full = [...left, ...(right ? new Array<number>(missing).fill(0) : []), ...(right ?? []), ...tail];
  return full.length === 8 ? full : null;
}

function isPrivateIpv6(raw: string): boolean {
  const h = parseIpv6Hextets(raw);
  if (!h) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
  const zeroHead = (h0 | h1 | h2 | h3) === 0;
  if (zeroHead && h4 === 0 && h5 === 0xffff) return isPrivateIpv4Octets([h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff]);
  return (
    (zeroHead && ((h4 === 0 && h5 === 0) || (h4 === 0xffff && h5 === 0))) ||
    h0 === 0x2002 ||
    (h0 === 0x2001 && (h1 === 0 || h1 === 0x0db8 || (h1 === 2 && h2 === 0) || (h1 & 0xffe0) === 0x20 || (h1 & 0xfff0) === 0x10)) ||
    (h0 === 0x0100 && (h1 | h2 | h3) === 0) ||
    (h0 === 0x0064 && h1 === 0xff9b && ((h2 | h3 | h4 | h5) === 0 || h2 === 1)) ||
    (h0 & 0xfe00) === 0xfc00 || (h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0 || (h0 & 0xff00) === 0xff00
  );
}

export function isPrivateIp(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!;
  if (ip.includes(':')) return isPrivateIpv6(ip);
  const v4 = parseIpv4Octets(ip);
  return !v4 || isPrivateIpv4Octets(v4);
}

function parseUrl(rawUrl: string, message: string, code: string): URL {
  try {
    return new URL(rawUrl);
  } catch {
    throw new HttpValidationError(message, 400, code);
  }
}

export async function assertPublicUrl(rawUrl: string, lookup?: DnsLookup): Promise<URL> {
  const url = parseUrl(rawUrl, '链接格式无效。', 'invalid_url');
  const host = normalizeHost(url.hostname);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || isRestrictedHost(host)) {
    throw new HttpValidationError('拒绝访问内网或受限地址。', 403, 'private_address_blocked');
  }
  const literal = isLiteralIp(host);
  const resolve = lookup ?? (h => dnsLookup(h, { all: true }));
  const addrs = literal ? [{ address: host }] : await resolve(host).catch(() => []);
  const blocked = (addr: string) => isPrivateIp(addr) && (literal || !isFakeIpAddress(addr));
  if (!addrs.length || addrs.some(entry => blocked(entry.address))) {
    throw new HttpValidationError('拒绝访问内网或受限地址。', 403, 'private_address_blocked');
  }
  return url;
}

export function assertSafeEndpointUrl(
  rawUrl: string,
  options: {
    readonly allowLoopbackHttp?: boolean; readonly allowDockerHost?: boolean;
    readonly allowSearch?: boolean; readonly allowedHosts?: readonly string[];
  } = {},
): URL {
  const url = parseUrl(rawUrl, 'Endpoint URL is invalid', 'invalid_endpoint_url');
  const allowLoopback = options.allowLoopbackHttp ?? true;
  const localOk = options.allowDockerHost ? isLocalServiceHost(url.hostname) : isLoopbackHost(url.hostname);
  if (url.username || url.password || url.hash || (!options.allowSearch && url.search) ||
      (url.protocol !== 'https:' && !(allowLoopback && url.protocol === 'http:' && localOk))) {
    throw new HttpValidationError('Endpoint URL must use HTTPS or loopback HTTP', 400, 'unsafe_endpoint_url');
  }
  if (options.allowedHosts && !options.allowedHosts.includes(url.hostname.toLowerCase())) {
    throw new HttpValidationError('Endpoint host is not allowed', 403, 'disallowed_host');
  }
  return url;
}

export type DeadlineReason = 'timeout' | 'aborted' | null;
export type Deadline = { readonly signal: AbortSignal; readonly reason: DeadlineReason; readonly dispose: () => void };
export function createDeadline(timeoutMs: number, outer?: AbortSignal): Deadline {
  const controller = new AbortController();
  let reason: DeadlineReason = null;
  const abort = (why: Exclude<DeadlineReason, null>) => {
    if (reason === null) reason = why;
    if (!controller.signal.aborted) controller.abort(why === 'aborted' ? outer?.reason : undefined);
  };
  const timer = setTimeout(() => abort('timeout'), timeoutMs);
  timer.unref();
  const onOuter = () => abort('aborted');
  if (outer?.aborted) abort('aborted');
  else outer?.addEventListener('abort', onOuter, { once: true });
  return {
    signal: controller.signal,
    get reason() { return reason; },
    dispose: () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuter);
    },
  };
}

const abortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException('The operation was aborted', 'AbortError');

function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}
export function responseTooLarge(response: Response, limit: number): boolean {
  const raw = response.headers.get('content-length');
  const length = raw === null ? NaN : Number(raw);
  return Number.isFinite(length) && length > limit;
}

export async function readBoundedBytes(
  response: Response, maxBytes: number,
  onTooLarge: () => Error = () => new HttpValidationError('Response exceeds byte limit', 413, 'response_too_large'),
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) {
    await cancelBody(response);
    throw abortReason(signal);
  }
  if (responseTooLarge(response, maxBytes)) {
    await cancelBody(response);
    throw onTooLarge();
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (reader) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await abortable(reader.read(), signal); }
      catch (error) {
        await reader.cancel().catch(() => {});
        throw signal?.aborted ? abortReason(signal) : error;
      }
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        throw onTooLarge();
      }
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks);
  } finally { await reader?.cancel().catch(() => {}); }
}

export async function readBoundedText(
  response: Response, maxBytes: number, onTooLarge?: () => Error, signal?: AbortSignal,
): Promise<string> {
  return new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedBytes(response, maxBytes, onTooLarge, signal));
}

export interface BoundedFetchOptions extends Omit<RequestInit, 'redirect' | 'signal'> {
  readonly redirect?: 'error' | 'manual'; readonly timeoutMs?: number; readonly signal?: AbortSignal;
  readonly requirePublic?: boolean; readonly lookup?: DnsLookup; readonly fetchImpl?: typeof fetch;
}

export async function boundedFetch(url: string | URL, options: BoundedFetchOptions = {}): Promise<Response> {
  const href = typeof url === 'string' ? url : url.href;
  if (options.requirePublic) await assertPublicUrl(href, options.lookup);
  const { timeoutMs = 15_000, signal: outer, requirePublic: _rp, lookup: _lk, fetchImpl = fetch, redirect = 'error', ...rest } = options;
  const deadline = createDeadline(timeoutMs, outer);
  try { return await fetchImpl(href, { ...rest, redirect, signal: deadline.signal }); }
  finally { deadline.dispose(); }
}

/** Fetch and consume a response while the deadline stays armed; the body is cancelled before disposal. */
export async function withBoundedFetch<T>(
  url: string | URL, options: BoundedFetchOptions,
  consume: (response: Response, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const href = typeof url === 'string' ? url : url.href;
  if (options.requirePublic) await assertPublicUrl(href, options.lookup);
  const { timeoutMs = 15_000, signal: outer, requirePublic: _rp, lookup: _lk, fetchImpl = fetch, redirect = 'error', ...rest } = options;
  const deadline = createDeadline(timeoutMs, outer);
  let response: Response | undefined;
  try {
    response = await fetchImpl(href, { ...rest, redirect, signal: deadline.signal });
    return await abortable(consume(response, deadline.signal), deadline.signal);
  } catch (error) {
    if (deadline.signal.aborted) throw abortReason(deadline.signal);
    throw error;
  } finally {
    if (response) await cancelBody(response);
    deadline.dispose();
  }
}
