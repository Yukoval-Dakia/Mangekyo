import { createToolError } from '@mangekyo/contracts/tool-error';
import { isRecord, readSseFrames, SseParseError } from '@mangekyo/kernel';
import {
  assertSafeEndpointUrl, cancelBody, createDeadline, readBoundedText, responseTooLarge, type Deadline,
} from './bounded-http.ts';

type JsonObject = Record<string, unknown>;

export const MCP_LATEST_PROTOCOL = '2026-07-28';
export const MCP_SESSION_PROTOCOL = '2025-11-25';
const supportedSessionProtocols = new Set([MCP_SESSION_PROTOCOL, '2025-06-18', '2025-03-26']);
const defaultTimeoutMs = 20_000, closeTimeoutMs = 2_000;
const defaultMaxRequestBytes = 512 * 1024, defaultMaxResponseBytes = 4 * 1024 * 1024, defaultMaxEventBytes = 512 * 1024;
const maxDiscoveryBytes = 4 * 1024 * 1024, maxToolPages = 20, maxTools = 500, maxToolBytes = 64 * 1024, maxContentBlocks = 256;
const visibleAscii = /^[\x21-\x7e]+$/;

export type McpTransportErrorCode = 'unauthorized' | 'transport' | 'credential_leak' | 'http_error' | 'invalid_config';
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
  readonly userAgent?: string;
}
export interface McpCallOptions { readonly signal?: AbortSignal; readonly dispatch?: McpDispatch; readonly timeoutMs?: number }
export type McpServer = { id: string; url: string; token?: string; allowedTools: string[] };
export type McpTool = { name: string; description: string; inputSchema: Record<string, unknown> };

const validName = (v: unknown): v is string => typeof v === 'string' && v.length <= 200 && visibleAscii.test(v);
const mediaType = (r: Response): string => r.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
const isValidToken = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 4096 && visibleAscii.test(v);

function parseResponsePayload(payload: string, id: number): JsonObject | undefined {
  let value: unknown;
  try { value = JSON.parse(payload.replace(/^\uFEFF/, '')); } catch { throw new McpTransportError('transport', 'MCP response is not valid JSON'); }
  const messages = Array.isArray(value) ? value : [value];
  return messages.find((msg): msg is JsonObject => isRecord(msg) && msg.id === id && ('result' in msg || 'error' in msg));
}

async function readSseResponse(
  response: Response, id: number, deadline: Deadline, maxResponseBytes: number, maxEventBytes: number,
): Promise<JsonObject> {
  if (responseTooLarge(response, maxResponseBytes)) {
    await cancelBody(response);
    throw new McpTransportError('transport', 'MCP response exceeds the byte limit');
  }
  if (!response.body) throw new McpTransportError('transport', 'MCP response has no body');
  let found: JsonObject | undefined;
  try {
    await readSseFrames(response, frame => {
      const trimmed = frame.data.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      try {
        found = parseResponsePayload(trimmed, id);
        return found !== undefined;
      } catch (err) {
        if (!trimmed.includes('\n')) throw err;
        for (const line of trimmed.split(/\r?\n/)) {
          const part = line.trim();
          if (!part || part === '[DONE]') continue;
          try {
            const candidate = parseResponsePayload(part, id);
            if (candidate !== undefined) { found = candidate; return true; }
          } catch { /* skip non-JSON trailing marker lines */ }
        }
        throw err;
      }
    }, { maxStreamBytes: maxResponseBytes, maxFrameBytes: maxEventBytes, maxLineBytes: maxEventBytes, signal: deadline.signal });
  } catch (error) {
    if (error instanceof SseParseError) {
      const msg = error.code === 'aborted' ? 'MCP operation timed out'
        : error.code === 'stream_too_large' ? 'MCP response exceeds the byte limit'
          : error.code === 'missing_body' ? 'MCP response has no body' : 'MCP event exceeds the byte limit';
      throw new McpTransportError('transport', msg);
    }
    throw error;
  }
  if (!found) throw new McpTransportError('transport', 'MCP stream ended without a response');
  return found;
}

