import { expect, it, vi } from 'vitest';
import {
  createRecoveryGuard, createToolResultArchive, resumeAgent, runAgent, ToolRegistry,
  type AgentSpec, type SuspendableOptions, type ToolResultArchive, type ToolSpec,
} from '@mangekyo/executor-agent-platform';
import { buildLearningToolSpecs, learningHostDefinitions, sandboxSpec } from './learning-tools.ts';

const call = (id: string, name: string, args = {}) => ({
  id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) },
});

it.each(['limit_exceeded', 'access_revoked', 'unconfirmed'])('keeps %s terminal across a target change', async code => {
  const registry = new ToolRegistry({ specs: [sandboxSpec()] });
  const archive = createToolResultArchive();
  const task = (id: string) => ({ inputs: [archive.store('res', 1, id, undefined, [id])] });
  const guard = createRecoveryGuard(registry, undefined, undefined, archive);
  const execute = vi.fn(async () => ({ content: JSON.stringify({ ok: false, code }) }));
  await guard.run('run_sandbox', task('first'), execute);
  const restored = createRecoveryGuard(registry, guard.snapshot(), undefined, archive);
  const blocked = await restored.run('run_sandbox', task('second'), execute);
  expect(JSON.parse(blocked.content)).toMatchObject({ recovery_exhausted: true });
  expect(execute).toHaveBeenCalledOnce();
});

const model = 'gpt-4o';
const learningSpecs = (open: (args: Record<string, unknown>) => unknown) => buildLearningToolSpecs({
  definitions: learningHostDefinitions(false, []), writes: () => [], writeKeys: () => [],
  preparePython: async () => ({ ok: true, values: [] }), authorizeHandles: async () => ({ ok: true }),
  execute: async (_, args) => ({ ok: true, data: { items: [open(args)] } }),
}, model);

async function exhaustSandbox(archive: ToolResultArchive, source: string) {
  const registry = new ToolRegistry({ specs: [sandboxSpec()] });
  const guard = createRecoveryGuard(registry, undefined, undefined, archive);
  const execute = vi.fn(async () => ({ content: JSON.stringify({ ok: false, code: 'invalid_args' }) }));
  const run = (input: string) => guard.run('run_sandbox', { inputs: [input] }, execute);
  await run(source);
  await run(source);
  expect(execute).toHaveBeenCalledTimes(2);
  return { run, execute };
}

it.each([1, 8200])('charges sandbox results (%i chars) and artifacts to every input fact', async length => {
  const archive = createToolResultArchive();
  const source = archive.store('res', 1, 'raw', undefined, ['factA']);
  const other = archive.store('res', 1, 'other', undefined, ['factB']);
  const sandbox = sandboxSpec(model);
  const result = await sandbox.execute({ inputs: [other, source], code: 'print(1)' }, {
    step: 2, round: 0, callId: 'derive', archive, priorRead: Promise.resolve(),
    effectLedger: { runEffect: async () => JSON.stringify({
      ok: true, text: '1'.repeat(length), artifacts: [{ name: 'plot.png', value: 'image', mediaType: 'image/png' }],
    }) },
  });
  if (typeof result === 'string' || 'kind' in result) throw new Error('Expected sandbox result');
  const { handle, artifacts } = JSON.parse(result.content);
  const { run, execute } = await exhaustSandbox(archive, source);
  for (const ref of [handle, artifacts[0].handle]) {
    expect(new Set(archive.handle(ref)?.sourceIds)).toEqual(new Set(['factA', 'factB']));
    expect(JSON.parse((await run(ref)).content)).toMatchObject({ recovery_exhausted: true });
  }
  await run(other);
  expect(execute).toHaveBeenCalledTimes(3);
});

it.each([{ lens: 'trajectory' }, { scope: 'submission_only' }, { scope: 'directory' }])(
  'reopening attemptA as %j cannot renew its sandbox repair', async projection => {
    const archive = createToolResultArchive();
    const raw = archive.store('res', 1, 'raw', undefined, ['attemptA']);
    const { run, execute } = await exhaustSandbox(archive, raw);
    const specs = learningSpecs(() => ({ ok: true, id: 'attemptA', rev: 1, ...projection }));
    const open = specs.find(tool => tool.name === 'open_learning')!;
    const opened = await open.execute({ refs: 'alias' }, {
      step: 2, round: 0, callId: 'reopen', archive, priorRead: Promise.resolve(),
    });
    if (typeof opened === 'string' || 'kind' in opened) throw new Error('Expected learning result');
    const { handle } = JSON.parse(opened.content);
    expect(archive.handle(handle)?.sourceIds).toEqual(['attemptA']);
    expect(JSON.parse((await run(handle)).content)).toMatchObject({ recovery_exhausted: true });
    expect(execute).toHaveBeenCalledTimes(2);
  },
);

