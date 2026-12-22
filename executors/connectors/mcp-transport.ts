import { createToolError } from '@mangekyo/contracts/tool-error';
import { isRecord, readSseFrames, SseParseError } from '@mangekyo/kernel';
import {
  assertPublicUrl, assertSafeEndpointUrl, cancelBody, createDeadline, HttpValidationError,
  isLiteralIp, isLoopbackHost, isPrivateIp, isRestrictedHost, normalizeHost,
  readBoundedText, responseTooLarge, type Deadline, type DnsLookup,
} from './bounded-http.ts';

type JsonObject = Record<string, unknown>;
export const MCP_LATEST_PROTOCOL = '2026-07-28';
export const MCP_SESSION_PROTOCOL = '2025-11-25';
const supportedSessionProtocols = new Set([MCP_SESSION_PROTOCOL, '2025-06-18', '2025-03-26']);
const defaultTimeoutMs = 20_000, closeTimeoutMs = 2_000, circuitThreshold = 3, circuitCooldownMs = 30_000;
const defaultMaxRequestBytes = 512 * 1024, defaultMaxResponseBytes = 4 * 1024 * 1024, defaultMaxEventBytes = 512 * 1024;
const maxDiscoveryBytes = 4 * 1024 * 1024, maxToolPages = 20, maxTools = 500, maxToolBytes = 64 * 1024, maxContentBlocks = 256;
const visibleAscii = /^[\x21-\x7e]+$/;
const clientInfo = { name: 'Mangekyo', version: '1' };
const sseErrors: Record<string, string> = {
  aborted: 'MCP operation timed out',
  stream_too_large: 'MCP response exceeds the byte limit',
  missing_body: 'MCP response has no body',
};

export type McpTransportErrorCode =
  'unauthorized' | 'transport' | 'credential_leak' | 'http_error' | 'invalid_config' | 'ssrf_blocked' | 'circuit_open';
export class McpTransportError extends Error {
  constructor(readonly code: McpTransportErrorCode, message: string, readonly status?: number) {
    super(message);
    this.name = 'McpTransportError';
  }
}

export type McpTokenProvider = (rejected?: string) => Promise<string>;
export type McpDispatch = <T>(send: () => Promise<T>) => Promise<T>;
export interface McpTransportOptions {
  readonly url: string; readonly token?: string; readonly tokenProvider?: McpTokenProvider;
  readonly protocol?: typeof MCP_LATEST_PROTOCOL | typeof MCP_SESSION_PROTOCOL;
  readonly timeoutMs?: number; readonly maxRequestBytes?: number; readonly maxResponseBytes?: number;
  readonly maxEventBytes?: number; readonly allowLoopbackHttp?: boolean; readonly allowSearch?: boolean;
  readonly userAgent?: string; readonly lookup?: DnsLookup;
}
export interface McpCallOptions { readonly signal?: AbortSignal; readonly dispatch?: McpDispatch; readonly timeoutMs?: number }
export type McpServer = {
  id: string; url: string; token?: string; allowedTools: string[];
  allowLoopbackHttp?: boolean; lookup?: DnsLookup; timeoutMs?: number;
};
export type McpTool = { readOnly?: true; name: string; description: string; inputSchema: Record<string, unknown> };

const errOf = (code: McpTransportErrorCode, msg: string, status?: number) => new McpTransportError(code, msg, status);
const validName = (v: unknown): v is string => typeof v === 'string' && v.length <= 200 && visibleAscii.test(v);
const isValidToken = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 4096 && visibleAscii.test(v);
const ssrfError = () => errOf('ssrf_blocked', 'MCP endpoint address is blocked by SSRF policy', 403);
const isAllowedLoopback = (url: URL, allow: boolean): boolean => allow && url.protocol === 'http:' && isLoopbackHost(url.hostname);
const mcpCircuits = new Map<string, { failures: number; openUntil: number }>();

