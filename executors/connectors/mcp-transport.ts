import { readSseFrames, SseParseError } from '@mangekyo/kernel';
import {
  assertSafeEndpointUrl,
  cancelBody,
  createDeadline,
  readBoundedText,
  responseTooLarge,
  type Deadline,
} from './bounded-http.ts';

type JsonObject = Record<string, unknown>;

export const MCP_LATEST_PROTOCOL = '2026-07-28';
export const MCP_SESSION_PROTOCOL = '2025-11-25';
const supportedSessionProtocols = new Set([MCP_SESSION_PROTOCOL, '2025-06-18', '2025-03-26']);
const defaultTimeoutMs = 20_000;
const closeTimeoutMs = 2_000;
const defaultMaxRequestBytes = 512 * 1024;
const defaultMaxResponseBytes = 4 * 1024 * 1024;
const defaultMaxEventBytes = 512 * 1024;
const visibleAscii = /^[\x21-\x7e]+$/;

export type McpTransportErrorCode = 'unauthorized' | 'transport' | 'credential_leak' | 'http_error' | 'invalid_config';

export class McpTransportError extends Error {
  constructor(
    readonly code: McpTransportErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'McpTransportError';
  }
}

export type McpTokenProvider = (rejected?: string) => Promise<string>;
export type McpDispatch = <T>(send: () => Promise<T>) => Promise<T>;

export interface McpTransportOptions {
  readonly url: string;
  readonly token?: string;
  readonly tokenProvider?: McpTokenProvider;
  readonly protocol?: typeof MCP_LATEST_PROTOCOL | typeof MCP_SESSION_PROTOCOL;
  readonly timeoutMs?: number;
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
  readonly maxEventBytes?: number;
  readonly allowLoopbackHttp?: boolean;
  readonly allowSearch?: boolean;
  readonly userAgent?: string;
}

