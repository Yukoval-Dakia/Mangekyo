import { expect, it, vi } from 'vitest';
import { createAgentCheckpointStore, ensureAgentCheckpoints, learnerId } from '@mangekyo/kernel/host-api';
import { independentPgConnection, testDatabaseUrl, withLearnerDatabase } from '../../kernel/test/learner-database.ts';
import { parseSkillMarkdown } from '@mangekyo/contracts/skill-spec';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import {
  abandonAgent, resumeAgent, runAgent, SkillRegistry, ToolRegistry, type AgentSpec, type ToolSpec,
} from './index.ts';

const learner = learnerId('01M7WXCJFCDRQA3J4WW4HKBB2W');
const provider = { baseUrl: 'https://example.test/v1', model: 'gpt-4o' };
const call = (id: string, name: string, args = {}) => ({
  id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) },
});
const answer = { content: JSON.stringify({ ok: true, data: { choice: 2 } }) };
const ask = {
  name: 'ask', description: 'ask', parameters: { type: 'object' }, label: 'Ask', access: 'serial' as const,
  execute: async () => ({ kind: 'suspended' as const, interaction: { choices: [1, 2] }, checkpoint: { version: 1 } }),
};
const spec: AgentSpec<null, string> = {
  id: 'test', buildInitialMessages: () => [{ role: 'user', content: 'first' }],
  tools: () => new ToolRegistry({ specs: [ask] }), finalize: state => state.lastText,
};

it.skipIf(!testDatabaseUrl)('bounds independent reads before ask and commits them once in order', async () => {
  await withLearnerDatabase(learner, async db => {
    await ensureAgentCheckpoints(db);
    const store = () => createAgentCheckpointStore(db, learner, 'bounded');
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fourth = Promise.withResolvers<void>();
    const started: string[] = [];
    const read: ToolSpec = {
      ...ask, name: 'lookup', access: 'read', independentRead: true,
      async execute(_, ctx) {
        started.push(ctx.callId);
        if (started.length === 4) ready.resolve();
        await release.promise;
        if (ctx.callId === '1') await fourth.promise;
        if (ctx.callId === '4') fourth.resolve();
        return ctx.callId;
      },
    };
    const write = vi.fn(async () => 'saved');
    const agent = {
      ...spec, doomLoop: false as const,
      tools: () => new ToolRegistry({ specs: [read, ask, { ...ask, name: 'write', execute: write }] }),
    };
    const ids = ['1', '2', '3', '4', '5'];
    const batch = [...ids.map(id => call(id, 'lookup')), call('a', 'ask'), call('w', 'write')];
    let round = 0;
    const transport = vi.fn(async () => round++ === 0
      ? { model: provider.model, toolCalls: batch } : { model: provider.model, content: 'done' });
    const options = { provider, transport, turnId: 'ordered', checkpointStore: store() };
    const pending = runAgent(agent, null, options);
    await ready.promise;
    expect(started).toEqual(ids.slice(0, 4));
    release.resolve();
    const paused = await pending;
    if (paused.kind !== 'suspended') throw new Error('Expected ask');
    expect(write).not.toHaveBeenCalled();
    const done = await resumeAgent(paused.checkpoint, answer, agent, null, { ...options, checkpointStore: store() });
    if (done.kind !== 'done') throw new Error('Expected completion');
    const tools = done.result.state.messages.filter(m => m.role === 'tool');
    expect(tools.map(m => m.content)).toEqual([...ids, answer.content, 'saved']);
    const telemetry = done.result.state.roundTelemetry?.[0]?.toolCalls;
    expect(telemetry?.map(t => t.id)).toEqual(batch.map(c => '0:' + c.id));
    await runAgent(agent, null, options);
    expect(started).toEqual(ids);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledOnce();
    const controller = new AbortController();
    const cancel = { ...read, execute: async () => {
      controller.abort();
      return 'stop';
    } };
    const toolsForAbort = () => agent.tools().register(cancel);
    await expect(runAgent({ ...agent, tools: toolsForAbort }, null, {
      ...options, signal: controller.signal, turnId: 'cancel',
      transport: async () => ({ model: provider.model, toolCalls: [batch[0]!, batch.at(-1)!] }),
    })).rejects.toMatchObject({ code: 'aborted' });
    expect(controller.signal.aborted).toBe(true);
    expect(write).toHaveBeenCalledOnce();
  });
});