export const resetMcpCircuitBreakers = (): void => { mcpCircuits.clear(); };
async function failResponse(response: Response, error: McpTransportError): Promise<never> {
  await cancelBody(response);
  throw error;
}
function checkCircuit(url: string): void {
  const s = mcpCircuits.get(url);
  if (s && s.openUntil > Date.now()) throw errOf('circuit_open', 'MCP server circuit breaker is open');
  if (s && s.openUntil > 0) mcpCircuits.delete(url);
}
function noteCircuitFailure(url: string): void {
  const failures = (mcpCircuits.get(url)?.failures ?? 0) + 1;
  mcpCircuits.set(url, { failures, openUntil: failures >= circuitThreshold ? Date.now() + circuitCooldownMs : 0 });
}

function parseMcpEndpoint(rawUrl: string, allowLoopbackHttp: boolean, allowSearch: boolean): URL {
  const url = assertSafeEndpointUrl(rawUrl, { allowLoopbackHttp, allowSearch });
  const host = normalizeHost(url.hostname);
  if (!isAllowedLoopback(url, allowLoopbackHttp) && (isRestrictedHost(host) || (isLiteralIp(host) && isPrivateIp(host)))) {
    throw ssrfError();
  }
  return url;
}

async function verifyMcpNetwork(url: URL, allowLoopbackHttp: boolean, lookup?: DnsLookup): Promise<void> {
  if (!isAllowedLoopback(url, allowLoopbackHttp)) {
    await assertPublicUrl(url.href, lookup).catch(e => { throw e instanceof HttpValidationError ? ssrfError() : e; });
    return;
  }
  const host = normalizeHost(url.hostname);
  const addrs = !isLiteralIp(host) && lookup ? await lookup(host).catch(() => []) : undefined;
  if (addrs && (!addrs.length || addrs.some(e => !isLoopbackHost(e.address)))) throw ssrfError();
}

function assertNoCredentialLeak(payload: unknown, token: string | undefined): void {
  if (!token) return;
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const encoded = encodeURIComponent(token);
  if (text && (text.includes(token) || (encoded !== token && text.includes(encoded)))) {
    throw errOf('credential_leak', 'MCP response contains credential material');
  }
}

async function sendMcpPost(
  url: URL, allowLoopback: boolean, lookup: DnsLookup | undefined,
  headers: Headers | Record<string, string>, body: string, signal: AbortSignal,
  dispatch?: McpDispatch, skipDnsCheck = false,
): Promise<Response> {
  checkCircuit(url.href);
  if (!skipDnsCheck) await verifyMcpNetwork(url, allowLoopback, lookup);
  const send = async () => {
    try { return await fetch(url.href, { method: 'POST', headers, body, redirect: 'error', signal }); }
    catch (error) {
      if (signal.aborted) throw errOf('transport', 'MCP operation timed out');
      noteCircuitFailure(url.href);
      throw errOf('transport', `MCP connection failed: ${error instanceof Error ? error.message : 'network error'}`);
    }
  };
  const response = dispatch ? await dispatch(send) : await send();
  if (response.ok) mcpCircuits.delete(url.href);
  return response;
}

function parseResponsePayload(payload: string, id: number): JsonObject | undefined {
  let value: unknown;
  try { value = JSON.parse(payload.replace(/^\uFEFF/, '')); }
  catch { throw errOf('transport', 'MCP response is not valid JSON'); }
  const messages = Array.isArray(value) ? value : [value];
  return messages.find((msg): msg is JsonObject => isRecord(msg) && msg.id === id && ('result' in msg || 'error' in msg));
}