async function readRpcResult(
  response: Response, id: number, deadline: Deadline, maxResponseBytes: number, maxEventBytes: number, treat401AsUnauthorized: boolean,
): Promise<unknown> {
  if (treat401AsUnauthorized && response.status === 401) {
    await cancelBody(response);
    throw new McpTransportError('unauthorized', 'MCP access token was rejected', 401);
  }
  if (!response.ok) {
    await cancelBody(response);
    throw new McpTransportError('http_error', `MCP request failed with HTTP ${response.status}`, response.status);
  }
  const type = mediaType(response);
  let message: JsonObject | undefined;
  if (!type || type === 'application/json' || type.endsWith('+json')) {
    const text = await readBoundedText(response, maxResponseBytes, () => new McpTransportError('transport', 'MCP response exceeds the byte limit'));
    message = parseResponsePayload(text, id);
    if (!message) throw new McpTransportError('transport', 'MCP response does not match the request');
  } else if (type === 'text/event-stream') {
    message = await readSseResponse(response, id, deadline, maxResponseBytes, maxEventBytes);
  } else {
    await cancelBody(response);
    throw new McpTransportError('transport', 'MCP response has an unsupported content type');
  }
  if ('error' in message) {
    const code = isRecord(message.error) && typeof message.error.code === 'number' ? message.error.code : undefined;
    throw new McpTransportError('transport', code === undefined ? 'MCP JSON-RPC request failed' : `MCP JSON-RPC request failed (${code})`);
  }
  return message.result;
}

export class McpTransport {
  readonly url: string;
  private readonly staticToken: string | undefined;
  private readonly tokenProvider: McpTokenProvider | undefined;
  private protocol: typeof MCP_LATEST_PROTOCOL | typeof MCP_SESSION_PROTOCOL;
  private readonly timeoutMs: number;
  private readonly maxRequestBytes: number;
  private readonly maxResponseBytes: number;
  private readonly maxEventBytes: number;
  private readonly userAgent: string | undefined;
  private nextId = 1;
  private _sessionId: string | undefined;
  private negotiatedVersion: string | undefined;
  initialized = false;

  constructor(options: McpTransportOptions) {
    const validated = assertSafeEndpointUrl(options.url, {
      allowLoopbackHttp: options.allowLoopbackHttp ?? true, allowSearch: options.allowSearch ?? false,
    });
    if (options.token !== undefined && !isValidToken(options.token)) {
      throw new McpTransportError('invalid_config', 'MCP bearer token is invalid');
    }
    this.url = validated.href;
    this.staticToken = options.token;
    this.tokenProvider = options.tokenProvider;
    this.protocol = options.protocol ?? MCP_SESSION_PROTOCOL;
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    this.maxRequestBytes = options.maxRequestBytes ?? defaultMaxRequestBytes;
    this.maxResponseBytes = options.maxResponseBytes ?? defaultMaxResponseBytes;
    this.maxEventBytes = options.maxEventBytes ?? defaultMaxEventBytes;
    this.userAgent = options.userAgent;
  }

  get stateful(): boolean { return this._sessionId !== undefined; }
  get sessionId(): string | undefined { return this._sessionId; }

  private async resolveToken(rejected?: string): Promise<string | undefined> {
    if (!this.tokenProvider) return this.staticToken;
    const token = await this.tokenProvider(rejected);
    if (!isValidToken(token)) throw new McpTransportError('invalid_config', 'MCP bearer token is invalid');
    return token;
  }

  private headers(token: string | undefined, extra?: Record<string, string>): Headers {
    const headers = new Headers({ accept: 'application/json, text/event-stream', 'content-type': 'application/json' });
    if (this.userAgent) headers.set('user-agent', this.userAgent);
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
    if (this._sessionId !== undefined) headers.set('mcp-session-id', this._sessionId);
    if (this.negotiatedVersion !== undefined) headers.set('mcp-protocol-version', this.negotiatedVersion);
    if (extra) for (const [k, v] of Object.entries(extra)) headers.set(k, v);
    return headers;
  }