it.skipIf(!testDatabaseUrl)('resumes across PG pools once, in order, preserving skills, usage and the suspension cap', async () => {
  await withLearnerDatabase(learner, async db => {
    const first = await independentPgConnection(db);
    await Promise.all([ensureAgentCheckpoints(first), ensureAgentCheckpoints(db)]);
    const write = vi.fn(async () => 'written');
    const skill = new SkillRegistry();
    skill.registerDocument(parseSkillMarkdown('---\nname: proof\ndescription: Check a proof\n---\nCheck.', 'proof'));
    const request = vi.fn(ask.execute);
    const agent: AgentSpec<null, string> = {
      ...spec, skills: skill,
      tools: () => new ToolRegistry({ specs: [{ ...ask, execute: request }, { ...ask, name: 'write', execute: write }] }),
    };
    let rounds = 0;
    const transport: CompletionTransport = async (_, body) => {
      if (++rounds === 1) return {
        model: provider.model, usage: { prompt_tokens: 17, completion_tokens: 3 },
        toolCalls: [
          call('s', 'read_skill', { name: 'proof' }), call('a', 'ask'), call('w', 'write'), call('b', 'ask'), call('c', 'ask'),
        ],
      };
      const tools = JSON.parse(body).messages.filter((m: { role: string }) => m.role === 'tool');
      expect(tools.map((m: { tool_call_id: string }) => m.tool_call_id)).toEqual(['s', 'a', 'w', 'b', 'c']);
      expect(tools[1].content).toBe(answer.content);
      expect(tools[3].content).toBe(answer.content);
      expect(JSON.parse(tools[4].content)).toMatchObject({ ok: false, code: 'limit_exceeded' });
      return { model: provider.model, content: 'done' };
    };
    const start = await runAgent(agent, null, {
      provider, transport, turnId: 'original', checkpointStore: createAgentCheckpointStore(first, learner, 'session'),
    }).finally(() => first.close());
    expect(start).toMatchObject({ kind: 'suspended', interaction: { choices: [1, 2] } });
    if (start.kind !== 'suspended') throw new Error('Expected suspension');
    expect(write).not.toHaveBeenCalled();
    const checkpointStore = createAgentCheckpointStore(db, learner, 'session');
    expect(await checkpointStore.status('original')).toBe('suspended');
    const options = { provider, transport, checkpointStore };
    const replies = await Promise.allSettled([1, 2].map(() => resumeAgent(start.checkpoint, answer, agent, null, options)));
    const resumed = replies.find(r => r.status === 'fulfilled')?.value;
    expect(replies.filter(r => r.status === 'rejected')).toHaveLength(1);
    if (resumed?.kind !== 'suspended') throw new Error('Expected second suspension');
    const final = await resumeAgent(resumed.checkpoint, { ok: true, data: { choice: 2 } }, agent, null, options);
    expect(final).toMatchObject({
      kind: 'done', result: {
        output: 'done', usage: { inputTokens: 17, outputTokens: 3 },
        state: { turnId: 'original', activatedSkills: ['proof'], toolCallCount: 5, round: 1 },
      },
    });
    expect(rounds).toBe(2);
    expect(write).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledTimes(3);
  });
});

it.skipIf(!testDatabaseUrl)('abandons explicitly and automatically on a new turn, scoped to the session', async () => {
  await withLearnerDatabase(learner, async db => {
    await ensureAgentCheckpoints(db);
    const checkpointStore = createAgentCheckpointStore(db, learner, 'chat');
    const transport: CompletionTransport = async () => ({ model: provider.model, toolCalls: [call('a', 'ask')] });
    const options = { provider, transport, checkpointStore };
    const start = await runAgent(spec, null, { ...options, turnId: 'old' });
    if (start.kind !== 'suspended') throw new Error('Expected suspension');
    expect(await abandonAgent(createAgentCheckpointStore(db, learner, 'other'), 'old')).toBe(false);
    const next = await runAgent(spec, null, { ...options, turnId: 'new' });
    expect(next.kind).toBe('suspended');
    expect(await checkpointStore.status('old')).toBe('abandoned');
    await expect(resumeAgent(start.checkpoint, answer, spec, null, options)).rejects.toMatchObject({ code: 'invalid_input' });
    expect(await abandonAgent(checkpointStore, 'old')).toBe(false);
    expect(await abandonAgent(checkpointStore, 'new')).toBe(true);
    expect(await checkpointStore.status('new')).toBe('abandoned');
    const done = await runAgent(spec, null, {
      ...options, maxSuspensions: 0,
      transport: async (_, body) => JSON.parse(body).messages.length === 1
        ? { model: provider.model, toolCalls: [call('q', 'ask')] } : { model: provider.model, content: 'ok' },
    });
    expect(done).toMatchObject({ kind: 'done', result: { output: 'ok' } });
  });
});