async function readSseResponse(
  response: Response, id: number, signal: AbortSignal, maxResponseBytes: number, maxEventBytes: number,
): Promise<JsonObject> {
  if (responseTooLarge(response, maxResponseBytes)) await failResponse(response, errOf('transport', 'MCP response exceeds the byte limit'));
  if (!response.body) throw errOf('transport', 'MCP response has no body');
  let found: JsonObject | undefined;
  try {
    await readSseFrames(response, frame => {
      const trimmed = frame.data.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      try { return (found = parseResponsePayload(trimmed, id)) !== undefined; }
      catch (err) {
        if (!trimmed.includes('\n')) throw err;
        for (const part of trimmed.split(/\r?\n/).map(s => s.trim()).filter(s => s && s !== '[DONE]')) {
          try { if ((found = parseResponsePayload(part, id)) !== undefined) return true; }
          catch { /* skip trailing non-JSON line */ }
        }
        throw err;
      }
    }, { maxStreamBytes: maxResponseBytes, maxFrameBytes: maxEventBytes, maxLineBytes: maxEventBytes, signal });
  } catch (error) {
    if (error instanceof SseParseError) throw errOf('transport', sseErrors[error.code] ?? 'MCP event exceeds the byte limit');
    throw error;
  }
  if (!found) throw errOf('transport', 'MCP stream ended without a response');
  return found;
}

async function readRpcResult(
  response: Response, id: number, signal: AbortSignal, maxResponseBytes: number, maxEventBytes: number,
): Promise<unknown> {
  if (!response.ok) await failResponse(response, errOf('http_error', `MCP request failed with HTTP ${response.status}`, response.status));
  const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  let message: JsonObject | undefined;
  if (!type || type === 'application/json' || type.endsWith('+json')) {
    const text = await readBoundedText(response, maxResponseBytes, () => errOf('transport', 'MCP response exceeds the byte limit'));
    message = parseResponsePayload(text, id);
    if (!message) throw errOf('transport', 'MCP response does not match the request');
  } else if (type === 'text/event-stream') {
    message = await readSseResponse(response, id, signal, maxResponseBytes, maxEventBytes);
  } else {
    return failResponse(response, errOf('transport', 'MCP response has an unsupported content type'));
  }
  if ('error' in message) {
    const code = isRecord(message.error) && typeof message.error.code === 'number' ? message.error.code : undefined;
    throw errOf('transport', code === undefined ? 'MCP JSON-RPC request failed' : `MCP JSON-RPC request failed (${code})`);
  }
  return message.result;
}

export class McpTransport {
  readonly url: string;
  private readonly parsedUrl: URL;
  private readonly allowLoopbackHttp: boolean;
  private readonly opts: McpTransportOptions;
  private protocol: typeof MCP_LATEST_PROTOCOL | typeof MCP_SESSION_PROTOCOL;
  private nextId = 1;
  private _sessionId: string | undefined;
  private negotiatedVersion: string | undefined;
  initialized = false;

  constructor(options: McpTransportOptions) {
    this.allowLoopbackHttp = options.allowLoopbackHttp ?? true;
    this.parsedUrl = parseMcpEndpoint(options.url, this.allowLoopbackHttp, options.allowSearch ?? false);
    if (options.token !== undefined && !isValidToken(options.token)) throw errOf('invalid_config', 'MCP bearer token is invalid');
    this.url = this.parsedUrl.href;
    this.protocol = options.protocol ?? MCP_SESSION_PROTOCOL;
    this.opts = options;
  }

  get stateful(): boolean { return this._sessionId !== undefined; }

  private async resolveToken(rejected?: string): Promise<string | undefined> {
    if (!this.opts.tokenProvider) return this.opts.token;
    const token = await this.opts.tokenProvider(rejected);
    if (!isValidToken(token)) throw errOf('invalid_config', 'MCP bearer token is invalid');
    return token;
  }

  private headers(token: string | undefined, extra?: Record<string, string>): Headers {
    return new Headers({
      accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      ...(this.opts.userAgent ? { 'user-agent': this.opts.userAgent } : {}),
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      ...(this._sessionId !== undefined ? { 'mcp-session-id': this._sessionId } : {}),
      ...(this.negotiatedVersion !== undefined ? { 'mcp-protocol-version': this.negotiatedVersion } : {}),
      ...extra,
    });
  }

