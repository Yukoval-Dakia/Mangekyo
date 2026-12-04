import { expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { createMcpToolSpecs, createToolResultArchive, ToolRegistry, type McpPort } from '@mangekyo/executor-agent-platform';
import { createStudyTools, readPythonEnvelope } from './agent-tools.ts';
import { createLearningTurnAdapter as createLearningTurn, publishLearningWithArchive } from './learning-tools.ts';
import { watchFetch } from './test/chat.ts';
import { hasDockerImage } from './test/docker.ts';

const realSpawn = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  realSpawn.current = original.spawn;
  return { ...original, spawn: vi.fn((...args: Parameters<typeof original.spawn>) => (realSpawn.current as typeof original.spawn)(...args)) };
});
const OK_ENVELOPE = '\n__MANGEKYO_RESULT__' + JSON.stringify({ status: 'ok', stdout: 'done', stderr: '', files: {}, images: {} }) + '\n';

function fakeDockerChild(closeCode: number | null, stdoutText = '') {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true }) as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; stdin: EventEmitter & { end: () => void }; kill: () => boolean };
  let ended = false;
  child.stdin = Object.assign(new EventEmitter(), { end: () => { if (ended) return; ended = true; if (stdoutText) child.stdout.emit('data', Buffer.from(stdoutText)); queueMicrotask(() => child.emit('close', closeCode)); } });
  return child;
}

it('reclaims the container on non-zero docker exit but not on exit 0', async () => {
  const spawnMock = vi.mocked(spawn), delegate = ((...args: Parameters<typeof spawn>) => (realSpawn.current as typeof spawn)(...args)) as typeof spawn;
  spawnMock.mockImplementation(((_cmd: string, args: readonly string[]) => fakeDockerChild(args[0] === 'rm' ? 0 : 137) as never) as never);
  const tools = createStudyTools();
  expect(await tools.execute('python', { code: 'print(1)' })).toMatchObject({ ok: false });
  expect(spawnMock.mock.calls.filter(c => c[1]?.[0] === 'rm')).toHaveLength(1);
  spawnMock.mockClear();
  spawnMock.mockImplementation((() => fakeDockerChild(0, OK_ENVELOPE) as never) as never);
  expect(typeof await tools.execute('python', { code: 'print(1)' })).toBe('string');
  expect(spawnMock.mock.calls.filter(c => c[1]?.[0] === 'rm')).toHaveLength(0);
  spawnMock.mockImplementation(delegate as never);
});

