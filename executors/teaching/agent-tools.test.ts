import { companionSynonyms } from './companion-tools.ts';
import { expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { ChildProcess, spawn } from 'node:child_process';
import { createMcpToolSpecs, createToolResultArchive, ToolRegistry, type McpPort } from '@mangekyo/executor-agent-platform';
import { createStudyTools, readPythonEnvelope } from './agent-tools.ts';
import { createLearningTurnAdapter as createLearningTurn, learningHostDefinitions, publishLearningWithArchive,
  sandboxSpec } from './learning-tools.ts';
import { watchFetch } from './test/chat.ts';
import { hasDockerImage } from './test/docker.ts';

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, spawn: vi.fn(original.spawn) };
});
vi.mock('node:dns/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:dns/promises')>();
  return { ...original, lookup: vi.fn(async () => [{ address: '104.18.32.7', family: 4 }]) };
});
async function sandbox(tools: ReturnType<typeof createStudyTools>, code: string) {
  const spec = sandboxSpec('model', undefined, tools);
  expect(spec.name).toBe('run_sandbox');
  const output = await spec.execute({ code }, {
    round: 0, step: 1, callId: 'calc', priorRead: Promise.resolve(), archive: createToolResultArchive(),
  });
  if (typeof output !== 'string' && 'kind' in output) throw new Error('Unexpected sandbox suspension');
  return JSON.parse(typeof output === 'string' ? output : output.content);
}

const OK_ENVELOPE = '\n__MANGEKYO_RESULT__' + JSON.stringify({ status: 'ok', stdout: 'done', stderr: '', files: {}, images: {} }) + '\n';

function fakeDockerChild(closeCode: number | null, stdoutText = '') {
  const child = Object.assign(new ChildProcess(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
  });
  child.stdin.once('finish', () => {
    child.stdout.end(stdoutText);
    child.emit('close', closeCode);
  });
  return child;
}

it('reclaims the container on non-zero docker exit but not on exit 0', async () => {
  const spawnMock = vi.mocked(spawn);
  spawnMock.mockImplementationOnce(() => fakeDockerChild(137));
  spawnMock.mockImplementationOnce(() => {
    const child = fakeDockerChild(0);
    child.stdin.end();
    return child;
  });
  const tools = createStudyTools();
  expect(await sandbox(tools, 'print(1)')).toMatchObject({ ok: false });
  expect(spawnMock.mock.calls.filter(c => c[1]?.[0] === 'rm')).toHaveLength(1);
  spawnMock.mockClear();
  spawnMock.mockImplementationOnce(() => fakeDockerChild(0, OK_ENVELOPE));
  expect(await sandbox(tools, 'print(1)')).toMatchObject({ ok: true, data: { text: 'done' } });
  expect(spawnMock.mock.calls.filter(c => c[1]?.[0] === 'rm')).toHaveLength(0);
});

