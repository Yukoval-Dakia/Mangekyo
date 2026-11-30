import assert from 'node:assert/strict';
import { classifyMutationToolError, createToolError } from '../../../../kernel/src/bus.ts';
import type { BusHandleId, BusRef, ToolError, ToolErrorCode } from '../../../../kernel/src/pipeline-contracts.ts';
import { factId, type JsonObject, type Revision } from '../../../../kernel/src/declarations/index.ts';
import { parseLearningReference } from '../../../../modules/activity/source-values.ts';
import { pickOpenLearningBatchFailure, findUnopenedTextbookLink } from '../../../../modules/content/workspace-slice.ts';
import { estimateScoutTokens } from '../../../../modules/companion/scout-snapshot.ts';
import { executeToolBatch, runUnifiedAgentLoop } from '../../agent-loop.ts';
import { adaptWorkspaceResult, formatLearningResult } from '../../learning-tools.ts';
import { parseOpenLearningArgs } from '../../workspace-tools.ts';
import { learningRecovery } from '../../learning-turn.ts';
import type { GoldenScenario } from '../../golden-regression.ts';
import { command, following, ref, withGoldenBus } from './bus.ts';
import { tokenBaseline } from './token-baseline.ts';

type Context = Parameters<Parameters<typeof withGoldenBus>[0]>[0];
type Call = ToolError['next'];
const target = ref(1), missing = ref(2), privateRef = ref(3), large = ref(4);
const open = (ids: readonly string[]): Call => ({ tool: 'open_learning', args: { refs: ids } });
const staleRef = JSON.stringify({ v: 1, fact: { id: target, rev: 1, type: 'note.entry' }, anchor: { kind: 'whole' } });
const search: Call = { tool: 'search_learning', args: { query: 'authorized' } };
const save = (args: JsonObject): Call => ({ tool: 'save_page', args });
const edit = (id = target, rev = 1) => save({ id, rev, text: 'edit' });

function host({ bus }: Context) {
  const opened = new Map<string, { id: string; rev: number; type: string }>();
  return async ({ tool, args }: Call, step: number) => {
    if (tool === 'search_learning') {
      const result = await bus.query({ types: ['note.entry'], textQuery: String(args.query) });
      return { ok: true as const, candidates: result.witnesses.map(witness => witness.id) };
    }
    if (tool === 'open_learning') {
      const parsed = parseOpenLearningArgs(args);
      if ('ok' in parsed) return adaptWorkspaceResult(JSON.stringify(parsed), 'open_learning');
      const refs: BusRef[] = parsed.refs.map(raw => {
        const source = parseLearningReference(raw);
        if (!source) throw new Error('Invalid golden source ref');
        return typeof source === 'string' ? following(factId(source))
          : { ...following(factId(source.fact.id)), rev: source.fact.rev as Revision, type: source.fact.type };
      });
      const items = [];
      for (const reference of refs) {
        try {
          const result = await bus.resolve([reference], 'full', { materializeThresholdBytes: 2048 });
          for (const witness of result.witnesses) opened.set(witness.id, witness);
          items.push({ ok: true as const, ...result });
        } catch (error) {
          items.push(classifyMutationToolError(error, reference.rev ? open([reference.id]) : search));
        }
      }
      const code = pickOpenLearningBatchFailure(items);
      if (items.length === 1 && items[0]?.ok === false) return items[0];
      return adaptWorkspaceResult(JSON.stringify({ ok: !code, code, items }), 'open_learning');
    }
    if (tool !== 'save_page') throw new Error(`Unexpected recovery tool ${tool}`);
    const evidence = typeof args.evidence === 'string' ? findUnopenedTextbookLink([args.evidence], opened) : null;
    if (evidence) return createToolError('evidence_not_opened', '先打开依据。', open([evidence]));
    return bus.mutateSafe!({
      id: command(30 + step), type: typeof args.rev === 'number' ? 'note.correct' : 'note.record', input: args,
      ...(typeof args.rev === 'number' && { targetId: target === args.id ? target : factId(String(args.id)), expectedRev: args.rev as Revision }),
    }, typeof args.rev === 'number' && args.id === target ? open([target]) : search);
  };
}

const failures = [
  ['invalid_args', save({ id: missing, text: 7 }), search],
  ['not_found', edit(missing), search],
  ['access_revoked', edit(privateRef), search],
  ['basis_stale', open([staleRef]), open([target])],
  ['version_conflict', edit(), open([target])],
  ['evidence_not_opened', save({ id: missing, text: 'linked', evidence: target }), open([target])],
  ['limit_exceeded', open(Array(9).fill(target)), open(Array(8).fill(target))],
] as const satisfies readonly (readonly [ToolErrorCode, Call, Call])[];

function assertError(result: unknown, code: ToolErrorCode, next: Call) {
  assert.partialDeepStrictEqual(result, { ok: false, code, next });
  const error = result as ToolError;
  assert.ok([...error.message].length > 0);
  assert.ok([...error.message].length <= 60);
  if (code === 'not_found') assert.partialDeepStrictEqual(error, { candidates: [] });
  return error;
}