  private async post(
    payload: unknown, signal: AbortSignal, token: string | undefined, dispatch?: McpDispatch, extra?: Record<string, string>,
  ): Promise<Response> {
    let body: string;
    try { body = JSON.stringify(payload); }
    catch { throw errOf('transport', 'MCP request cannot be serialized'); }
    if (Buffer.byteLength(body) > (this.opts.maxRequestBytes ?? defaultMaxRequestBytes)) {
      throw errOf('transport', 'MCP request exceeds the byte limit');
    }
    const response = await sendMcpPost(
      this.parsedUrl, this.allowLoopbackHttp, this.opts.lookup, this.headers(token, extra), body, signal, dispatch,
    );
    if (this.opts.tokenProvider && response.status === 401) {
      await failResponse(response, errOf('unauthorized', 'MCP access token was rejected', 401));
    }
    return response;
  }

  private readRpc(response: Response, id: number, signal: AbortSignal): Promise<unknown> {
    return readRpcResult(
      response, id, signal, this.opts.maxResponseBytes ?? defaultMaxResponseBytes, this.opts.maxEventBytes ?? defaultMaxEventBytes,
    );
  }
  async ensureInitialized(deadline: Deadline, token?: string, dispatch?: McpDispatch): Promise<void> {
    if (this.initialized) return;
    const id = this.nextId++;
    try {
      const response = await this.post({
        jsonrpc: '2.0', id, method: 'initialize',
        params: { protocolVersion: MCP_SESSION_PROTOCOL, capabilities: {}, clientInfo },
      }, deadline.signal, token, dispatch);
      const headerSession = response.headers.get('mcp-session-id');
      if (headerSession !== null) {
        const sid = headerSession.trim();
        if (!sid || sid.length > 1024 || !visibleAscii.test(sid)) {
          await failResponse(response, errOf('transport', 'MCP session ID is invalid'));
        }
        this._sessionId = sid;
      }
      const result = await this.readRpc(response, id, deadline.signal);
      if (
        !isRecord(result) || typeof result.protocolVersion !== 'string' ||
        !supportedSessionProtocols.has(result.protocolVersion) || !isRecord(result.capabilities)
      ) throw errOf('transport', 'MCP initialize result is invalid');
      this.negotiatedVersion = result.protocolVersion;
      const notice = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, deadline.signal, token, dispatch);
      await cancelBody(notice);
      if (!notice.ok && notice.status !== 202) {
        throw errOf('http_error', `MCP initialized notification failed with HTTP ${notice.status}`, notice.status);
      }
      this.initialized = true;
    } catch (error) {
      this._sessionId = undefined;
      this.negotiatedVersion = undefined;
      throw error;
    }
  }
  private async withDeadline<T>(options: McpCallOptions, run: (deadline: Deadline) => Promise<T>): Promise<T> {
    const deadline = createDeadline(options.timeoutMs ?? this.opts.timeoutMs ?? defaultTimeoutMs, options.signal);
    try { return await run(deadline); }
    catch (error) {
      if (deadline.signal.aborted && !options.signal?.aborted) {
        noteCircuitFailure(this.url);
        throw errOf('transport', 'MCP operation timed out');
      }
      throw error;
    } finally { deadline.dispose(); }
  }
  async request(method: string, params: JsonObject, options: McpCallOptions = {}): Promise<unknown> {
    return this.withDeadline(options, async deadline => {
      const token = await this.resolveToken();
      await this.ensureInitialized(deadline, token, options.dispatch);
      const id = this.nextId++;
      const res = await this.post({ jsonrpc: '2.0', id, method, params }, deadline.signal, token, options.dispatch);
      const result = await this.readRpc(res, id, deadline.signal);
      assertNoCredentialLeak(result, token);
      return result;
    });
  }
  private async dispatchToolCall(
    name: string, args: JsonObject, deadline: Deadline, token: string | undefined, dispatch?: McpDispatch,
  ): Promise<unknown> {
    const id = this.nextId++, isLatest = this.protocol === MCP_LATEST_PROTOCOL;
    if (!isLatest) await this.ensureInitialized(deadline, token, dispatch);
    const params: JsonObject = isLatest ? {
      name, arguments: args,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MCP_LATEST_PROTOCOL,
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': clientInfo,
      },
    } : { name, arguments: args };
    const extra = isLatest
      ? { 'mcp-protocol-version': MCP_LATEST_PROTOCOL, 'mcp-method': 'tools/call', 'mcp-name': name }
      : undefined;
    const response = await this.post({ jsonrpc: '2.0', id, method: 'tools/call', params }, deadline.signal, token, dispatch, extra);
    if (isLatest && response.status === 400) {
      const failure = parseResponsePayload(await readBoundedText(response, this.opts.maxResponseBytes ?? defaultMaxResponseBytes), id);
      const errObj = isRecord(failure?.error) ? failure.error : undefined;
      const data = errObj?.code === -32022 && isRecord(errObj.data) ? errObj.data : undefined;
      if (Array.isArray(data?.supported) && data.supported.some(v => typeof v === 'string' && supportedSessionProtocols.has(v))) {
        this.protocol = MCP_SESSION_PROTOCOL;
        return this.dispatchToolCall(name, args, deadline, token, dispatch);
      }
      throw errOf('http_error', 'MCP request failed with HTTP 400', 400);
    }
    return this.readRpc(response, id, deadline.signal);
  }
  async callTool(name: string, args: JsonObject, options: McpCallOptions = {}): Promise<unknown> {
    return this.withDeadline(options, async deadline => {
      const runChecked = async (token: string | undefined) => {
        const result = await this.dispatchToolCall(name, args, deadline, token, options.dispatch);
        assertNoCredentialLeak(result, token);
        return result;
      };
      const token = await this.resolveToken();
      try { return await runChecked(token); }
      catch (error) {
        if (!this.opts.tokenProvider || !(error instanceof McpTransportError) || error.code !== 'unauthorized') throw error;
        return await runChecked(await this.resolveToken(token));
      }
    });
  }
  async close(): Promise<void> {
    if (this._sessionId === undefined) return;
    const sessionId = this._sessionId;
    this._sessionId = undefined;
    this.initialized = false;
    try {
      await verifyMcpNetwork(this.parsedUrl, this.allowLoopbackHttp, this.opts.lookup);
      const headers = this.headers(await this.resolveToken(), { accept: 'application/json', 'mcp-session-id': sessionId });
      headers.delete('content-type');
      await fetch(this.url, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(closeTimeoutMs) }).then(cancelBody);
    } catch { /* Session cleanup is best effort. */ }
  }
}