  private async post(payload: unknown, deadline: Deadline, token: string | undefined, dispatch?: McpDispatch, extra?: Record<string, string>): Promise<Response> {
    let body: string;
    try { body = JSON.stringify(payload); } catch { throw new McpTransportError('transport', 'MCP request cannot be serialized'); }
    if (Buffer.byteLength(body) > this.maxRequestBytes) throw new McpTransportError('transport', 'MCP request exceeds the byte limit');
    const send = () => fetch(this.url, { method: 'POST', headers: this.headers(token, extra), body, redirect: 'error', signal: deadline.signal });
    const response = dispatch ? await dispatch(send) : await send();
    if (this.tokenProvider && response.status === 401) {
      await cancelBody(response);
      throw new McpTransportError('unauthorized', 'MCP access token was rejected', 401);
    }
    return response;
  }

  private readRpc(response: Response, id: number, deadline: Deadline): Promise<unknown> {
    return readRpcResult(response, id, deadline, this.maxResponseBytes, this.maxEventBytes, Boolean(this.tokenProvider));
  }

  async ensureInitialized(deadline: Deadline, token?: string, dispatch?: McpDispatch): Promise<void> {
    if (this.initialized) return;
    const id = this.nextId++;
    try {
      const response = await this.post({
        jsonrpc: '2.0', id, method: 'initialize',
        params: { protocolVersion: MCP_SESSION_PROTOCOL, capabilities: {}, clientInfo: { name: 'Mangekyo', version: '1' } },
      }, deadline, token, dispatch);
      const headerSession = response.headers.get('mcp-session-id');
      if (headerSession !== null) {
        const sid = headerSession.trim();
        if (!sid || sid.length > 1024 || !visibleAscii.test(sid)) {
          await cancelBody(response);
          throw new McpTransportError('transport', 'MCP session ID is invalid');
        }
        this._sessionId = sid;
      }
      const result = await this.readRpc(response, id, deadline);
      if (!isRecord(result) || typeof result.protocolVersion !== 'string' || !supportedSessionProtocols.has(result.protocolVersion) || !isRecord(result.capabilities)) {
        throw new McpTransportError('transport', 'MCP initialize result is invalid');
      }
      this.negotiatedVersion = result.protocolVersion;
      const notice = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, deadline, token, dispatch);
      await cancelBody(notice);
      if (!notice.ok && notice.status !== 202) throw new McpTransportError('http_error', `MCP initialized notification failed with HTTP ${notice.status}`, notice.status);
      this.initialized = true;
    } catch (error) {
      this._sessionId = undefined;
      this.negotiatedVersion = undefined;
      throw error;
    }
  }

  private async withDeadline<T>(options: McpCallOptions, run: (deadline: Deadline) => Promise<T>): Promise<T> {
    const deadline = createDeadline(options.timeoutMs ?? this.timeoutMs, options.signal);
    try { return await run(deadline); } catch (error) {
      if (deadline.signal.aborted && !options.signal?.aborted) throw new McpTransportError('transport', 'MCP operation timed out');
      throw error;
    } finally { deadline.dispose(); }
  }

  async request(method: string, params: JsonObject, options: McpCallOptions = {}): Promise<unknown> {
    return this.withDeadline(options, async deadline => {
      const token = await this.resolveToken();
      await this.ensureInitialized(deadline, token, options.dispatch);
      const id = this.nextId++;
      return this.readRpc(await this.post({ jsonrpc: '2.0', id, method, params }, deadline, token, options.dispatch), id, deadline);
    });
  }

  private async dispatchToolCall(name: string, args: JsonObject, deadline: Deadline, token: string | undefined, dispatch?: McpDispatch): Promise<unknown> {
    const id = this.nextId++;
    if (this.protocol !== MCP_LATEST_PROTOCOL) {
      await this.ensureInitialized(deadline, token, dispatch);
      return this.readRpc(await this.post({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, deadline, token, dispatch), id, deadline);
    }
    const response = await this.post({
      jsonrpc: '2.0', id, method: 'tools/call',
      params: {
        name, arguments: args,
        _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_LATEST_PROTOCOL, 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'Mangekyo', version: '1' } },
      },
    }, deadline, token, dispatch, { 'mcp-protocol-version': MCP_LATEST_PROTOCOL, 'mcp-method': 'tools/call', 'mcp-name': name });
    if (response.status === 400) {
      const failure = parseResponsePayload(await readBoundedText(response, this.maxResponseBytes), id);
      const data = isRecord(failure?.error) && failure.error.code === -32022 && isRecord(failure.error.data) ? failure.error.data : undefined;
      if (Array.isArray(data?.supported) && data.supported.some(v => typeof v === 'string' && supportedSessionProtocols.has(v))) {
        this.protocol = MCP_SESSION_PROTOCOL;
        return this.dispatchToolCall(name, args, deadline, token, dispatch);
      }
      throw new McpTransportError('http_error', 'MCP request failed with HTTP 400', 400);
    }
    return this.readRpc(response, id, deadline);
  }

  async callTool(name: string, args: JsonObject, options: McpCallOptions = {}): Promise<unknown> {
    return this.withDeadline(options, async deadline => {
      const runChecked = async (token: string | undefined) => {
        const result = await this.dispatchToolCall(name, args, deadline, token, options.dispatch);
        if (token && JSON.stringify(result)?.includes(token)) throw new McpTransportError('credential_leak', 'MCP response contains credential material');
        return result;
      };
      let token = await this.resolveToken();
      try { return await runChecked(token); } catch (error) {
        if (!this.tokenProvider || !(error instanceof McpTransportError) || error.code !== 'unauthorized') throw error;
        token = await this.resolveToken(token);
        return await runChecked(token);
      }
    });
  }

  async close(): Promise<void> {
    if (this._sessionId === undefined) return;
    const sessionId = this._sessionId;
    this._sessionId = undefined;
    this.initialized = false;
    try {
      const headers = this.headers(await this.resolveToken());
      headers.set('accept', 'application/json');
      headers.set('mcp-session-id', sessionId);
      headers.delete('content-type');
      await fetch(this.url, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(closeTimeoutMs) }).then(cancelBody);
    } catch { /* Session cleanup is best effort. */ }
  }
}