it.skipIf(!testDatabaseUrl)('preserves a custom turn limit and archive across model rounds and a changed process clock', async () => {
  await withLearnerDatabase(learner, async db => {
    await ensureAgentCheckpoints(db);
    const checkpointStore = createAgentCheckpointStore(db, learner, 'long-pause');
    let now = 0, calls = 0;
    const transport: CompletionTransport = async (_, body) => {
      const messages = JSON.parse(body).messages;
      if (++calls === 1) return { model: provider.model, toolCalls: [call('file', 'file'), call('first', 'ask')] };
      if (calls === 2) {
        expect(messages.at(-1)).toMatchObject({ tool_call_id: 'first', content: answer.content });
        return { model: provider.model, toolCalls: [call('second', 'ask')] };
      }
      expect(JSON.parse(messages.at(-1).content)).toMatchObject({ ok: false, code: 'limit_exceeded' });
      return { model: provider.model, content: 'complete' };
    };
    const agent: AgentSpec<null, string> = {
      ...spec,
      tools: () => new ToolRegistry({ specs: [ask, {
        ...ask, name: 'file', execute: async (_, ctx) => ctx.archive.publish('file', ctx.step, 'x'.repeat(10_000)),
      }] }),
    };
    const options = { provider, transport, checkpointStore, now: () => now, turnTimeoutMs: 60_000 };
    const start = await runAgent(agent, null, { ...options, maxSuspensions: 1 });
    if (start.kind !== 'suspended') throw new Error('Expected suspension');
    now += 86_400_000;
    const ledgerProviders: string[] = [];
    const result = await resumeAgent(start.checkpoint, answer, agent, null, {
      ...options,
      effectLedger: {
        runEffect: async (step, invoke) => {
          ledgerProviders.push(step.provider);
          return invoke(`eff-${ledgerProviders.length}`);
        },
      },
    });
    if (result.kind !== 'done') throw new Error('Suspension cap was reset');
    expect(ledgerProviders).toContain('turn:steer');
    expect(Object.values(result.result.state.archivedResults ?? {})[0]?.value).toBe('x'.repeat(10_000));
    expect(result.result.output).toBe('complete');
    expect(calls).toBe(3);
  });
});

it.skipIf(!testDatabaseUrl)('reenters after a worker exits during begin, suspension or claim without reviving old turns', async () => {
  await withLearnerDatabase(learner, async db => {
    await ensureAgentCheckpoints(db);
    const store = createAgentCheckpointStore(db, learner, 'retry');
    const identity = { agentId: spec.id, turnId: 'original' };
    await store.begin(identity);
    let calls = 0;
    const transport: CompletionTransport = async (_, body) => {
      if (++calls === 1) return { model: provider.model, toolCalls: [call('a', 'ask')] };
      expect(JSON.parse(body).messages.at(-1)).toMatchObject({ tool_call_id: 'a', content: answer.content });
      return { model: provider.model, content: 'done' };
    };
    const options = { provider, transport, checkpointStore: createAgentCheckpointStore(db, learner, 'retry'), turnId: identity.turnId };
    const start = await runAgent(spec, null, options);
    if (start.kind !== 'suspended') throw new Error('Expected suspension');
    expect(await runAgent(spec, null, options)).toEqual(start);
    expect(calls).toBe(1);
    await store.take(start.checkpoint, answer);
    expect(await runAgent(spec, null, options)).toMatchObject({ kind: 'done', result: { output: 'done' } });
    expect(calls).toBe(2);
    expect(await store.status(identity.turnId)).toBe('completed');
    expect(await runAgent(spec, null, options)).toMatchObject({ kind: 'done', result: { output: 'done' } });
    expect(await resumeAgent(start.checkpoint, answer, spec, null, options)).toMatchObject({ kind: 'done', result: { output: 'done' } });
    expect(calls).toBe(2);
    await expect(
      resumeAgent(start.checkpoint, { content: JSON.stringify({ ok: true, data: { choice: 9 } }) }, spec, null, options),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await store.begin({ ...identity, turnId: 'old' });
    await store.begin({ ...identity, turnId: 'new' });
    await expect(store.begin({ ...identity, turnId: 'old' })).rejects.toThrow('superseded');
    expect(await store.status('new')).toBe('active');
    expect(await store.status(identity.turnId)).toBe('completed');
  });
});
