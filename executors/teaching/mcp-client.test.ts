import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished } from 'vitest';
import { runCompanionTurn } from './index.ts';
import { McpTurnConnections, callMcpTool, discoverMcpTools, type McpServer } from './mcp-client.ts';
import { providerModel, toolCall } from './test/chat.ts';

const searchTool = { name: 'search', description: 'Search the notes', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } };

async function protocolServer({ failCall = false, stateless = false } = {}) {
  const requests: { method?: string; rpc?: string }[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'DELETE') { requests.push({ method: req.method }); return res.writeHead(204).end(); }
    const msg = JSON.parse((await req.setEncoding('utf8').toArray()).join(''));
    requests.push({ method: req.method ?? 'UNKNOWN', rpc: msg.method });
    if (!stateless) res.setHeader('mcp-session-id', 'session-test');
    const result = (value: unknown) => JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: value });
    const send = (value: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(result(value));
    if (msg.method === 'initialize') return send({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'test-server', version: '1' } });
    if (msg.method === 'notifications/initialized') return res.writeHead(202).end();
    if (msg.method === 'tools/list') {
      if (msg.params?.cursor) return send({ tools: [searchTool] });
      return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: message\ndata: ${result({ tools: [{ name: 'delete', inputSchema: { type: 'object' } }], nextCursor: 'next-page' })}\n\n`);
    }
    if (msg.method === 'tools/call') return failCall ? res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"may have executed"}') : send({ content: [{ type: 'text', text: 'ok' }] });
    return res.writeHead(400).end();
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  onTestFinished(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp', requests };
}

it.each([
  { name: 'stops a recovered stateful turn before a new external request', stateful: true, revoked: false },
  { name: 'reauthorizes after a recovered stateless handshake', stateful: false, revoked: false },
  { name: 'stops after a recovered stateless handshake when revoked', stateful: false, revoked: true },
])('$name', async ({ stateful, revoked }) => {
  const remote = stateful ? undefined : await protocolServer({ stateless: true });
  const tool = stateful ? { name: 'next', description: '', inputSchema: { type: 'object' } } : searchTool;
  const server = { id: 'library', url: remote?.url ?? 'https://unused.invalid/mcp', allowedTools: [tool.name] } satisfies McpServer;
  const name = `mcp_${tool.name}_${createHash('sha256').update(JSON.stringify([server.id, tool.name])).digest('hex').slice(0, 12)}`;
  const calls = (...c: ReturnType<typeof toolCall>[]) => JSON.stringify({ reportedModel: providerModel, calls: c });
  const find = toolCall('find', 'find_tools', { query: tool.name }), effectSteps: number[] = [];
  const result = runCompanionTurn('继续', [], undefined, {
    provider: { baseUrl: 'https://unused.invalid' }, tools: { mcpServers: [server] },
    async runEffect(step, invoke) {
      effectSteps.push(step.index);
      if (step.index === 20_000) return JSON.stringify({ stateful, tools: [tool] });
      if (step.index === 0) return stateful ? calls(find, toolCall('premature', name, {})) : calls(find);
      if (step.index === 8) return calls(stateful ? toolCall('after-discovery', name, {}) : toolCall('resumed', name, { query: '冻结预测证据' }));
      if (step.index === 16) return JSON.stringify({ message: '完成' });
      return invoke('new-tool-request', async send => {
        if (revoked && remote?.requests.some(r => r.rpc === 'notifications/initialized')) throw new Error('evidence_scope');
        return send();
      });
    },
  });
  if (!remote) { await expect(result).rejects.toThrow('有状态 MCP 会话已中断'); expect(effectSteps).toEqual([20_000, 0, 8, 9]); return; }
  if (revoked) await expect(result).rejects.toThrow('evidence_scope');
  else expect((await result).message).toBe('完成');
  expect(remote.requests.filter(r => r.rpc === 'initialize')).toHaveLength(1);
  expect(remote.requests.filter(r => r.rpc === 'tools/call')).toHaveLength(revoked ? 0 : 1);
});

it('reuses one remote session across tools, rejects disallowed tools, and never repeats failed calls', async () => {
  const remote = await protocolServer(), server = { id: 'library', url: remote.url, allowedTools: ['search'] }, connections = new McpTurnConnections();
  try {
    expect(await discoverMcpTools(server, connections)).toEqual([searchTool]);
    for (const topic of ['start', 'continue']) expect(await callMcpTool(server, 'search', { topic }, connections)).toBe('ok');
    expect([remote.requests.filter(r => r.method === 'DELETE').length, remote.requests.filter(r => r.rpc === 'initialize').length]).toEqual([0, 1]);
  } finally { await connections.close(); }
  expect(remote.requests.at(-1)?.method).toBe('DELETE');

  const failing = await protocolServer({ failCall: true }), cfg = { id: 'write-once', url: failing.url, allowedTools: ['write'] };
  await expect(callMcpTool(cfg, 'delete', {})).rejects.toThrow('not allowed');
  expect(failing.requests).toHaveLength(0);
  await expect(callMcpTool(cfg, 'write', { value: 1 })).rejects.toThrow('HTTP 500');
  expect([failing.requests.filter(r => r.rpc === 'tools/call').length, failing.requests.at(-1)?.method]).toEqual([1, 'DELETE']);
});

it('degrades gracefully when an enabled MCP server fails tool discovery at turn start', async () => {
  const broken = { id: 'offline-exa', url: 'https://198.18.18.185/mcp', allowedTools: ['web_search_exa'] } satisfies McpServer;
  const result = await runCompanionTurn('今晚写了 30 分钟数学大卷', [], undefined, {
    provider: { baseUrl: 'https://unused.invalid' },
    tools: { mcpServers: [broken] },
    async runEffect(step) {
      if (step.index === 20_000 || step.index === 30_000) return 'null';
      if (step.index === 0) return JSON.stringify({ message: '已记下你的进度，继续加油。' });
      throw new Error(`unexpected effect step ${step.index}`);
    },
  });
  expect(result.message).toBe('已记下你的进度，继续加油。');
});