function recoveryCase(code: ToolErrorCode, initial: Call, next: Call): GoldenScenario {
  return {
    name: code, group: 'tool', repairs: true,
    async run() {
      let tokens = 0;
      await withGoldenBus(async context => {
        await context.write(10, 'note.record', { id: target, text: 'authorized first' });
        await context.write(11, 'note.correct', { id: target, text: 'authorized current', rev: 1 });
        await context.write(12, 'note.record', { id: privateRef, text: 'private excluded' });
        const execute = host(context);
        const recovery = learningRecovery();
        const sequence: Call[] = [];
        let replay: Call | undefined;
        const roundResult = await runUnifiedAgentLoop({
          maxRounds: 2,
          prepareRound: round => round,
          transformContext: () => replay,
          streamModel: async (round, _, received) => round === 0 ? initial : received!,
          async executeToolBatch(round, _, call) {
            let payload: unknown;
            const message = await recovery.run({
              id: String(round), type: 'function', function: { name: call.tool, arguments: JSON.stringify(call.args) },
            }, async () => {
              sequence.push(call);
              payload = await execute(call, round);
              return { content: JSON.stringify(payload), summary: call.tool };
            });
            tokens += estimateScoutTokens(message.content);
            if (round === 1) {
              const projection = { items: [{ text: 'authorized current' }] };
              assert.partialDeepStrictEqual(payload, next.tool === 'search_learning'
                ? { ok: true, candidates: [target] }
                : { ok: true, data: { items: (next.args.refs as string[]).map(() => projection) } });
              assert.ok(!message.content.includes('private excluded'));
              return { done: true, value: payload };
            }
            replay = assertError(JSON.parse(message.content), code, next).next;
            return { done: false };
          },
          finishTurn: result => result,
        });
        assert.notEqual(roundResult, undefined);
        assert.deepEqual(sequence, [initial, next]);
        assert.deepEqual((await context.bus.resolve([following(target)], 'full')).items, [{ text: 'authorized current' }]);
      });
      return { healed: true, tokens: { toolResponses: { actual: tokens, baseline: tokenBaseline(code) } } };
    },
  };
}

const tool = (name: string, run: (context: Context) => Promise<number>): GoldenScenario => ({
  name, group: 'tool',
  async run() {
    let actual = 0;
    await withGoldenBus(async context => {
      await context.write(10, 'note.record', { id: target, text: 'authorized' });
      actual = await run(context);
    });
    return { tokens: { toolResponses: { actual, baseline: tokenBaseline(name) } } };
  },
});

export const toolScenarios = [
  ...failures.map(([code, call, next]) => recoveryCase(code, call, next)),
  tool('mixed batch returns warnings', async context => {
    const execute = host(context);
    const mixed = await execute(open([target, missing]), 0);
    assert.partialDeepStrictEqual(mixed, { ok: true, data: { items: [{ ok: true, items: [{ text: 'authorized' }] }, { ok: false }] },
      warnings: [{ ok: false, code: 'not_found', candidates: [] }] });
    if (!mixed.ok || !('warnings' in mixed) || !mixed.warnings?.length) throw new Error('Missing batch warnings');
    const warning = assertError(mixed.warnings[0], 'not_found', { tool: 'search_learning', args: {} });
    assert.partialDeepStrictEqual(await execute(warning.next, 1), { ok: true });
    return estimateScoutTokens(JSON.stringify(mixed));
  }),
  tool('large result handle round-trip', async ({ bus, write }) => {
    const text = '分数'.repeat(500);
    await write(11, 'note.record', { id: large, text });
    const result = await bus.resolve([following(large)], 'full', { materializeThresholdBytes: 2048 });
    assert.deepEqual(result.items, []);
    assert.equal((Object.keys(result.handles ?? {})).length, 1);
    const handle = Object.keys(result.handles!)[0] as BusHandleId;
    assert.match(handle, /^@res_/);
    const restored = await bus.openHandle!(handle);
    assert.ok(restored && restored.bytes > 2048);
    assert.deepEqual(JSON.parse(restored!.content), { text });
    await write(12, 'note.correct', { id: large, rev: 1, text: 'revised' });
    assert.equal(await bus.openHandle!(handle), undefined);
    return estimateScoutTokens(JSON.stringify(result));
  }),
  tool('parallel reads and ordered same-ref writes', async ({ bus }) => {
    const calls = ['read-a', 'read-b', 'write-a', 'write-b'];
    const started: string[] = [], appended: string[] = [];
    let reading = 0, peak = 0, writing = false;
    const result = await runUnifiedAgentLoop({
      maxRounds: 1, prepareRound: () => calls, transformContext: () => null, streamModel: async (_, prepared) => prepared,
      async executeToolBatch(_, __, reply) {
        await executeToolBatch(reply, {
          access: call => call.startsWith('read') ? 'read' : [target],
          async execute(call, i) {
            started.push(call);
            if (i < 2) {
              peak = Math.max(peak, ++reading);
              await new Promise<void>(resolve => setImmediate(resolve));
              await bus.resolve([following(target)], 'full');
              reading--;
            } else {
              assert.equal(reading, 0);
              assert.equal(writing, false);
              writing = true;
              await new Promise<void>(resolve => setImmediate(resolve));
              const outcome = await bus.mutateSafe!({ id: command(40 + i), type: 'note.correct',
                input: { id: target, rev: 1, text: call } });
              assert.partialDeepStrictEqual(outcome, { ok: true, autonomy: 'yellow' });
              writing = false;
            }
            return call;
          },
          append: (_, value) => appended.push(value),
        });
        return { done: true, value: appended };
      },
      finishTurn: outcome => outcome?.value,
    });
    assert.equal(peak, 2);
    assert.deepEqual(started, calls);
    assert.deepEqual(result, calls);
    return estimateScoutTokens(formatLearningResult({ ok: true, data: result }));
  }),
] satisfies readonly GoldenScenario[];