export async function callStatelessMcpTool(
  url: string, name: string, args: JsonObject,
  options: McpCallOptions & { readonly maxResponseBytes?: number; readonly allowSearch?: boolean } = {},
): Promise<unknown> {
  const validated = assertSafeEndpointUrl(url, { allowLoopbackHttp: true, allowSearch: options.allowSearch ?? true });
  const maxBytes = options.maxResponseBytes ?? defaultMaxResponseBytes;
  const deadline = createDeadline(options.timeoutMs ?? defaultTimeoutMs, options.signal);
  try {
    const send = () => fetch(validated.href, {
      method: 'POST', redirect: 'error', signal: deadline.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const response = options.dispatch ? await options.dispatch(send) : await send();
    return await readRpcResult(response, 1, deadline, maxBytes, Math.min(maxBytes, defaultMaxEventBytes), false);
  } finally { deadline.dispose(); }
}

type ServerConfig = { url: string; token: string | undefined; allowedTools: Set<string> };

function parseServerConfig(server: McpServer): ServerConfig {
  if (!isRecord(server) || typeof server.id !== 'string' || server.id.length > 200 || !server.id.trim()) throw new Error('MCP server configuration is invalid');
  if (typeof server.url !== 'string') throw new Error('MCP server URL is invalid');
  let url: URL;
  try { url = assertSafeEndpointUrl(server.url, { allowLoopbackHttp: true, allowSearch: false }); }
  catch { throw new Error('MCP server URL must use HTTPS or loopback HTTP'); }
  if (!Array.isArray(server.allowedTools) || server.allowedTools.length > maxTools) throw new Error('MCP allowedTools is invalid');
  const allowedTools = new Set<string>();
  for (const name of server.allowedTools) {
    if (!validName(name)) throw new Error('MCP allowedTools contains an invalid name');
    allowedTools.add(name);
  }
  if (server.token !== undefined && !isValidToken(server.token)) throw new Error('MCP bearer token is invalid');
  return { url: url.href, token: server.token, allowedTools };
}

const openSessionTransport = (config: ServerConfig) =>
  new McpTransport({ url: config.url, protocol: MCP_SESSION_PROTOCOL, maxResponseBytes: 1024 * 1024, ...(config.token !== undefined ? { token: config.token } : {}) });

export class McpTurnConnections {
  private sessions = new Map<McpServer, { transport: McpTransport; config: ServerConfig }>();
  session(server: McpServer) {
    let entry = this.sessions.get(server);
    if (!entry) {
      const config = parseServerConfig(server);
      entry = { transport: openSessionTransport(config), config };
      this.sessions.set(server, entry);
    }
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
  server: McpServer,
  action: (request: (method: string, params: JsonObject) => Promise<unknown>, config: ServerConfig) => Promise<T>,
  connections?: McpTurnConnections, dispatch?: McpDispatch,
): Promise<T> {
  const entry = connections?.session(server) ?? (() => { const config = parseServerConfig(server); return { transport: openSessionTransport(config), config }; })();
  try {
    return await action((method, params) => entry.transport.request(method, params, dispatch ? { dispatch } : {}), entry.config);
  } catch (error) {
    if (connections) await connections.discard(server);
    throw error;
  } finally {
    if (!connections) await entry.transport.close();
  }
}

async function listServerTools(server: McpServer, authorizedOnly: boolean, connections?: McpTurnConnections, dispatch?: McpDispatch): Promise<McpTool[]> {
  return withServerSession(server, async (request, config) => {
    const tools: McpTool[] = [], seenNames = new Set<string>(), seenCursors = new Set<string>();
    let cursor: string | undefined, totalBytes = 0;
    for (let page = 0; page < maxToolPages; page++) {
      const result = await request('tools/list', cursor === undefined ? {} : { cursor });
      totalBytes += isRecord(result) ? Buffer.byteLength(JSON.stringify(result)) : 0;
      if (!isRecord(result) || !Array.isArray(result.tools) || result.tools.length > maxTools || totalBytes > maxDiscoveryBytes) {
        throw new Error('MCP tools/list result is invalid');
      }
      for (const value of result.tools) {
        if (!isRecord(value) || !validName(value.name) || (value.description !== undefined && value.description !== null && typeof value.description !== 'string') || !isRecord(value.inputSchema)) {
          throw new Error('MCP tools/list returned an invalid tool');
        }
        const description = typeof value.description === 'string' ? value.description : '';
        if (description.length > maxToolBytes) throw new Error('MCP tool metadata exceeds the byte limit');
        if ((authorizedOnly && !config.allowedTools.has(value.name)) || seenNames.has(value.name)) continue;
        if (tools.length >= maxTools) throw new Error('MCP discovery returned too many tools');
        seenNames.add(value.name);
        tools.push({ name: value.name, description, inputSchema: value.inputSchema });
      }
      const next = result.nextCursor;
      if (next === undefined || next === null) return tools;
      if (typeof next !== 'string' || !next.length || next.length > 2048 || seenCursors.has(next)) throw new Error('MCP tools/list returned an invalid cursor');
      seenCursors.add(next);
      cursor = next;
    }
    throw new Error('MCP tools/list exceeded the page limit');
  }, connections, dispatch);
}

export const discoverMcpTools = (server: McpServer, connections?: McpTurnConnections, dispatch?: McpDispatch) =>
  listServerTools(server, true, connections, dispatch);
export const browseMcpTools = async (server: McpServer) =>
  (await listServerTools(server, false)).map(({ name, description }) => ({ name, description }));

function renderMcpToolResult(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.content) || value.content.length > maxContentBlocks
      || (value.isError !== undefined && typeof value.isError !== 'boolean')
      || (value.structuredContent !== undefined && !isRecord(value.structuredContent))) {
    throw new Error('MCP tools/call result is invalid');
  }
  const text = value.content.map(block => {
    if (!isRecord(block) || typeof block.type !== 'string') throw new Error('MCP tools/call content is invalid');
    if (block.type === 'text') {
      if (typeof block.text !== 'string') throw new Error('MCP text content is invalid');
      return block.text;
    }
    return JSON.stringify(block);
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
  return withServerSession(server, async request => renderMcpToolResult(await request('tools/call', { name, arguments: args })), connections, dispatch);
}
