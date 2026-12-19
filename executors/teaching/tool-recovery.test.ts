import { expect, it, vi } from 'vitest';
import {
  createRecoveryGuard, createToolResultArchive, resumeAgent, runAgent, ToolRegistry,
  type AgentSpec, type SuspendableOptions, type ToolSpec,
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

it('MAN-632 checks native and proxy calls against the same grant and restored repair budget', async () => {
  const model = 'gpt-4o';
  const refs: string[] = [];
  const learning = buildLearningToolSpecs({
    definitions: learningHostDefinitions(false, []), writes: () => [], writeKeys: () => [],
    preparePython: async () => ({ ok: true, values: [] }), authorizeHandles: async () => ({ ok: true }),
    async execute(_, args) {
      const id = args.refs === 'b' ? 'second' : 'first';
      return { ok: true, data: { items: [{ sourceRef: { fact: { id } } }] } };
    },
  }, model);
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