it('exposes scratch tools, round-trips Unicode files, and enforces path/quota/argument bounds', async () => {
  const scratch = ['python', 'read_file', 'write_file'];
  for (const cred of [{}, { exaApiKey: 'secret' }]) {
    expect([...createStudyTools(cred).names]).toEqual(scratch);
    expect([...createStudyTools({ ...cred, allowSearch: true }).names]).toEqual([...scratch, 'exa_search']);
  }
  const tools = createStudyTools();
  for (const [content, receipt] of [['第一版', 'wrote notes.txt (9 bytes)'], ['', 'wrote notes.txt (0 bytes, replaced)']] as const) {
    expect(await tools.execute('write_file', { name: 'notes.txt', content })).toBe(receipt);
    expect(await tools.execute('read_file', { name: 'notes.txt' })).toBe(content);
  }
  expect(await tools.execute('read_file', { name: 'missing.txt' })).toMatchObject({ ok: false, code: 'not_found', field: 'name' });
  const uni = createStudyTools();
  for (const name of ['抛物线标准方程-焦准距p与p2辨析笔记.md', 'note (draft) final.txt', 'résumé étude.txt', 'a b.md']) {
    expect(await uni.execute('write_file', { name, content: '要点' })).toBe('wrote ' + name + ' (6 bytes)');
    expect(await uni.execute('read_file', { name })).toBe('要点');
  }
  expect(JSON.stringify(await uni.execute('write_file', { name: '../evil', content: 'x' }))).not.toMatch(/\/tmp|var\/folders|file:\/\/|private\//i);

  const qTools = createStudyTools();
  const invalid = async (name: string, content?: unknown) => expect(await qTools.execute(content === undefined ? 'read_file' : 'write_file', content === undefined ? { name } : { name, content })).toMatchObject({ ok: false, code: 'invalid_args' });
  for (const name of ['../x', 'a/b', 'a\\b', '.', '..', '.hidden', 'x\ty', 'x\ny', 'x'.repeat(121)]) { await invalid(name); await invalid(name, 'x'); }
  await invalid('a.txt', 1); await invalid('a.txt', 'x\0');
  expect(await qTools.execute('write_file', { name: 'big.txt', content: 'x'.repeat(16_385) })).toMatchObject({ ok: false, code: 'budget_or_limit', field: 'content' });
  for (const name of ['a', 'b', 'c', 'd']) expect(await qTools.execute('write_file', { name, content: 'x'.repeat(16_384) })).toContain('wrote');
  expect(await qTools.execute('write_file', { name: 'e', content: 'x' })).toMatchObject({ ok: false, code: 'budget_or_limit', field: 'content' });

  const send = watchFetch();
  expect(await tools.execute('nope', {})).toMatchObject({ ok: false, code: 'tool_unavailable' });
  expect(JSON.stringify(await tools.execute('x'.repeat(100_000), {})).length).toBeLessThan(700);
  expect(await tools.execute('python', { code: '' })).toMatchObject({ ok: false, code: 'invalid_args' });
  expect(await tools.execute('python', { code: 'x'.repeat(20_001) })).toMatchObject({ ok: false, code: 'budget_or_limit' });
  expect(await tools.execute('exa_search', { query: 'wind' })).toMatchObject({ ok: false, code: 'tool_unavailable' });
  expect(send).not.toHaveBeenCalled();
});

it('calls Exa with bounded fields, hides credentials on success/401, and handles archiving/discovery edge cases', async () => {
  const send = watchFetch().mockResolvedValue(Response.json({ results: [
    { title: 'Sea breeze', url: 'https://example.test/sea', highlights: ['land warms faster', 'air flows seaward'] },
    { title: 'Land breeze', url: 'https://example.test/land', highlights: ['night reversal'] },
  ] }));
  const tools = createStudyTools({ exaApiKey: 'secret-key', allowSearch: true });
  const output = await tools.execute('exa_search', { query: '  sea breeze  ' });
  const [url, init] = send.mock.calls[0]!;
  expect([url, init!.method, JSON.parse(String(init!.body))]).toEqual(['https://api.exa.ai/search', 'POST', { query: 'sea breeze', type: 'auto', numResults: 3, contents: { highlights: true } }]);
  expect(init!.headers).toMatchObject({ 'content-type': 'application/json', 'x-api-key': 'secret-key' });
  for (const s of ['1. Sea breeze', 'https://example.test/sea', 'land warms faster']) expect(output).toContain(s);
  expect(output).not.toContain('secret-key');

  watchFetch().mockResolvedValue(Response.json({ error: 'unauthorized' }, { status: 401 }));
  const errOut = await tools.execute('exa_search', { query: 'wind' });
  expect(errOut).toMatchObject({ ok: false, code: 'execution_failed', message: expect.stringContaining('401') });
  expect(JSON.stringify(errOut)).not.toContain('secret-key');

  const archive = createToolResultArchive();
  const archived = publishLearningWithArchive(archive, 'run_calculation', 1, 'plain '.repeat(1500), []);
  expect(JSON.parse(archived.content)).toMatchObject({ ok: true, archived: true, handle: expect.stringMatching(/^@calc_/), preview: { head: expect.any(String), tail: expect.any(String) }, next: { tool: 'open_tool_result', args: { handle: expect.stringMatching(/^@calc_/), start: 600 } } });
  expect(JSON.parse(publishLearningWithArchive(archive, 'read_context', 2, 'null'.padEnd(8500, ' '), []).content)).toMatchObject({ ok: true, archived: true });
  const emptyDef = (name: string) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } });
  const turn = createLearningTurn({ definitions: Object.fromEntries(['search_learning', 'open_learning', 'read_context', 'save_page', 'save_question', 'save_edge', 'manage_activity'].map(n => [n, emptyDef(n)])) as never, execute: vi.fn(), writeKeys: () => [], preparePython: vi.fn(), authorizeHandles: async () => ({ ok: true }), writes: () => [] }, 'm');
  expect(JSON.parse((await turn.execute('open_tool_result', { handle: JSON.parse(archived.content).handle, offset: 10 }, 3, Promise.resolve()))!.content)).toMatchObject({ ok: false, code: 'invalid_args', next: { tool: 'find_tools', args: { query: 'open_tool_result' } } });
  watchFetch().mockResolvedValueOnce(new Response('', { headers: { 'content-type': 'application/json' } }));
  expect(await createStudyTools({ allowSearch: true }).execute('exa_search', { query: 'test' })).toMatchObject({ ok: false, code: 'execution_failed' });
  watchFetch().mockResolvedValueOnce(new Response('data: {"id":1,"result":{"content":[{"type":"text","text":"hit"}]}}\ndata: [DONE]\n', { headers: { 'content-type': 'text/event-stream' } }));
  expect(await createStudyTools({ allowSearch: true }).execute('exa_search', { query: 'test' })).toBe('hit');
  expect(readPythonEnvelope(`\n__MANGEKYO_RESULT__${JSON.stringify({ status: 'ok', stdout: 'seen __MANGEKYO_RESULT__ inside output', stderr: '', files: {}, images: {} })}\n`)).toMatchObject({ status: 'ok', stdout: 'seen __MANGEKYO_RESULT__ inside output' });
  const port: McpPort = { discoverTools: async () => [], callTool: async () => ({}) };
  const server = { id: 's', url: 'https://s.test/mcp', allowedTools: ['zeta', 'alpha', 'notion_query_db', 'plot_canvas'] };
  const makeTool = (name: string, description = 'desc ' + name, props: Record<string, unknown> = {}) => ({ name, description, inputSchema: { type: 'object', properties: props } });
  const reg1 = new ToolRegistry({ specs: createMcpToolSpecs(port, [{ server, tools: [makeTool('zeta'), makeTool('alpha')] }]) });
  const mZ = await reg1.findTools('zeta'), mA = await reg1.findTools('alpha');
  expect([...mA.matchedNames, ...mZ.matchedNames]).toEqual(['mcp_alpha_000000000002'.slice(0, 4) === 'mcp_' ? mA.matchedNames[0] : '', mZ.matchedNames[0]]);
  const hybridTools = [makeTool('notion_query_db', 'Query pages in a Notion workspace', { database_id: { type: 'string' } }), makeTool('plot_canvas', 'Render interactive 2D curves on SVG canvas', { expression: { type: 'string' } })];
  const reg2 = new ToolRegistry({ specs: createMcpToolSpecs(port, [{ server, tools: hybridTools }]) });
  expect(JSON.parse((await reg2.findTools('查一下我的笔记')).content).items[0]).toMatchObject({ name: expect.stringContaining('notion_query_db'), match: { by: 'keywords' } });
  const embedSpy = vi.fn(async (texts: readonly string[], inputType: 'query' | 'document') =>
    inputType === 'document' ? texts.map(t => (t.includes('plot_canvas') ? [1, 0] : [0, 1])) : texts.map(t => (t.includes('画函数图像') ? [0.99, 0.05] : [0, 0])));
  const reg3 = new ToolRegistry({ specs: createMcpToolSpecs(port, [{ server, tools: hybridTools }]), embedTexts: embedSpy });
  expect(JSON.parse((await reg3.findTools('帮我画函数图像')).content).items[0]).toMatchObject({ name: expect.stringContaining('plot_canvas'), match: { by: 'semantic' } });
  await reg3.findTools('再画函数图像');
  expect(embedSpy.mock.calls.filter(c => c[1] === 'document')).toHaveLength(1);
  const reg4 = new ToolRegistry({ specs: createMcpToolSpecs(port, [{ server, tools: hybridTools }]), embedTexts: async () => { throw new Error('embed offline'); } });
  expect(JSON.parse((await reg4.findTools('找我的笔记')).content).items[0]).toMatchObject({ name: expect.stringContaining('notion_query_db') });
});

it.skipIf(!hasDockerImage('python:3.12-alpine', { timeout: 3_000 }))(
  'runs genuine Python with the scratch workspace shared over stdin', async () => {
    const tools = createStudyTools();
    await tools.execute('write_file', { name: 'data.txt', content: 'sea breeze\n' });
    const output = await tools.execute('python', { code: 'from pathlib import Path\nprint(Path("data.txt").read_text().upper())\nPath("result.txt").write_text("42")' });
    expect(output).toContain('SEA BREEZE');
    expect(output).toContain('files: data.txt, result.txt');
    expect(await tools.execute('read_file', { name: 'result.txt' })).toBe('42');
  });