export interface McpCallOptions {
  readonly signal?: AbortSignal;
  readonly dispatch?: McpDispatch;
  readonly timeoutMs?: number;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mediaType(response: Response): string {
  return response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function responseMessage(value: unknown, id: number): JsonObject | undefined {
  const messages = Array.isArray(value) ? value : [value];
  for (const message of messages) {
    if (isObject(message) && message.id === id && ('result' in message || 'error' in message)) return message;
  }
  return undefined;
}

function parseResponsePayload(payload: string, id: number): JsonObject | undefined {
  let value: unknown;
  try { value = JSON.parse(payload.replace(/^\uFEFF/, '')); }
  catch { throw new McpTransportError('transport', 'MCP response is not valid JSON'); }
  return responseMessage(value, id);
}

async function readSseResponse(
  response: Response,
  id: number,
  deadline: Deadline,
  maxResponseBytes: number,
  maxEventBytes: number,
): Promise<JsonObject> {
  if (responseTooLarge(response, maxResponseBytes)) {
    await cancelBody(response);
    throw new McpTransportError('transport', 'MCP response exceeds the byte limit');
  }
  if (!response.body) throw new McpTransportError('transport', 'MCP response has no body');
  let found: JsonObject | undefined;
  try {
    await readSseFrames(
      response,
      frame => {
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
      },
      { maxStreamBytes: maxResponseBytes, maxFrameBytes: maxEventBytes, maxLineBytes: maxEventBytes, signal: deadline.signal },
    );
  } catch (error) {
    if (error instanceof SseParseError) {
      if (error.code === 'aborted') throw new McpTransportError('transport', 'MCP operation timed out');
      if (error.code === 'stream_too_large') throw new McpTransportError('transport', 'MCP response exceeds the byte limit');
      if (error.code === 'frame_too_large' || error.code === 'line_too_large') {
        throw new McpTransportError('transport', 'MCP event exceeds the byte limit');
      }
      if (error.code === 'missing_body') throw new McpTransportError('transport', 'MCP response has no body');
    }
    throw error;
  }
  if (!found) throw new McpTransportError('transport', 'MCP stream ended without a response');
  return found;
}

async function readRpcResponse(
  response: Response,
  id: number,
  deadline: Deadline,
  maxResponseBytes: number,
  maxEventBytes: number,
  treat401AsUnauthorized: boolean,
): Promise<JsonObject> {
  if (treat401AsUnauthorized && response.status === 401) {
    await cancelBody(response);
    throw new McpTransportError('unauthorized', 'MCP access token was rejected', 401);
  }
  if (!response.ok) {
    await cancelBody(response);
    throw new McpTransportError('http_error', `MCP request failed with HTTP ${response.status}`, response.status);
  }
  const type = mediaType(response);
  if (!type || type === 'application/json' || type.endsWith('+json')) {
    const text = await readBoundedText(response, maxResponseBytes, () => new McpTransportError('transport', 'MCP response exceeds the byte limit'));
    const message = parseResponsePayload(text, id);
    if (!message) throw new McpTransportError('transport', 'MCP response does not match the request');
    return message;
  }
  if (type === 'text/event-stream') return readSseResponse(response, id, deadline, maxResponseBytes, maxEventBytes);
  await cancelBody(response);
  throw new McpTransportError('transport', 'MCP response has an unsupported content type');
}

function rpcResult(message: JsonObject): unknown {
  if ('error' in message) {
    const code = isObject(message.error) && typeof message.error.code === 'number' ? message.error.code : undefined;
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
      allowLoopbackHttp: options.allowLoopbackHttp ?? true,
      allowSearch: options.allowSearch ?? false,
    });
    if (options.token !== undefined && (typeof options.token !== 'string' || options.token.length > 4096 || !visibleAscii.test(options.token))) {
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

  get stateful(): boolean {
    return this._sessionId !== undefined;
  }

  get sessionId(): string | undefined {
    return this._sessionId;
  }

  private async resolveToken(rejected?: string): Promise<string | undefined> {
    if (this.tokenProvider) {
      const token = await this.tokenProvider(rejected);
      if (!token || token.length > 4096 || !visibleAscii.test(token)) {
        throw new McpTransportError('invalid_config', 'MCP bearer token is invalid');
      }
      return token;
    }
    return this.staticToken;
  }

  private headers(token: string | undefined, extra?: Record<string, string>): Headers {
    const headers = new Headers({
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    });
    if (this.userAgent) headers.set('user-agent', this.userAgent);
    if (token !== undefined) headers.set('authorization', `Bearer ${token}`);
    if (this._sessionId !== undefined) headers.set('mcp-session-id', this._sessionId);
    if (this.negotiatedVersion !== undefined) headers.set('mcp-protocol-version', this.negotiatedVersion);
    if (extra) for (const [k, v] of Object.entries(extra)) headers.set(k, v);
    return headers;
  }

  private async post(
    payload: unknown,
    deadline: Deadline,
    token: string | undefined,
    dispatch?: McpDispatch,
    extra?: Record<string, string>,
  ): Promise<Response> {
    let body: string;
    try { body = JSON.stringify(payload); }
    catch { throw new McpTransportError('transport', 'MCP request cannot be serialized'); }
    if (Buffer.byteLength(body) > this.maxRequestBytes) {
      throw new McpTransportError('transport', 'MCP request exceeds the byte limit');
    }
    const send = () => fetch(this.url, {
      method: 'POST',
      headers: this.headers(token, extra),
      body,
      redirect: 'error',
      signal: deadline.signal,
    });
    const response = dispatch ? await dispatch(send) : await send();
    if (this.tokenProvider && response.status === 401) {
      await cancelBody(response);
      throw new McpTransportError('unauthorized', 'MCP access token was rejected', 401);
    }
    return response;
  }

  async ensureInitialized(deadline: Deadline, token?: string, dispatch?: McpDispatch): Promise<void> {
    if (this.initialized) return;
    const id = this.nextId++;
    try {
      const response = await this.post({
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: MCP_SESSION_PROTOCOL,
          capabilities: {},
          clientInfo: { name: 'Mangekyo', version: '1' },
        },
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
      const result = rpcResult(await readRpcResponse(response, id, deadline, this.maxResponseBytes, this.maxEventBytes, Boolean(this.tokenProvider)));
      if (!isObject(result) || typeof result.protocolVersion !== 'string' ||
          !supportedSessionProtocols.has(result.protocolVersion) || !isObject(result.capabilities)) {
        throw new McpTransportError('transport', 'MCP initialize result is invalid');
      }
      this.negotiatedVersion = result.protocolVersion;
      const notice = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, deadline, token, dispatch);
      await cancelBody(notice);
      if (!notice.ok && notice.status !== 202) {
        throw new McpTransportError('http_error', `MCP initialized notification failed with HTTP ${notice.status}`, notice.status);
      }
      this.initialized = true;
    } catch (error) {
      this._sessionId = undefined;
      this.negotiatedVersion = undefined;
      throw error;
    }
  }

  async request(method: string, params: JsonObject, options: McpCallOptions = {}): Promise<unknown> {
    const deadline = createDeadline(options.timeoutMs ?? this.timeoutMs, options.signal);
    try {
      const token = await this.resolveToken();
      await this.ensureInitialized(deadline, token, options.dispatch);
      const id = this.nextId++;
      const response = await this.post({ jsonrpc: '2.0', id, method, params }, deadline, token, options.dispatch);
      return rpcResult(await readRpcResponse(response, id, deadline, this.maxResponseBytes, this.maxEventBytes, Boolean(this.tokenProvider)));
    } catch (error) {
      if (deadline.signal.aborted && !options.signal?.aborted) {
        throw new McpTransportError('transport', 'MCP operation timed out');
      }
      throw error;
    } finally {
      deadline.dispose();
    }
  }

  private async checkedToolCall(name: string, args: JsonObject, deadline: Deadline, token: string | undefined, dispatch?: McpDispatch): Promise<unknown> {
    const result = await this.dispatchToolCall(name, args, deadline, token, dispatch);
    if (token && JSON.stringify(result)?.includes(token)) {
      throw new McpTransportError('credential_leak', 'MCP response contains credential material');
    }
    return result;
  }

  private async dispatchToolCall(name: string, args: JsonObject, deadline: Deadline, token: string | undefined, dispatch?: McpDispatch): Promise<unknown> {
    const id = this.nextId++;
    if (this.protocol !== MCP_LATEST_PROTOCOL) {
      await this.ensureInitialized(deadline, token, dispatch);
      const response = await this.post({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, deadline, token, dispatch);
      return rpcResult(await readRpcResponse(response, id, deadline, this.maxResponseBytes, this.maxEventBytes, Boolean(this.tokenProvider)));
    }
    const response = await this.post({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MCP_LATEST_PROTOCOL,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'Mangekyo', version: '1' },
        },
      },
    }, deadline, token, dispatch, { 'mcp-protocol-version': MCP_LATEST_PROTOCOL, 'mcp-method': 'tools/call', 'mcp-name': name });
    if (response.status === 400) {
      const failure = parseResponsePayload(await readBoundedText(response, this.maxResponseBytes), id);
      const data = isObject(failure?.error) && failure.error.code === -32022 && isObject(failure.error.data) ? failure.error.data : undefined;
      const versions = data?.supported;
      if (Array.isArray(versions) && versions.some(v => typeof v === 'string' && supportedSessionProtocols.has(v))) {
        this.protocol = MCP_SESSION_PROTOCOL;
        return this.dispatchToolCall(name, args, deadline, token, dispatch);
      }
      throw new McpTransportError('http_error', 'MCP request failed with HTTP 400', 400);
    }
    return rpcResult(await readRpcResponse(response, id, deadline, this.maxResponseBytes, this.maxEventBytes, Boolean(this.tokenProvider)));
  }