it('MAN-632 checks native and proxy calls against the same grant and restored repair budget', async () => {
  const refs: string[] = [];
  const learning = learningSpecs(args => ({ sourceRef: { fact: { id: args.refs === 'b' ? 'second' : 'first' } } }));
  const sandbox = learning.find(t => t.name === 'run_sandbox')!;
  const authorized = learning.find(t => t.name === 'open_learning')!;
  const marker = 'private-schema-marker';
  const open: ToolSpec = {
    ...authorized, name: 'lookup', discoverable: true, parameters: { ...authorized.parameters, title: marker },
  };
  const ask: ToolSpec = {
    ...open, name: 'ask', discoverable: false, access: 'serial', parameters: {},
    execute: async () => ({ kind: 'suspended', interaction: {} }),
  };
  let revoked = false;
  const spec: AgentSpec<null, string> = {
    id: 'repairs', toolCallBudget: 20, doomLoop: false, finalize: state => state.lastText,
    buildInitialMessages: () => [{ role: 'user', content: 'test' }],
    tools: () => new ToolRegistry({
      toolSurface: { kind: 'progressive', archive: true },
      specs: [ask, sandbox, { ...authorized, name: 'other', discoverable: true }, ...(revoked ? [] : [open])],
    }),
  };
  let snapshot: unknown;
  let round = 0;
  const charged: number[] = [];
  const before = vi.fn();
  const outcomes: string[] = [];
  const calc = (id: string, index: number, proxy = false) => {
    const args = { inputs: [refs[index]], code: 'print(' + id + ')' };
    return proxy ? call(id, 'call_discovered_tool', { tool: 'run_sandbox', arguments: args })
      : call(id, 'run_sandbox', args);
  };
  const options: SuspendableOptions = {
    provider: { model, baseUrl: 'https://example.test/v1' }, turnId: 'targets',
    checkpointStore: {
      sessionId: 'one', begin: async () => {}, abandon: async () => false, finish: async () => {},
      async save(_, data) { snapshot = JSON.parse(JSON.stringify(data)); },
      take: async () => ({ kind: 'resumed', pending: snapshot }),
    },
    hooks: {
      beforeToolCall: before,
      afterToolCall({ name, result }) {
        if (name === 'lookup' && !result.isError) refs.push(JSON.parse(result.content).handle);
        if (name === 'run_sandbox') outcomes.push(JSON.parse(result.content).code ?? 'ok');
      },
    },
    effectLedger: { async runEffect(req, invoke) {
      if (req.provider !== 'tool:run_sandbox') return invoke('request');
      charged.push(req.index);
      return JSON.stringify(charged.length === 4 ? { ok: true, text: 'verified', artifacts: [] }
        : { ok: false, code: 'execution_failed', field: 'code', message: String(req.index) });
    } },
    transport: async (_, body) => {
      const names = JSON.parse(body).tools.map((t: { function: { name: string } }) => t.function.name);
      expect(names.filter((n: string) => n === 'lookup')).toHaveLength(round === 1 || round === 2 ? 1 : 0);
      const find = (id: string) => call(id, 'find_tools', { query: 'lookup' });
      if (round === 0 || revoked) expect(body).not.toContain(marker);
      if (round++ === 0) return { model, toolCalls: [call('guess', 'lookup', { refs: 'x' }), find('f'), find('g')] };
      if (round === 2) return { model, toolCalls: [
        call('bad', 'lookup'), call('one', 'lookup', { refs: 'a' }),
        call('two', 'call_discovered_tool', { tool: 'lookup', arguments: { refs: 'b' } }),
        call('alias', 'lookup', { refs: 'alias' }),
      ] };
      if (round === 3) return { model, toolCalls: [
        calc('1', 0), call('pause', 'ask'), calc('2', 2, true), calc('3', 0),
        call('mixed', 'run_sandbox', { inputs: [refs[1], refs[0]], code: 'print(0)' }),
        calc('4', 1), calc('5', 1, true), call('denied', 'lookup', { refs: 'c' }),
        call('read', 'open_tool_result', { handle: refs[1] }),
      ] };
      return { model, content: 'done' };
    },
  };
  const first = await runAgent(spec, null, options);
  if (first.kind !== 'suspended') throw new Error('Expected pause');
  expect(charged).toHaveLength(1);
  revoked = true;
  const resumed = await resumeAgent(first.checkpoint, { ok: true }, spec, null, options);
  if (resumed.kind !== 'done') throw new Error('Expected completion');
  expect(refs).toHaveLength(3);
  expect(charged).toHaveLength(4);
  expect(before.mock.calls.filter(([c]) => c.name === 'run_sandbox')).toHaveLength(4);
  expect(outcomes).toEqual([
    'invalid_args', 'invalid_args', 'limit_exceeded', 'limit_exceeded', 'invalid_args', 'ok',
  ]);
  expect(resumed.result.state.activeDiscoveredTools).toEqual([]);
  const trace = resumed.result.state.roundTelemetry!.flatMap(r => r.toolCalls);
  expect(trace.at(-2)?.errorCode).toBe('tool_unavailable');
  expect(trace.at(-1)?.status).toBe('done');
});
