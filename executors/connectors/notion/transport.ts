import { isRecord } from '@mangekyo/kernel';
import { boundedFetch, cancelBody, readBoundedText } from '../bounded-http.ts';
import { MCP_LATEST_PROTOCOL, McpTransport, McpTransportError, type McpTokenProvider } from '../mcp-transport.ts';

export type NotionMcpReply = { readonly status: number; readonly body: unknown };
export type NotionTransportRequest = { readonly method: 'GET' | 'POST'; readonly path: string; readonly body?: unknown };
type Requests<T> = Generator<NotionTransportRequest, T, NotionMcpReply> | AsyncGenerator<NotionTransportRequest, T, NotionMcpReply>;

const maximumPayloadBytes = 2 * 1024 * 1024, maximumTextBytes = 1024 * 1024;
const BAD_REPLY: NotionMcpReply = { status: 502, body: null };
const ERROR_STATUS: Record<string, number> = {
  object_not_found: 404, page_not_found: 404, restricted_resource: 403, usage_limit_reached: 429, rate_limited: 429,
};

const errorCodeOf = (record: Record<string, unknown>): string | undefined =>
  typeof record.code === 'string'
    ? record.code
    : isRecord(record.error) && typeof record.error.code === 'string' ? record.error.code : undefined;

function parsePayload(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return raw;
  try { return JSON.parse(trimmed); } catch { return raw; }
}

function checkedOk(body: unknown): NotionMcpReply {
  const serialized = typeof body === 'string' ? body : JSON.stringify(body);
  return Buffer.byteLength(serialized) > maximumPayloadBytes ? BAD_REPLY : { status: 200, body };
}

function normalizeNotionToolResult(result: unknown): NotionMcpReply {
  if (!isRecord(result)) return BAD_REPLY;
  const structured = isRecord(result.structuredContent) ? result.structuredContent : undefined;
  const texts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue;
      if (Buffer.byteLength(block.text) > maximumTextBytes) return BAD_REPLY;
      texts.push(block.text);
    }
  }
  const joined = texts.join('\n');
  if (result.isError === true) {
    const parsed = parsePayload(joined);
    const code = (structured && errorCodeOf(structured)) ?? (isRecord(parsed) ? errorCodeOf(parsed) : undefined);
    return { status: (code && ERROR_STATUS[code]) || 502, body: null };
  }
  if (structured && structured.error === undefined) return checkedOk(structured);
  return joined.trim() ? checkedOk(parsePayload(joined)) : BAD_REPLY;
}

function verifyPageReply(reply: NotionMcpReply, target: string): NotionMcpReply {
  if (reply.status !== 200) return reply;
  const page = isRecord(reply.body) ? reply.body : {};
  const kind = isRecord(page.metadata) ? page.metadata.type : undefined;
  if (kind === 'connector' || page.truncated === true || Number(page.unknown_block_count) > 0 ||
      (Array.isArray(page.unknown_block_ids) && page.unknown_block_ids.length > 0)) return BAD_REPLY;
  let url: URL;
  try { url = new URL(String(page.url)); } catch { return BAD_REPLY; }
  const host = url.hostname, path = url.pathname.split('/').at(-1)?.replaceAll('-', '').toLowerCase();
  const validHost = host === 'www.notion.so' || host === 'notion.so' || host.endsWith('.notion.site');
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !validHost ||
      !path?.endsWith(target.replaceAll('-', '')) || typeof page.page_last_edited_at !== 'string' ||
      typeof page.title !== 'string' || typeof page.text !== 'string' || !/<page(?:\s|>)/.test(page.text) ||
      /<(?:page|content)\b[^<>]*\btruncated="true"|<unknown\b/.test(page.text)) return BAD_REPLY;
  return {
    status: 200,
    body: {
      object: 'page', id: target, last_edited_time: page.page_last_edited_at, properties: { title: { type: 'title', title: [{ plain_text: page.title }] } },
    },
  };
}

export function openNotionReadTransport(
  url: string, tokenProvider: McpTokenProvider | undefined, unavailable: (status: 502 | 503, message: string) => Error,
) {
  const session = tokenProvider ? new McpTransport({ url, tokenProvider, protocol: MCP_LATEST_PROTOCOL, userAgent: 'Mangekyo-Notion-MCP/1.0' }) : undefined;
  async function fetchPage(id: string, cancelled?: AbortSignal): Promise<NotionMcpReply> {
    if (!session) throw unavailable(503, '尚未连接服务端 Notion 账号。');
    try {
      return normalizeNotionToolResult(await session.callTool('notion-fetch', { id, include_file_urls: false }, cancelled ? { signal: cancelled } : {}));
    } catch (error) {
      cancelled?.throwIfAborted();
      if (error instanceof McpTransportError) {
        throw error.code === 'unauthorized' ? unavailable(503, 'Notion 连接暂时不可用，请稍后重试。') : unavailable(502, '未能确认 Notion 来源。');
      }
      throw error;
    }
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
      } finally { await session?.close(); }
    },
  };
}

export function openRestNotionReadTransport(
  origin: string, token: string | undefined, version: string, unavailable: (status: 502 | 503, message: string) => Error,
) {
  return {
    configured: Boolean(token),
    async read<T>(requests: Requests<T>, authorize: () => Promise<unknown>, cancelled?: AbortSignal): Promise<T> {
      if (!token) throw unavailable(503, '尚未配置服务端 Notion 只读连接。');
      let step = await requests.next();
      while (!step.done) {
        const request = step.value, url = new URL(request.path, origin);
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
          if (response.ok) reply = { status: response.status, body: await readBoundedText(response, maximumPayloadBytes * 2) };
          else { await cancelBody(response); reply = { status: response.status, body: null }; }
        } catch {
          cancelled?.throwIfAborted();
          step = await requests.throw(unavailable(502, '未能确认 Notion 来源。'));
          continue;
        }
        if (typeof reply.body === 'string') {
          // A8-13: malformed 200 JSON stays inside the 502 boundary; a token echo stays fatal.
          let body: unknown;
          try {
            body = JSON.parse(reply.body);
          } catch {
            cancelled?.throwIfAborted();
            step = await requests.throw(unavailable(502, '未能确认 Notion 来源。'));
            continue;
          }
          if (JSON.stringify(body).includes(token)) throw new Error('Invalid Notion response');
          reply = { status: reply.status, body };
        }
        step = await requests.next(reply);
      }
      return step.value;
    },
  };
}
