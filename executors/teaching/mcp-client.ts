import { assertSafeEndpointUrl, MCP_SESSION_PROTOCOL, McpTransport } from '@mangekyo/executor-connectors';
import { learningToolError } from './tool-error.ts';
import type { TeachingDispatch } from './index.ts';

export type McpServer = {
  id: string;
  url: string;
  token?: string;
  allowedTools: string[];
};

export type McpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

type JsonObject = Record<string, unknown>;
type ServerConfig = { url: string; token: string | undefined; allowedTools: Set<string> };

const maximumDiscoveryBytes = 4 * 1024 * 1024;
const maximumToolPages = 20;
const maximumTools = 500;
const maximumToolBytes = 64 * 1024;
const maximumContentBlocks = 256;
const visibleAscii = /^[\x21-\x7e]+$/;

const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const validName = (value: unknown): value is string => typeof value === 'string' && value.length <= 200 && visibleAscii.test(value);

function serverConfig(server: McpServer): ServerConfig {
  if (!isObject(server) || typeof server.id !== 'string' || server.id.length > 200 || !server.id.trim()) {
    throw new Error('MCP server configuration is invalid');
  }
  if (typeof server.url !== 'string') throw new Error('MCP server URL is invalid');
  let url: URL;
  try { url = assertSafeEndpointUrl(server.url, { allowLoopbackHttp: true, allowSearch: false }); }
  catch { throw new Error('MCP server URL must use HTTPS or loopback HTTP'); }
  if (!Array.isArray(server.allowedTools) || server.allowedTools.length > maximumTools) {
    throw new Error('MCP allowedTools is invalid');
  }
  const allowedTools = new Set<string>();
  for (const name of server.allowedTools) {
    if (!validName(name)) throw new Error('MCP allowedTools contains an invalid name');
    allowedTools.add(name);
  }
  if (server.token !== undefined && (typeof server.token !== 'string' || server.token.length > 4096 || !visibleAscii.test(server.token))) {
    throw new Error('MCP bearer token is invalid');
  }
  return { url: url.href, token: server.token, allowedTools };
}

function openTransport(config: ServerConfig): McpTransport {
  return new McpTransport({
    url: config.url,
    protocol: MCP_SESSION_PROTOCOL,
    maxResponseBytes: 1024 * 1024,
    ...(config.token !== undefined ? { token: config.token } : {}),
  });
}

// A tool server can keep a cursor, scratch document, or other state for one learning turn.
export class McpTurnConnections {
  private sessions = new Map<McpServer, { transport: McpTransport; config: ServerConfig }>();

  session(server: McpServer) {
    const current = this.sessions.get(server);
    if (current) return current;
    const config = serverConfig(server);
    const entry = { transport: openTransport(config), config };
    this.sessions.set(server, entry);
    return entry;
  }

  hasStatefulSession(server: McpServer): boolean {
    return this.sessions.get(server)?.transport.stateful === true;
  }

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

async function withSession<T>(
  server: McpServer,
  action: (request: (method: string, params: JsonObject) => Promise<unknown>, config: ServerConfig) => Promise<T>,
  connections?: McpTurnConnections,
  dispatch?: TeachingDispatch,
): Promise<T> {
  const entry = connections?.session(server) ?? (() => { const config = serverConfig(server); return { transport: openTransport(config), config }; })();
  try {
    return await action((method, params) => entry.transport.request(method, params, dispatch ? { dispatch } : {}), entry.config);
  } catch (error) {
    if (connections) await connections.discard(server);
    throw error;
  } finally {
    if (!connections) await entry.transport.close();
  }
}

function readTool(value: unknown): McpTool {
  if (!isObject(value) || !validName(value.name) ||
      (value.description !== undefined && value.description !== null && typeof value.description !== 'string') ||
      !isObject(value.inputSchema)) {
    throw new Error('MCP tools/list returned an invalid tool');
  }
  const description = typeof value.description === 'string' ? value.description : '';
  if (description.length > maximumToolBytes) throw new Error('MCP tool metadata exceeds the byte limit');
  return { name: value.name, description, inputSchema: value.inputSchema };
}

export function discoverMcpTools(server: McpServer, connections?: McpTurnConnections, dispatch?: TeachingDispatch): Promise<McpTool[]> {
  return listTools(server, true, connections, dispatch);
}

// Settings can browse the catalog before granting any tool to a turn.
export async function browseMcpTools(server: McpServer) {
  return (await listTools(server, false)).map(({ name, description }) => ({ name, description }));
}

async function listTools(server: McpServer, authorizedOnly: boolean, connections?: McpTurnConnections, dispatch?: TeachingDispatch): Promise<McpTool[]> {
  return withSession(server, async (request, config) => {
    const tools: McpTool[] = [];
    const seenNames = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let totalBytes = 0;

    for (let page = 0; page < maximumToolPages; page++) {
      const result = await request('tools/list', cursor === undefined ? {} : { cursor });
      const pageBytes = isObject(result) ? Buffer.byteLength(JSON.stringify(result)) : 0;
      totalBytes += pageBytes;
      if (!isObject(result) || !Array.isArray(result.tools) || result.tools.length > maximumTools || totalBytes > maximumDiscoveryBytes) {
        throw new Error('MCP tools/list result is invalid');
      }
      for (const value of result.tools) {
        const tool = readTool(value);
        if ((authorizedOnly && !config.allowedTools.has(tool.name)) || seenNames.has(tool.name)) continue;
        if (tools.length >= maximumTools) throw new Error('MCP discovery returned too many tools');
        seenNames.add(tool.name);
        tools.push(tool);
      }
      const next = result.nextCursor;
      if (next === undefined || next === null) return tools;
      if (typeof next !== 'string' || next.length === 0 || next.length > 2048 || seenCursors.has(next)) {
        throw new Error('MCP tools/list returned an invalid cursor');
      }
      seenCursors.add(next);
      cursor = next;
    }
    throw new Error('MCP tools/list exceeded the page limit');
  }, connections, dispatch);
}

function renderToolResult(value: unknown): string {
  if (!isObject(value) || !Array.isArray(value.content) || value.content.length > maximumContentBlocks ||
      (value.isError !== undefined && typeof value.isError !== 'boolean') ||
      (value.structuredContent !== undefined && !isObject(value.structuredContent))) {
    throw new Error('MCP tools/call result is invalid');
  }
  const parts: string[] = [];
  for (const block of value.content) {
    if (!isObject(block) || typeof block.type !== 'string') throw new Error('MCP tools/call content is invalid');
    if (block.type === 'text') {
      if (typeof block.text !== 'string') throw new Error('MCP text content is invalid');
      parts.push(block.text);
    } else {
      parts.push(JSON.stringify(block));
    }
  }
  const text = parts.join('\n');
  const structured = value.structuredContent === undefined ? '' : JSON.stringify(value.structuredContent);
  const rendered = [text, structured].filter(part => part.length > 0).join('\n\n');
  return value.isError === true
    ? JSON.stringify(learningToolError('execution_failed', undefined, text.trim() || '远程工具报告执行失败。'))
    : rendered;
}

export async function callMcpTool(
  server: McpServer,
  name: string,
  args: Record<string, unknown>,
  connections?: McpTurnConnections,
  dispatch?: TeachingDispatch,
): Promise<string> {
  const config = serverConfig(server);
  if (!validName(name) || !config.allowedTools.has(name)) throw new Error('MCP tool is not allowed');
  if (!isObject(args)) throw new Error('MCP tool arguments must be an object');
  return withSession(server, async request => renderToolResult(await request('tools/call', { name, arguments: args })), connections, dispatch);
}