export async function callStatelessMcpTool(
  url: string, name: string, args: JsonObject,
  options: McpCallOptions & {
    readonly maxResponseBytes?: number; readonly allowSearch?: boolean;
    readonly allowLoopbackHttp?: boolean; readonly lookup?: DnsLookup;
    readonly trustedPublicEndpoint?: boolean;
  } = {},
): Promise<unknown> {
  const trustedPublic = options.trustedPublicEndpoint === true;
  const allowLoopback = trustedPublic ? false : (options.allowLoopbackHttp ?? true);
  const validated = parseMcpEndpoint(url, allowLoopback, options.allowSearch ?? true);
  if (trustedPublic && isLiteralIp(normalizeHost(validated.hostname))) throw ssrfError();
  const maxBytes = options.maxResponseBytes ?? defaultMaxResponseBytes;
  const deadline = createDeadline(options.timeoutMs ?? defaultTimeoutMs, options.signal);
  try {
    const response = await sendMcpPost(
      validated, allowLoopback, options.lookup,
      { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      deadline.signal, options.dispatch, trustedPublic,
    );
    return await readRpcResult(response, 1, deadline.signal, maxBytes, Math.min(maxBytes, defaultMaxEventBytes));
  } finally { deadline.dispose(); }
}

type ServerConfig = ReturnType<typeof parseServerConfig>;
function parseServerConfig(server: McpServer) {
  if (!isRecord(server) || typeof server.id !== 'string' || server.id.length > 200 || !server.id.trim()) {
    throw new Error('MCP server configuration is invalid');
  }
  if (typeof server.url !== 'string') throw new Error('MCP server URL is invalid');
  const allowLoopbackHttp = server.allowLoopbackHttp ?? true;
  let url: URL;
  try { url = parseMcpEndpoint(server.url, allowLoopbackHttp, false); }
  catch (error) {
    if (error instanceof McpTransportError && error.code === 'ssrf_blocked') throw error;
    throw new Error('MCP server URL must use HTTPS or loopback HTTP');
  }
  if (!Array.isArray(server.allowedTools) || server.allowedTools.length > maxTools) throw new Error('MCP allowedTools is invalid');
  if (server.allowedTools.some(name => !validName(name))) throw new Error('MCP allowedTools contains an invalid name');
  if (server.token !== undefined && !isValidToken(server.token)) throw new Error('MCP bearer token is invalid');
  return {
    token: server.token, allowedTools: new Set(server.allowedTools),
    options: {
      url: url.href, protocol: MCP_SESSION_PROTOCOL, maxResponseBytes: 1024 * 1024, allowLoopbackHttp,
      ...(server.token !== undefined ? { token: server.token } : {}),
      ...(server.lookup ? { lookup: server.lookup } : {}),
      ...(server.timeoutMs !== undefined ? { timeoutMs: server.timeoutMs } : {}),
    } satisfies McpTransportOptions,
  };
}
const createSessionEntry = (server: McpServer) => {
  const config = parseServerConfig(server);
  return { config, transport: new McpTransport(config.options) };
};

export class McpTurnConnections {
  private sessions = new Map<McpServer, ReturnType<typeof createSessionEntry>>();
  session(server: McpServer) {
    let entry = this.sessions.get(server);
    if (!entry) this.sessions.set(server, (entry = createSessionEntry(server)));
    return entry;
  }
  hasStatefulSession(server: McpServer): boolean { return this.sessions.get(server)?.transport.stateful === true; }
  async discard(server: McpServer): Promise<void> {
    const entry = this.sessions.get(server);
    this.sessions.delete(server);
    await entry?.transport.close();
  }
  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map(entry => entry.transport.close()));
    this.sessions.clear();
  }
}