  async callTool(name: string, args: JsonObject, options: McpCallOptions = {}): Promise<unknown> {
    const deadline = createDeadline(options.timeoutMs ?? this.timeoutMs, options.signal);
    try {
      let token = await this.resolveToken();
      try {
        return await this.checkedToolCall(name, args, deadline, token, options.dispatch);
      } catch (error) {
        if (!this.tokenProvider || !(error instanceof McpTransportError) || error.code !== 'unauthorized') throw error;
        token = await this.resolveToken(token);
        return await this.checkedToolCall(name, args, deadline, token, options.dispatch);
      }
    } catch (error) {
      if (deadline.signal.aborted && !options.signal?.aborted) {
        throw new McpTransportError('transport', 'MCP operation timed out');
      }
      throw error;
    } finally {
      deadline.dispose();
    }
  }

  async close(): Promise<void> {
    if (this._sessionId === undefined) return;
    const sessionId = this._sessionId;
    this._sessionId = undefined;
    this.initialized = false;
    try {
      const token = await this.resolveToken();
      const headers = this.headers(token);
      headers.set('accept', 'application/json');
      headers.set('mcp-session-id', sessionId);
      headers.delete('content-type');
      await fetch(this.url, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(closeTimeoutMs) }).then(cancelBody);
    } catch { /* Session cleanup is best effort. */ }
  }
}

export async function callStatelessMcpTool(
  url: string,
  name: string,
  args: JsonObject,
  options: McpCallOptions & { readonly maxResponseBytes?: number; readonly allowSearch?: boolean } = {},
): Promise<unknown> {
  const validated = assertSafeEndpointUrl(url, { allowLoopbackHttp: true, allowSearch: options.allowSearch ?? true });
  const maxBytes = options.maxResponseBytes ?? defaultMaxResponseBytes;
  const deadline = createDeadline(options.timeoutMs ?? defaultTimeoutMs, options.signal);
  try {
    const send = () => fetch(validated.href, {
      method: 'POST',
      redirect: 'error',
      signal: deadline.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const response = options.dispatch ? await options.dispatch(send) : await send();
    return rpcResult(await readRpcResponse(response, 1, deadline, maxBytes, Math.min(maxBytes, defaultMaxEventBytes), false));
  } finally {
    deadline.dispose();
  }
}