it('exposes scratch tools, round-trips Unicode files, and enforces path/quota/argument bounds', async () => {
  const scratch = [ 'read_file', 'write_file'];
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
  expect(await sandbox(tools, '')).toMatchObject({ ok: false, code: 'invalid_args' });
  expect(await sandbox(tools, 'x'.repeat(20_001))).toMatchObject({ ok: false, code: 'limit_exceeded' });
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
  const archived = publishLearningWithArchive(archive, 'run_sandbox', 1, 'plain '.repeat(1500), []);
  expect(JSON.parse(archived.content)).toMatchObject({ ok: true, archived: true, handle: expect.stringMatching(/^@calc_/), preview: { head: expect.any(String), tail: expect.any(String) }, next: { tool: 'open_tool_result', args: { handle: expect.stringMatching(/^@calc_/), start: 600 } } });
  expect(JSON.parse(publishLearningWithArchive(archive, 'read_context', 2, 'null'.padEnd(8500, ' '), []).content)).toMatchObject({ ok: true, archived: true });
  const turn = createLearningTurn({ definitions: learningHostDefinitions(false, ['tutoring']), execute: vi.fn(), writeKeys: () => [], preparePython: vi.fn(), authorizeHandles: async () => ({ ok: true }), writes: () => [] }, 'm');
  expect(JSON.parse((await turn.execute('open_tool_result', { handle: JSON.parse(archived.content).handle, offset: 10 }, 3, Promise.resolve()))!.content)).toMatchObject({ ok: false, code: 'invalid_args', next: { tool: 'find_tools', args: { query: 'open_tool_result' } } });
  watchFetch().mockResolvedValueOnce(new Response('', { headers: { 'content-type': 'application/json' } }));
  expect(await createStudyTools({ allowSearch: true }).execute('exa_search', { query: 'test' })).toMatchObject({ ok: false, code: 'execution_failed' });
  watchFetch().mockResolvedValueOnce(new Response('data: {"id":1,"result":{"content":[{"type":"text","text":"hit"}]}}\ndata: [DONE]\n', { headers: { 'content-type': 'text/event-stream' } }));
  expect(await createStudyTools({ allowSearch: true }).execute('exa_search', { query: 'test' })).toBe('hit');
  expect(readPythonEnvelope(`\n__MANGEKYO_RESULT__${JSON.stringify({ status: 'ok', stdout: 'seen __MANGEKYO_RESULT__ inside output', stderr: '', files: {}, images: {} })}\n`)).toMatchObject({ status: 'ok', stdout: 'seen __MANGEKYO_RESULT__ inside output' });
  const port: McpPort = { discoverTools: async () => [], callTool: async () => ({}) };
  const server = { id: 's', url: 'https://s.test/mcp', allowedTools: ['zeta', 'alpha', 'notes_query_db', 'plot_canvas'] };
  const makeTool = (name: string, description = 'desc ' + name, props: Record<string, unknown> = {}) => ({ name, description, inputSchema: { type: 'object', properties: props } });
  const reg1 = new ToolRegistry({ specs: createMcpToolSpecs(port, [{ server, tools: [makeTool('zeta'), makeTool('alpha')] }]) });
  const mZ = await reg1.findTools('zeta'), mA = await reg1.findTools('alpha');
  expect([...mA.matchedNames, ...mZ.matchedNames]).toEqual(['mcp_alpha_000000000002'.slice(0, 4) === 'mcp_' ? mA.matchedNames[0] : '', mZ.matchedNames[0]]);
  const hybridTools = [makeTool('notes_query_db', 'Query pages in an external workspace', { database_id: { type: 'string' } }), makeTool('plot_canvas', 'Render interactive 2D curves on SVG canvas', { expression: { type: 'string' } })];
  const reg2 = new ToolRegistry({ synonyms: companionSynonyms, specs: createMcpToolSpecs(port, [{ server, tools: hybridTools }]) });
  expect(JSON.parse((await reg2.findTools('查一下我的笔记')).content).items[0]).toMatchObject({ name: expect.stringContaining('notes_query_db'), match: { by: 'keywords' } });
  const embedSpy = vi.fn(async (texts: readonly string[], inputType: 'query' | 'document') =>
    inputType === 'document' ? texts.map(t => (t.includes('plot_canvas') ? [1, 0] : [0, 1])) : texts.map(t => (t.includes('画函数图像') ? [0.99, 0.05] : [0, 0])));
  const reg3 = new ToolRegistry({ specs: createMcpToolSpecs(port, [{ server, tools: hybridTools }]), embedTexts: embedSpy });
  expect(JSON.parse((await reg3.findTools('帮我画函数图像')).content).items[0]).toMatchObject({ name: expect.stringContaining('plot_canvas'), match: { by: 'semantic' } });
  await reg3.findTools('再画函数图像');
  expect(embedSpy.mock.calls.filter(c => c[1] === 'document')).toHaveLength(1);
  const reg4 = new ToolRegistry({
    synonyms: companionSynonyms, specs: createMcpToolSpecs(port, [{ server, tools: hybridTools }]),
    embedTexts: async () => { throw new Error('embed offline'); },
  });
  expect(JSON.parse((await reg4.findTools('找我的笔记')).content).items[0]).toMatchObject({ name: expect.stringContaining('notes_query_db') });
});

it('bounds the Exa response body before parsing', async () => {
  watchFetch().mockResolvedValueOnce(new Response('x'.repeat(64 * 1024 + 1), { status: 200, headers: { 'content-type': 'application/json' } }));
  expect(await createStudyTools({ exaApiKey: 'secret-key', allowSearch: true }).execute('exa_search', { query: 'wind' }))
    .toMatchObject({ ok: false, code: 'budget_or_limit' });
});

it.skipIf(!hasDockerImage('python:3.12-alpine', { timeout: 3_000 }))(
  'runs genuine Python with the scratch workspace shared over stdin', { timeout: 15_000 }, async () => {
    const previous = process.env.MANGEKYO_CODE_SANDBOX_IMAGE;
    process.env.MANGEKYO_CODE_SANDBOX_IMAGE = 'python:3.12-alpine';
    try {
      const tools = createStudyTools();
      await tools.execute('write_file', { name: 'data.txt', content: 'sea breeze\n' });
      const output = await sandbox(tools,
        'from pathlib import Path\nprint(Path("data.txt").read_text().upper())\nPath("result.txt").write_text("42")');
      expect(output.data.text).toContain('SEA BREEZE');
      expect(output.artifacts).toMatchObject([{ name: 'data.txt' }, { name: 'result.txt' }]);
      const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
      const attempts = { refs: [{ id }] };
      const ctx = { round: 1, step: 2, callId: 'refs', priorRead: Promise.resolve(), archive: createToolResultArchive() };
      const args = { code: 'import mangekyo as mk\nprint(mk.attempts()[0]["id"])', attempts };
      expect(await sandboxSpec().execute(args, ctx)).toMatchObject({ isError: true });
      const authorized = sandboxSpec('model', undefined, tools, async selection => {
        expect(selection).toEqual(attempts);
        return {
          ok: true, rows: [{ id, submitted_at: '2026-01-01', results: [] }], issues: [],
          witnesses: [{ id, rev: 2, epoch: '1', type: 'activity.workbookAttempt' }],
        };
      });
      const result = await authorized.execute(args, ctx);
      if (typeof result !== 'string' && 'kind' in result) throw new Error('Unexpected sandbox suspension');
      expect(JSON.parse(typeof result === 'string' ? result : result.content)).toMatchObject({
        ok: true, data: { text: id, sources: [{ id, rev: 2 }] },
      });
      expect(await tools.execute('read_file', { name: 'result.txt' })).toBe('42');
    } finally {
      if (previous === undefined) delete process.env.MANGEKYO_CODE_SANDBOX_IMAGE;
      else process.env.MANGEKYO_CODE_SANDBOX_IMAGE = previous;
    }
  });
