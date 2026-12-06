import { lookup as dnsLookup } from 'node:dns/promises';

export type DnsLookup = (host: string) => Promise<readonly { readonly address: string }[]>;

export class HttpValidationError extends Error {
  constructor(message: string, readonly status = 403, readonly code = 'http_validation_error') {
    super(message);
    this.name = 'HttpValidationError';
  }
}

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
}

export function isLoopbackHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return true;
  const v4 = parseIpv4Octets(host);
  return v4 !== null && v4[0] === 127;
}

export function isLocalServiceHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return host === 'host.docker.internal' || isLoopbackHost(host);
}

function parseIpv4Octets(raw: string): readonly [number, number, number, number] | null {
  const parts = raw.split('.');
  if (parts.length !== 4 || parts.some(p => !/^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateIpv4Octets([a, b]: readonly [number, number, number, number]): boolean {
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19));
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
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const items = part.split(':');
    if (items.some(item => !/^[0-9a-f]{1,4}$/.test(item))) return null;
    return items.map(item => parseInt(item, 16));
  };
  let groups: number[];
  if (halves.length === 1) {
    const parsed = parsePart(halves[0]!);
    if (!parsed || parsed.length !== target) return null;
    groups = parsed;
  } else {
    const left = parsePart(halves[0]!);
    const right = parsePart(halves[1]!);
    if (!left || !right) return null;
    const missing = target - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  }
  const full = [...groups, ...tail];
  return full.length === 8 ? full : null;
}

function isPrivateIpv6(raw: string): boolean {
  const h = parseIpv6Hextets(raw);
  if (!h) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
  const zeroHead = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0;
  if (zeroHead && h4 === 0 && h5 === 0) return true;
  if (zeroHead && h4 === 0 && h5 === 0xffff) {
    return isPrivateIpv4Octets([h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff]);
  }
  if (zeroHead && h4 === 0xffff && h5 === 0) return true;
  if (h0 === 0x2002) return true;
  if (h0 === 0x2001 && (h1 === 0x0000 || h1 === 0x0db8 || (h1 === 0x0002 && h2 === 0) || (h1 & 0xffe0) === 0x0020 || (h1 & 0xfff0) === 0x0010)) {
    return true;
  }
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)) return true;
  return (h0 & 0xfe00) === 0xfc00 || (h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0 || (h0 & 0xff00) === 0xff00;
}

export function isPrivateIp(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!;
  if (ip.includes(':')) return isPrivateIpv6(ip);
  const v4 = parseIpv4Octets(ip);
  return !v4 || isPrivateIpv4Octets(v4);
}

export async function assertPublicUrl(rawUrl: string, lookup?: DnsLookup): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpValidationError('链接格式无效。', 400, 'invalid_url');
  }
  const host = normalizeHost(url.hostname);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password ||
      !host || host === 'localhost' || /\.(?:localhost|local|internal)$/.test(host)) {
    throw new HttpValidationError('拒绝访问内网或受限地址。', 403, 'private_address_blocked');
  }
  const resolve = lookup ?? (h => dnsLookup(h, { all: true }));
  const isLiteralIp = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':');
  const addrs = isLiteralIp ? [{ address: host }] : await resolve(host).catch(() => []);
  if (!addrs.length || addrs.some(entry => isPrivateIp(entry.address))) {
    throw new HttpValidationError('拒绝访问内网或受限地址。', 403, 'private_address_blocked');
  }
  return url;
}

export function assertSafeEndpointUrl(
  rawUrl: string,
  options: {
    readonly allowLoopbackHttp?: boolean;
    readonly allowDockerHost?: boolean;
    readonly allowSearch?: boolean;
    readonly allowedHosts?: readonly string[];
  } = {},
): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpValidationError('Endpoint URL is invalid', 400, 'invalid_endpoint_url');
  }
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

export type Deadline = {
  readonly signal: AbortSignal;
  readonly remaining: () => number;
  readonly dispose: () => void;
};

export function createDeadline(timeoutMs: number, outer?: AbortSignal): Deadline {
  const controller = new AbortController();
  const expiresAt = performance.now() + timeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  const onOuter = () => controller.abort();
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener('abort', onOuter, { once: true });
  }
  return {
    signal: controller.signal,
    remaining: () => Math.max(1, Math.ceil(expiresAt - performance.now())),
    dispose: () => {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuter);
    },
  };
}

export async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // already consumed
  }
}

export function responseTooLarge(response: Response, limit: number): boolean {
  const raw = response.headers.get('content-length');
  if (raw === null) return false;
  const length = Number(raw);
  return Number.isFinite(length) && length > limit;
}

export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  onTooLarge: () => Error = () => new HttpValidationError('Response exceeds byte limit', 413, 'response_too_large'),
): Promise<Uint8Array> {
  if (responseTooLarge(response, maxBytes)) {
    await cancelBody(response);
    throw onTooLarge();
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw onTooLarge();
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader?.cancel().catch(() => {});
  }
}

export async function readBoundedText(
  response: Response,
  maxBytes: number,
  onTooLarge?: () => Error,
): Promise<string> {
  const bytes = await readBoundedBytes(response, maxBytes, onTooLarge);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export interface BoundedFetchOptions extends Omit<RequestInit, 'redirect' | 'signal'> {
  readonly redirect?: 'error' | 'manual';
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly requirePublic?: boolean;
  readonly lookup?: DnsLookup;
  readonly fetchImpl?: typeof fetch;
}

export async function boundedFetch(url: string | URL, options: BoundedFetchOptions = {}): Promise<Response> {
  const href = typeof url === 'string' ? url : url.href;
  if (options.requirePublic) await assertPublicUrl(href, options.lookup);
  const { timeoutMs = 15_000, signal: outer, requirePublic: _rp, lookup: _lk, fetchImpl = fetch, redirect = 'error', ...rest } = options;
  const deadline = createDeadline(timeoutMs, outer);
  try {
    return await fetchImpl(href, { ...rest, redirect, signal: deadline.signal });
  } finally {
    deadline.dispose();
  }
}
