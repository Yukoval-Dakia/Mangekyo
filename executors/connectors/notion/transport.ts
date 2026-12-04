import { boundedFetch, cancelBody, readBoundedText } from '../bounded-http.ts';
import { MCP_LATEST_PROTOCOL, McpTransport, McpTransportError, type McpTokenProvider } from '../mcp-transport.ts';

export type NotionMcpReply = { readonly status: number; readonly body: unknown };
export type NotionTransportRequest = { readonly method: 'GET' | 'POST'; readonly path: string; readonly body?: unknown };
type Requests<T> = Generator<NotionTransportRequest, T, NotionMcpReply> | AsyncGenerator<NotionTransportRequest, T, NotionMcpReply>;

const maximumPayloadBytes = 2 * 1024 * 1024;
const maximumTextBytes = 1024 * 1024;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorCodeOf(record: Record<string, unknown>): string | undefined {
  if (typeof record.code === 'string') return record.code;
  const error = isObject(record.error) ? record.error : undefined;
  return error && typeof error.code === 'string' ? error.code : undefined;
}

function statusForError(code: string | undefined): number {
  switch (code) {
    case 'object_not_found':
    case 'page_not_found':
      return 404;
    case 'restricted_resource':
      return 403;
    case 'usage_limit_reached':
    case 'rate_limited':
      return 429;
    default:
      return 502;
  }
}

function parsePayload(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed); } catch { return raw; }
  }
  return raw;
}

function normalizeNotionToolResult(result: unknown): NotionMcpReply {
  if (!isObject(result)) return { status: 502, body: null };
  const structured = isObject(result.structuredContent) ? result.structuredContent : undefined;
  const texts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!isObject(block) || block.type !== 'text' || typeof block.text !== 'string') continue;
      if (Buffer.byteLength(block.text) > maximumTextBytes) return { status: 502, body: null };
      texts.push(block.text);
    }
  }
  const joined = texts.join('\n');
  if (result.isError === true) {
    const fromStructured = structured && errorCodeOf(structured);
    const parsed = parsePayload(joined);
    const fromText = isObject(parsed) ? errorCodeOf(parsed) : undefined;
    return { status: statusForError(fromStructured ?? fromText), body: null };
  }
  if (structured && structured.error === undefined) {
    if (Buffer.byteLength(JSON.stringify(structured)) > maximumPayloadBytes) return { status: 502, body: null };
    return { status: 200, body: structured };
  }
  if (!joined.trim()) return { status: 502, body: null };
  const parsed = parsePayload(joined);
  if (Buffer.byteLength(typeof parsed === 'string' ? parsed : JSON.stringify(parsed)) > maximumPayloadBytes) {
    return { status: 502, body: null };
  }
  return { status: 200, body: parsed };
}

function verifyPageReply(reply: NotionMcpReply, target: string): NotionMcpReply {
  if (reply.status !== 200) return reply;
  const page = isObject(reply.body) ? reply.body : {};
  const kind = isObject(page.metadata) ? page.metadata.type : undefined;
  if (kind === 'connector' || page.truncated === true || Number(page.unknown_block_count) > 0 ||
      (Array.isArray(page.unknown_block_ids) && page.unknown_block_ids.length > 0)) {
    return { status: 502, body: null };
  }
  let url: URL;
  try { url = new URL(String(page.url)); } catch { return { status: 502, body: null }; }
  const host = url.hostname;
  const path = url.pathname.split('/').at(-1)?.replaceAll('-', '').toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !(host === 'www.notion.so' || host === 'notion.so' || host.endsWith('.notion.site')) ||
      !path?.endsWith(target.replaceAll('-', '')) || typeof page.page_last_edited_at !== 'string' ||
      typeof page.title !== 'string' || typeof page.text !== 'string' || !/<page(?:\s|>)/.test(page.text) ||
      /<(?:page|content)\b[^<>]*\btruncated="true"|<unknown\b/.test(page.text)) {
    return { status: 502, body: null };
  }
  return {
    status: 200,
    body: {
      object: 'page', id: target, last_edited_time: page.page_last_edited_at,
      properties: { title: { type: 'title', title: [{ plain_text: page.title }] } },
    },
  };
}