async function withServerSession<T>(
  server: McpServer, action: (transport: McpTransport, config: ServerConfig) => Promise<T>, connections?: McpTurnConnections,
): Promise<T> {
  const entry = connections?.session(server) ?? createSessionEntry(server);
  try { return await action(entry.transport, entry.config); }
  catch (error) {
    if (connections) await connections.discard(server);
    throw error;
  } finally { if (!connections) await entry.transport.close(); }
}

async function listServerTools(
  server: McpServer, authorizedOnly: boolean, connections?: McpTurnConnections, dispatch?: McpDispatch,
): Promise<McpTool[]> {
  return withServerSession(server, async (transport, config) => {
    const tools: McpTool[] = [], seenNames = new Set<string>(), seenCursors = new Set<string>();
    let cursor: string | undefined, totalBytes = 0;
    for (let page = 0; page < maxToolPages; page++) {
      const result = await transport.request('tools/list', cursor === undefined ? {} : { cursor }, dispatch ? { dispatch } : {});
      totalBytes += isRecord(result) ? Buffer.byteLength(JSON.stringify(result)) : 0;
      if (!isRecord(result) || !Array.isArray(result.tools) || result.tools.length > maxTools || totalBytes > maxDiscoveryBytes) {
        throw new Error('MCP tools/list result is invalid');
      }
      for (const value of result.tools) {
        if (!isRecord(value) || !validName(value.name) || !isRecord(value.inputSchema) ||
            (value.description != null && typeof value.description !== 'string')) {
          throw new Error('MCP tools/list returned an invalid tool');
        }
        const description = typeof value.description === 'string' ? value.description : '';
        if (description.length > maxToolBytes) throw new Error('MCP tool metadata exceeds the byte limit');
        if ((authorizedOnly && !config.allowedTools.has(value.name)) || seenNames.has(value.name)) continue;
        if (tools.length >= maxTools) throw new Error('MCP discovery returned too many tools');
        seenNames.add(value.name);
        const hints = value.annotations;
        const readOnly = isRecord(hints) && hints.readOnlyHint === true && hints.destructiveHint !== true;
        tools.push({ name: value.name, description, inputSchema: value.inputSchema, ...(readOnly && { readOnly: true as const }) });
      }
      const next = result.nextCursor;
      if (next == null) return tools;
      if (typeof next !== 'string' || !next.length || next.length > 2048 || seenCursors.has(next)) {
        throw new Error('MCP tools/list returned an invalid cursor');
      }
      seenCursors.add(next);
      cursor = next;
    }
    throw new Error('MCP tools/list exceeded the page limit');
  }, connections);
}

