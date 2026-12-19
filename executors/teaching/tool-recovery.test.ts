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

function failingSandbox(archive: ToolResultArchive) {
  const registry = new ToolRegistry({ specs: [sandboxSpec()] });
  const guard = createRecoveryGuard(registry, undefined, undefined, archive);
  const execute = vi.fn(async () => ({ content: JSON.stringify({ ok: false, code: 'invalid_args' }) }));
  const run = (...inputs: string[]) => guard.run('run_sandbox', { inputs }, execute);
  return { run, execute };
}

async function exhaustSandbox(archive: ToolResultArchive, source: string) {
  const { run, execute } = failingSandbox(archive);
  await run(source);
  await run(source);
  expect(execute).toHaveBeenCalledTimes(2);
  return { run, execute };
}

it('charges a fresh input even when another input uses up its retry in the same failure', async () => {
  const archive = createToolResultArchive();
  const a = archive.store('res', 1, 'a', undefined, ['factA']);
  const b = archive.store('res', 2, 'b', undefined, ['factB']);
  const { run, execute } = failingSandbox(archive);
  await run(a);
  expect(JSON.parse((await run(a, b)).content)).toMatchObject({ code: 'invalid_args', recovery_exhausted: true });
  expect(JSON.parse((await run(b)).content)).toMatchObject({ code: 'invalid_args', recovery_exhausted: true });
  expect(JSON.parse((await run(b)).content)).toMatchObject({ code: 'limit_exceeded', recovery_exhausted: true });
  expect(execute).toHaveBeenCalledTimes(3);
});

it('allows calculation chains after repair but never grants a second repair, even after restore', async () => {
  const archive = createToolResultArchive();
  const source = archive.store('res', 0, 'raw', undefined, ['factA']);
  const sandbox = sandboxSpec(model);
  const registry = new ToolRegistry({ specs: [sandbox] });
  let guard = createRecoveryGuard(registry, undefined, undefined, archive);
  const runEffect = vi.fn(async ({ index }: { index: number }) => JSON.stringify(index === 2 || index === 3
    ? { ok: true, text: String(index), artifacts: [] }
    : { ok: false, code: 'execution_failed', field: 'code', message: 'invalid expression' }));
  async function calculate(step: number, input: string) {
    const args = { inputs: [input], code: 'print(1)' };
    const result = await guard.run(sandbox.name, args, async () => {
      const output = await sandbox.execute(args, {
        step, round: 0, callId: String(step), archive, priorRead: Promise.resolve(), effectLedger: { runEffect },
      });
      if (typeof output === 'string' || 'kind' in output) throw new Error('Expected sandbox result');
      return output;
    });
    return JSON.parse(result.content);
  }
  expect(await calculate(1, source)).toMatchObject({ code: 'invalid_args', next: expect.anything() });
  const repaired = await calculate(2, source);
  expect(repaired.ok).toBe(true);
  expect(archive.handle(repaired.handle)?.sourceIds).toEqual(['factA']);
  const chained = await calculate(3, repaired.handle);
  expect(chained.ok).toBe(true);
  guard = createRecoveryGuard(registry, guard.snapshot(), undefined, archive);
  const failed = await calculate(4, chained.handle);
  expect(failed).toMatchObject({ code: 'invalid_args', recovery_exhausted: true });
  expect(failed).not.toHaveProperty('next');
  expect(await calculate(5, source)).toMatchObject({ code: 'limit_exceeded', recovery_exhausted: true });
  expect(runEffect).toHaveBeenCalledTimes(4);
});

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

it('shares raw repair limits with attempts and corrections opened through other trajectory roots', async () => {
  const archive = createToolResultArchive();
  const conceptId = 'addition';
  const attempt = {
    id: 'attemptA', rev: 1, conceptId, at: '2026-01-01T00:00:00Z', paper: 'Arithmetic', ordinal: 1,
    itemId: 'q1', question: '2 + 3', answer: '4', sourceLabel: '交卷时的反馈', citation: '[[cite:attemptA]]',
    outcome: 'incorrect', verdictLabel: '判错', independent: true, help: 'independent',
  };
  const correction = {
    ...attempt, id: 'correctionA', correctionOf: attempt.id, at: '2026-01-02T00:00:00Z', answer: '5',
    sourceLabel: '本人订正记录', citation: '[[cite:correctionA]]', outcome: 'correct', verdictLabel: '判对',
    independent: false, help: 'solution_seen',
  };
  const specs = learningSpecs(({ refs, lens }) => {
    const root = { ok: true, id: refs, rev: 1, lens };
    if (lens === 'raw') return { ...root, kind: 'attempt', scope: 'submission_only', answer: attempt.answer };
    return {
      ...root, asOf: '2026-01-03T00:00:00Z', topics: [{ id: conceptId, title: 'Addition', limited: true }],
      observations: refs === conceptId ? [attempt] : refs === 'attemptB' ? [correction] : [attempt, correction],
    };
  });
  const open = specs.find(tool => tool.name === 'open_learning')!;
  async function read(step: number, args: Record<string, unknown>) {
    const output = await open.execute(args, {
      step, round: 0, callId: String(step), archive, priorRead: Promise.resolve(),
    });
    if (typeof output === 'string' || 'kind' in output) throw new Error('Expected learning result');
    return JSON.parse(output.content).handle;
  }
  const raw = await read(1, { refs: attempt.id, lens: 'raw', part: { number: 1, field: 'answer' } });
  const { run, execute } = await exhaustSandbox(archive, raw);
  for (const refs of [conceptId, 'attemptB', attempt.id]) {
    const handle = await read(2, { refs, lens: 'trajectory', part: 'mixed' });
    const ids = new Set([refs, attempt.id]);
    if (refs !== conceptId) ids.add(correction.id);
    expect(archive.handle(handle)?.sourceIds?.toSorted()).toEqual([...ids].sort());
    expect(JSON.parse((await run(handle)).content)).toMatchObject({ code: 'limit_exceeded', recovery_exhausted: true });
  }
  expect(execute).toHaveBeenCalledTimes(2);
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