export function openNotionReadTransport(
  url: string,
  tokenProvider: McpTokenProvider | undefined,
  unavailable: (status: 502 | 503, message: string) => Error,
) {
  const session = tokenProvider
    ? new McpTransport({ url, tokenProvider, protocol: MCP_LATEST_PROTOCOL, userAgent: 'Mangekyo-Notion-MCP/1.0' })
    : undefined;

  async function fetchPage(id: string, cancelled?: AbortSignal): Promise<NotionMcpReply> {
    if (!session) throw unavailable(503, '尚未连接服务端 Notion 账号。');
    let result: unknown;
    try {
      result = await session.callTool('notion-fetch', { id, include_file_urls: false }, cancelled ? { signal: cancelled } : {});
    } catch (error) {
      cancelled?.throwIfAborted();
      if (error instanceof McpTransportError) {
        if (error.code === 'unauthorized') throw unavailable(503, 'Notion 连接暂时不可用，请稍后重试。');
        throw unavailable(502, '未能确认 Notion 来源。');
      }
      throw error;
    }
    return normalizeNotionToolResult(result);
  }

  return {
    configured: Boolean(session),
    async read<T>(requests: Requests<T>, authorize: () => Promise<unknown>, cancelled?: AbortSignal): Promise<T> {
      try {
        let step = await requests.next();
        while (!step.done) {
          await authorize();
          let reply: NotionMcpReply;
          try {
            const target = step.value.method === 'GET' && /^\/v1\/pages\/([0-9a-f-]{36})$/.exec(step.value.path)?.[1];
            if (!target) throw unavailable(502, 'Notion MCP 尚未提供此同步所需的原生块身份或完整数据行见证。');
            reply = verifyPageReply(await fetchPage(target, cancelled), target);
          } catch (error) {
            cancelled?.throwIfAborted();
            step = await requests.throw(error);
            continue;
          }
          await authorize();
          cancelled?.throwIfAborted();
          step = await requests.next(reply);
        }
        return step.value;
      } finally {
        await session?.close();
      }
    },
  };
}

export function openRestNotionReadTransport(
  origin: string,
  token: string | undefined,
  version: string,
  unavailable: (status: 502 | 503, message: string) => Error,
) {
  return {
    configured: Boolean(token),
    async read<T>(requests: Requests<T>, authorize: () => Promise<unknown>, cancelled?: AbortSignal): Promise<T> {
      if (!token) throw unavailable(503, '尚未配置服务端 Notion 只读连接。');
      let step = await requests.next();
      while (!step.done) {
        const request = step.value;
        const url = new URL(request.path, origin);
        if (url.origin !== origin || !url.pathname.startsWith('/v1/')) throw new Error('Invalid Notion read destination');
        await authorize();
        let reply: NotionMcpReply;
        const headers = new Headers({ authorization: `Bearer ${token}`, 'Notion-Version': version, 'Content-Type': 'application/json' });
        try {
          const response = await boundedFetch(url, {
            method: request.method, redirect: 'manual', timeoutMs: 15_000, headers,
            ...(cancelled ? { signal: cancelled } : {}),
            ...(request.method === 'POST' ? { body: JSON.stringify(request.body) } : {}),
          });
          if (response.ok) {
            reply = { status: response.status, body: await readBoundedText(response, maximumPayloadBytes * 2) };
          } else {
            await cancelBody(response);
            reply = { status: response.status, body: null };
          }
        } catch {
          cancelled?.throwIfAborted();
          step = await requests.throw(unavailable(502, '未能确认 Notion 来源。'));
          continue;
        }
        if (typeof reply.body === 'string') {
          const body: unknown = JSON.parse(reply.body);
          if (JSON.stringify(body).includes(token)) throw new Error('Invalid Notion response');
          reply = { status: reply.status, body };
        }
        step = await requests.next(reply);
      }
      return step.value;
    },
  };
}