export const discoverMcpTools = (server: McpServer, connections?: McpTurnConnections, dispatch?: McpDispatch) =>
  listServerTools(server, true, connections, dispatch);
export const browseMcpTools = async (server: McpServer) =>
  (await listServerTools(server, false)).map(({ name, description }) => ({ name, description }));

function renderMcpToolResult(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.content) || value.content.length > maxContentBlocks ||
      (value.isError !== undefined && typeof value.isError !== 'boolean') ||
      (value.structuredContent !== undefined && !isRecord(value.structuredContent))) {
    throw new Error('MCP tools/call result is invalid');
  }
  const text = value.content.map(block => {
    if (!isRecord(block) || typeof block.type !== 'string') throw new Error('MCP tools/call content is invalid');
    if (block.type !== 'text') return JSON.stringify(block);
    if (typeof block.text !== 'string') throw new Error('MCP text content is invalid');
    return block.text;
  }).join('\n');
  if (value.isError === true) return JSON.stringify(createToolError('execution_failed', text.trim() || '远程工具报告执行失败。'));
  const structured = value.structuredContent === undefined ? '' : JSON.stringify(value.structuredContent);
  return [text, structured].filter(Boolean).join('\n\n');
}

export async function callMcpTool(
  server: McpServer, name: string, args: Record<string, unknown>, connections?: McpTurnConnections, dispatch?: McpDispatch,
): Promise<string> {
  const config = parseServerConfig(server);
  if (!validName(name) || !config.allowedTools.has(name)) throw new Error('MCP tool is not allowed');
  if (!isRecord(args)) throw new Error('MCP tool arguments must be an object');
  try {
    return await withServerSession(server, async (transport, cfg) => {
      const rendered = renderMcpToolResult(await transport.callTool(name, args, dispatch ? { dispatch } : {}));
      assertNoCredentialLeak(rendered, cfg.token);
      return rendered;
    }, connections);
  } catch (error) {
    if (error instanceof McpTransportError &&
        (error.code === 'circuit_open' || (error.code === 'transport' && /timed out|connection failed/i.test(error.message)))) {
      const reason = error.code === 'circuit_open' ? '已触发熔断保护' : '暂时不可用或连接超时';
      const msg = `远程 MCP 服务${reason}，本次已跳过该外部工具，请在不依赖该工具的情况下继续回答。`;
      return JSON.stringify(createToolError('execution_failed', msg));
    }
    throw error;
  }
}
