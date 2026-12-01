type JsonObject = Record<string, unknown>;

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch { /* already consumed */ }
}

function responseTooLarge(response: Response, limit: number): boolean {
  const length = response.headers.get('content-length');
  return length !== null && Number(length) > limit;
}

async function readBoundedText(response: Response, limit: number): Promise<string> {
  if (responseTooLarge(response, limit)) {
    await cancelBody(response);
    throw new NotionMcpTransportFailure('MCP response exceeds the byte limit');
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new NotionMcpTransportFailure('MCP response exceeds the byte limit');
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally { await reader?.cancel().catch(() => {}); }
}

const latest = '2026-07-28';
const proposedProtocolVersion = '2025-11-25';
const supportedProtocolVersions = new Set([proposedProtocolVersion, '2025-06-18', '2025-03-26']);
const operationTimeoutMs = 20_000;
const maximumRequestBytes = 512 * 1024;
const maximumResponseBytes = 4 * 1024 * 1024;
const maximumEventBytes = 512 * 1024;
const visibleAscii = /^[\x21-\x7e]+$/;

export class NotionMcpUnauthorized extends Error {
  constructor() { super('Notion MCP 访问令牌已被拒绝。'); }
}

export class NotionMcpTransportFailure extends Error {}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type Deadline = {
  signal: AbortSignal;
  remaining: () => number;
  dispose: () => void;
};

function createDeadline(timeoutMs: number, outer?: AbortSignal): Deadline {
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

function mediaType(response: Response): string {
  return response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function responseMessage(value: unknown, id: number): JsonObject | undefined {
  const messages = Array.isArray(value) ? value : [value];
  for (const message of messages) {
    if (isObject(message) && message.id === id && ('result' in message || 'error' in message)) {
      return message;
    }
  }
  return undefined;
}

function parseResponsePayload(payload: string, id: number): JsonObject | undefined {
  let value: unknown;
  try {
    value = JSON.parse(payload.replace(/^﻿/, ''));
  } catch {
    throw new NotionMcpTransportFailure('MCP response is not valid JSON');
  }
  return responseMessage(value, id);
}

async function readSseResponse(response: Response, id: number, deadline: Deadline): Promise<JsonObject> {
  if (responseTooLarge(response, maximumResponseBytes)) {
    await cancelBody(response);
    throw new NotionMcpTransportFailure('MCP response exceeds the byte limit');
  }
  if (!response.body) throw new NotionMcpTransportFailure('MCP response has no body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let line = '';
  let data: string[] = [];
  let eventBytes = 0;
  let pendingCarriageReturn = false;
  let found: JsonObject | undefined;

  const dispatch = () => {
    if (found || data.length === 0) {
      data = [];
      eventBytes = 0;
      return;
    }
    const payload = data.join('\n');
    data = [];
    eventBytes = 0;
    if (payload.trim()) found = parseResponsePayload(payload, id);
  };

  const processLine = () => {
    if (line === '') {
      dispatch();
    } else if (!line.startsWith(':')) {
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      if (field === 'data') {
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        eventBytes += Buffer.byteLength(value);
        if (eventBytes > maximumEventBytes) throw new NotionMcpTransportFailure('MCP event exceeds the byte limit');
        data.push(value);
      }
    }
    line = '';
  };

  const consume = (text: string) => {
    for (const character of text) {
      if (pendingCarriageReturn) {
        pendingCarriageReturn = false;
        processLine();
        if (character === '\n') continue;
      }
      if (character === '\r') {
        pendingCarriageReturn = true;
      } else if (character === '\n') {
        processLine();
      } else {
        line += character;
        if (line.length > maximumEventBytes) throw new NotionMcpTransportFailure('MCP event exceeds the byte limit');
      }
    }
  };

  try {
    while (!found) {
      if (deadline.signal.aborted) throw new NotionMcpTransportFailure('MCP operation timed out');
      const { done, value } = await reader.read();
      bytes += value?.byteLength ?? 0;
      if (bytes > maximumResponseBytes) throw new NotionMcpTransportFailure('MCP response exceeds the byte limit');
      if (value) consume(decoder.decode(value, { stream: !done }));
      if (done) break;
    }
    if (!found) {
      consume(decoder.decode());
      if (pendingCarriageReturn) processLine();
      if (line !== '') processLine();
      dispatch();
    }
    if (!found) throw new NotionMcpTransportFailure('MCP stream ended without a response');
    return found;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function readRpcResponse(response: Response, id: number, deadline: Deadline): Promise<JsonObject> {
  if (response.status === 401) {
    await cancelBody(response);
    throw new NotionMcpUnauthorized();
  }
  if (!response.ok) {
    await cancelBody(response);
    throw new NotionMcpTransportFailure(`MCP request failed with HTTP ${response.status}`);
  }
  const type = mediaType(response);
  if (!type || type === 'application/json' || type.endsWith('+json')) {
    const text = await readBoundedText(response, maximumResponseBytes);
    const message = parseResponsePayload(text, id);
    if (!message) throw new NotionMcpTransportFailure('MCP response does not match the request');
    return message;
  }
  if (type === 'text/event-stream') return readSseResponse(response, id, deadline);
  await cancelBody(response);
  throw new NotionMcpTransportFailure('MCP response has an unsupported content type');
}

function rpcResult(message: JsonObject): unknown {
  if ('error' in message) {
    const code = isObject(message.error) && typeof message.error.code === 'number' ? message.error.code : undefined;
    throw new NotionMcpTransportFailure(code === undefined ? 'MCP JSON-RPC request failed' : `MCP JSON-RPC request failed (${code})`);
  }
  return message.result;
}

export type NotionMcpTokenProvider = (rejected?: string) => Promise<string>;

export class NotionMcpSession {
  private nextId = 1;
  private sessionId: string | undefined;
  private negotiatedVersion: string | undefined;
  private initialized = false;
  private protocol = latest;

  constructor(
    private readonly url: string,
    private readonly accessToken: NotionMcpTokenProvider,
  ) {
    const parsed = new URL(url);
    if (parsed.username || parsed.password || parsed.hash) throw new Error('Notion MCP endpoint is invalid');
  }

  private headers(token: string): Headers {
    const headers = new Headers({
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    });
    if (this.sessionId !== undefined) headers.set('mcp-session-id', this.sessionId);
    if (this.negotiatedVersion !== undefined) headers.set('mcp-protocol-version', this.negotiatedVersion);
    return headers;
  }

  private async post(payload: unknown, deadline: Deadline, token: string, additions: Record<string, string> = {}): Promise<Response> {
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body) > maximumRequestBytes) throw new NotionMcpTransportFailure('MCP request exceeds the byte limit');
    const headers = this.headers(token);
    for (const [key, value] of Object.entries(additions)) headers.set(key, value);
    try {
      return await fetch(this.url, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: deadline.signal,
      });
    } catch {
      throw new NotionMcpTransportFailure('MCP request failed');
    }
  }

  private async ensureInitialized(deadline: Deadline, token: string): Promise<string> {
    if (this.initialized) return token;
    try {
      const id = this.nextId++;
      const response = await this.post({
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: proposedProtocolVersion,
          capabilities: {},
          clientInfo: { name: 'mangekyo-capture', version: '1' },
        },
      }, deadline, token);
      const sessionId = response.headers.get('mcp-session-id');
      if (sessionId !== null) {
        if (!sessionId || sessionId.length > 1024 || !visibleAscii.test(sessionId)) {
          await cancelBody(response);
          throw new NotionMcpTransportFailure('MCP session ID is invalid');
        }
        this.sessionId = sessionId;
      }
      const result = rpcResult(await readRpcResponse(response, id, deadline));
      if (!isObject(result) || typeof result.protocolVersion !== 'string' ||
          !supportedProtocolVersions.has(result.protocolVersion) || !isObject(result.capabilities)) {
        throw new NotionMcpTransportFailure('MCP initialize result is invalid');
      }
      this.negotiatedVersion = result.protocolVersion;
      const notice = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, deadline, token);
      await cancelBody(notice);
      if (!notice.ok && notice.status !== 202) throw new NotionMcpTransportFailure('MCP initialized notification failed');
      this.initialized = true;
      return token;
    } catch (error) {
      this.sessionId = undefined;
      this.negotiatedVersion = undefined;
      throw error;
    }
  }

  /** Call one MCP tool. The token provider is consulted for every batch so a
   * rotated OAuth token reaches the wire without rebuilding the session. */
  async callTool(name: string, args: JsonObject, cancelled?: AbortSignal): Promise<unknown> {
    const deadline = createDeadline(operationTimeoutMs, cancelled);
    try {
      let token = await this.accessToken();
      try {
        return await this.checkedCall(name, args, deadline, token);
      } catch (error) {
        if (!(error instanceof NotionMcpUnauthorized)) throw error;
        token = await this.accessToken(token);
        return await this.checkedCall(name, args, deadline, token);
      }
    } finally {
      deadline.dispose();
    }
  }

  private async checkedCall(name: string, args: JsonObject, deadline: Deadline, token: string) {
    const result = await this.call(name, args, deadline, token);
    if (JSON.stringify(result)?.includes(token)) throw new NotionMcpTransportFailure('MCP response contains credential material');
    return result;
  }

  private async call(name: string, args: JsonObject, deadline: Deadline, token: string): Promise<unknown> {
    const id = this.nextId++;
    if (this.protocol !== latest) {
      await this.ensureInitialized(deadline, token);
      return rpcResult(await readRpcResponse(await this.post({
        jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
      }, deadline, token), id, deadline));
    }
    const response = await this.post({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: {
        'io.modelcontextprotocol/protocolVersion': latest,
        'io.modelcontextprotocol/clientCapabilities': {},
        'io.modelcontextprotocol/clientInfo': { name: 'Mangekyo', version: '1' },
      } } }, deadline, token, { 'mcp-protocol-version': latest, 'mcp-method': 'tools/call', 'mcp-name': name });
    if (response.status === 400) {
      const failure = parseResponsePayload(await readBoundedText(response, maximumResponseBytes), id);
      const data = isObject(failure?.error) && failure.error.code === -32022 && isObject(failure.error.data) ? failure.error.data : undefined;
      const versions = data?.supported;
      if (Array.isArray(versions) && versions.some(version => supportedProtocolVersions.has(version))) {
        this.protocol = proposedProtocolVersion;
        return this.call(name, args, deadline, token);
      }
      throw new NotionMcpTransportFailure('MCP request failed with HTTP 400');
    }
    return rpcResult(await readRpcResponse(response, id, deadline));
  }

  async close(): Promise<void> {
    if (this.sessionId === undefined) return;
    const sessionId = this.sessionId;
    this.sessionId = undefined;
    this.initialized = false;
    try {
      const token = await this.accessToken();
      const headers = this.headers(token);
      headers.set('accept', 'application/json');
      headers.set('mcp-session-id', sessionId);
      headers.delete('content-type');
      await fetch(this.url, { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(2_000) })
        .then(cancelBody);
    } catch { /* Session cleanup is best effort. */ }
  }
}
