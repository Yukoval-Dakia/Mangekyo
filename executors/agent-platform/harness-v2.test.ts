import { describe, expect, it, vi } from 'vitest';
import { createRecoveryGuard, runStructuredSkill, runAgent, runSubagent, ToolRegistry, validateToolSpecArgs } from './index.ts';

const provider = { baseUrl: 'https://api.example.com/v1', model: 'auto/deepseek-v4.1-flash' };

describe('ADR-0015 AgentHarness v2 & Standard SKILL.md', () => {
  it('projects variants without weakening validation, and grants a retry after the offered schema lookup', async () => {
    const variants = Array.from({ length: 32 }, (_, i) => ({
      type: 'object', required: ['kind', 'id'], additionalProperties: false,
      properties: { kind: { const: 'type' + i }, id: { type: 'string', minLength: 1 } },
    }));
    const parameters = { type: 'object', required: ['view'], properties: {
      view: { oneOf: variants }, caption: { type: 'string' }, zoom: { type: 'number', minimum: 1 },
    } };
    const execute = vi.fn(async () => JSON.stringify({ ok: true })).mockResolvedValueOnce(JSON.stringify({
      ok: false, code: 'invalid_args', next: { tool: 'find_tools', args: { query: 'show' } },
    }));
    const show = { name: 'show', label: 'show', description: 'show', access: 'serial' as const,
      parameters, execute, outlineVariants: { fields: ['caption'] } };
    const args = { view: { kind: 'type1', id: 'a' } };
    const examplesForDiscovery = { sample: args, broken: { view: { kind: 'type1' } } };
    const registry = new ToolRegistry({
      toolSurface: { kind: 'progressive', archive: true },
      specs: [{ ...show, examplesForDiscovery, maxCallsPerTurn: 2 }, { ...show, name: 'extra', discoverable: true }],
    });
    const projected = registry.definitions().find(d => d.function.name === 'show')!.function.parameters;
    expect(JSON.stringify(projected).length).toBeLessThan(JSON.stringify(parameters).length);
    expect(Object.keys(projected.properties as object)).toEqual(['view', 'caption']);
    expect(validateToolSpecArgs(registry.get('show')!, { ...args, zoom: -2 })?.isError).toBe(true);
    expect(validateToolSpecArgs(registry.get('show')!, { ...args, zoom: 2 })).toBeNull();
    expect(JSON.parse((await registry.findTools('show')).content).data).toMatchObject({ invoke: 'direct', parameters });
    expect(validateToolSpecArgs(registry.get('show')!, { view: { kind: 'type1' } })?.isError).toBe(true);
    const lookupExample = async (example: string, show = 0, name = 'show') =>
      JSON.parse((await registry.findTools(name, { show }, example)).content).data;
    expect(await lookupExample('sample')).toMatchObject({ invoke: 'direct', args });
    expect(await lookupExample('sample', 2)).toBeUndefined();
    expect(await lookupExample('sample', 0, 'sho')).toBeUndefined();
    expect(await lookupExample('broken')).toBeUndefined();
    expect(await lookupExample('toString')).toBeUndefined();
    const calls = [['show', args], ['find_tools', { query: 'show' }], ['show', args]] as const;
    let round = 0;
    await runAgent({
      id: 'recover-schema', maxRounds: 6, toolCallBudget: 5, tools: () => registry,
      buildInitialMessages: () => [{ role: 'user', content: '展示' }], finalize: s => s.lastText,
    }, null, {
      provider, useRecoveryGuard: true,
      transport: async (_ep, body) => {
        const tools = JSON.parse(body).tools.map((t: { function: { name: string } }) => t.function.name);
        expect(tools.includes('show')).toBe(round < calls.length);
        expect(tools).toContain('find_tools');
        const next = calls[round++];
        if (!next) return { model: provider.model, content: 'done' };
        const call = { name: next[0], arguments: JSON.stringify(next[1]) };
        return { model: provider.model, toolCalls: [{ id: String(round), type: 'function', function: call }] };
      },
    });
    expect(execute).toHaveBeenCalledTimes(2);
    const lookup = (calls?: Record<string, number>) => registry.findTools('show', calls).then(r => JSON.parse(r.content));
    expect((await lookup({ show: 2 })).data?.available).not.toBe(true);
    expect((await lookup()).data.available).toBe(true);
    registry.unregister('show');
    expect(await lookupExample('sample')).toBeUndefined();
  });
  it('shares one repair across empty and malformed completions and records both charges', async () => {
    const receipts: number[] = [];
    const outputs = ['', 'invalid', '{}'];
    await expect(runStructuredSkill({
      id: 'one-repair', retryOnEmpty: 1, autoRepairRounds: 1,
      buildPrompt: () => [{ role: 'user', content: 'request' }],
      parse: value => value,
    }, null, {
      provider, stream: false,
      onReceipt: receipt => receipts.push(receipt.usage.totalTokens!),
      transport: async () => ({
        model: provider.model, content: outputs.shift()!, usage: { prompt_tokens: 8, completion_tokens: 2 },
      }),
    })).rejects.toThrow();
    expect(receipts).toEqual([10, 10]);
    expect(outputs).toEqual(['{}']);
  });

  it('keeps read tools after an exhausted ask and accounts for every model round', async () => {
    const tool = { label: 'test', description: 'test', access: 'serial' as const, parameters: {} };
    const read = vi.fn(async () => '{"ok":true}');
    const ask = vi.fn(async () => '{"ok":false,"code":"invalid_args","field":"slots"}');
    const registry = new ToolRegistry({ specs: [
      { ...tool, name: 'ask_learner', maxCallsPerTurn: 2, execute: ask },
      { ...tool, name: 'read', execute: read },
    ] });
    let round = 0;
    const result = await runAgent({
      id: 'ask-cap', maxRounds: 6, toolCallBudget: 5, tools: () => registry,
      buildInitialMessages: () => [{ role: 'user', content: 'probe' }], finalize: s => s.lastText,
    }, null, {
      provider,
      transport: async (_ep, body) => {
        const names = JSON.parse(body).tools.map((t: { function: { name: string } }) => t.function.name);
        expect(names.includes('ask_learner')).toBe(round < 2);
        expect(names).toContain('read');
        const name = ['ask_learner', 'ask_learner', 'read'][round++];
        const usage = { prompt_tokens: 20, completion_tokens: 5, cache_total_input_tokens: 30 };
        if (!name) return { usage, content: 'done' };
        const call = { name, arguments: '{}' };
        return { usage, toolCalls: [{ id: String(round), type: 'function', function: call }] };
      },
    });
    expect(ask).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledOnce();
    expect(result.state).toMatchObject({ inputTokens: 80, outputTokens: 20, normalizedTotalInputTokens: 120 });
  });

  it('MAN-516 failed recovery consumes one offer, never blocks unrelated reads after resume', async () => {
    const failure = (tool?: string) => async () => ({
      content: JSON.stringify({ ok: false, ...(tool && { next: { tool, args: {} } }) }),
    });
    for (const next of [undefined, 'open']) {
      const guard = createRecoveryGuard();
      await guard.run('open', { id: 'a' }, failure('search'));
      await guard.run('search', { query: 'first' }, failure(next));
      const resumed = createRecoveryGuard(undefined, guard.snapshot());
      const read = vi.fn(async () => ({ content: '{"ok":true}' }));
      await resumed.run('open', { id: 'a' }, read);
      expect(read).not.toHaveBeenCalled();
      await resumed.run('search', { query: 'second' }, read);
      await resumed.run('open', { id: 'b' }, read);
      expect(read).toHaveBeenCalledTimes(2);
    }
  });
  it('MAN-566 scopes a repair by target and field across suspension, never retries a refused write', async () => {
    const guard = createRecoveryGuard();
    const fail = (field: string, message: string, code = 'invalid_args') => () =>
      Promise.resolve({ content: JSON.stringify({ ok: false, code, field, message, next: { tool: 'save', args: {} } }) });
    await guard.run('save', { id: 'a' }, fail('view.id', 'first'));
    await guard.run('save', { id: 'a' }, fail('view.parts[2].id', 'second'));
    const resumed = createRecoveryGuard(undefined, guard.snapshot());
    await resumed.run('save', { id: 'a', title: 'renamed' }, fail('view.parts[0].id', '另一种描述'));
    const invoke = vi.fn(async () => ({ content: '{"ok":true}' }));
    await resumed.run('save', { id: 'a' }, invoke);
    await resumed.run('save', { id: 'b' }, fail('id', 'denied', 'access_revoked'));
    await resumed.run('save', { id: 'b', notes: 'changed' }, invoke);
    expect(invoke).not.toHaveBeenCalled();
    await resumed.run('save', { id: 'd' }, fail('id', 'unconfirmed', 'execution_failed'));
    await resumed.run('save', { id: 'd' }, invoke);
    expect(invoke).not.toHaveBeenCalled();
    await resumed.run('read', { id: 'a' }, invoke);
    await resumed.run('save', { id: 'c' }, fail('id', 'invalid'));
    const retry = () => resumed.run('save', { id: 'c' }, invoke);
    await Promise.all([retry(), retry()]);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('validates tool args against JSON Schema, isolates tool exceptions, and trips Doom-Loop fuse', async () => {
    let execCount = 0;
    const tools = new ToolRegistry({
      specs: [
        {
          name: 'lookup',
          description: 'Lookup item',
          parameters: {
            type: 'object',
            properties: { id: { type: 'string', minLength: 2 }, mode: { type: 'string', enum: ['fast', 'full'] } },
            required: ['id'],
            additionalProperties: false,
          },
          access: 'read',
          label: '查询',
          async execute(args) {
            execCount += 1;
            if (args.id === 'boom') throw new Error('upstream socket reset');
            return JSON.stringify({ ok: true, id: args.id });
          },
        },
      ],
    });

    const toolMsgs: Array<Record<string, unknown>> = [];
    let round = 0;
    const res = await runAgent(
      {
        id: 'guard-test',
        maxRounds: 8,
        toolCallBudget: 10,
        buildInitialMessages: () => [{ role: 'user', content: '查记录' }],
        tools: () => tools,
        finalize: s => s.lastText,
      },
      null,
      {
        provider,
        doomLoop: { maxIdenticalCalls: 3 },
        transport: async (_ep, body) => {
          const msgs = (JSON.parse(body) as { messages: Array<{ role: string; content: string }> }).messages;
          const lastTool = msgs.at(-1);
          if (lastTool?.role === 'tool') toolMsgs.push(JSON.parse(lastTool.content));
          round += 1;
          if (round <= 5) {
            const args = round === 1 ? { mode: 'bad' } : { id: round === 2 ? 'boom' : 'same' };
            const call = { name: 'lookup', arguments: JSON.stringify(args) };
            return { model: provider.model, toolCalls: [{ id: String(round), type: 'function', function: call }] };
          }
          return { model: provider.model, content: '已避开死循环并收口。' };
        },
      },
    );

    expect(res.output).toBe('已避开死循环并收口。');
    expect(toolMsgs[0]).toMatchObject({ ok: false, code: 'invalid_args', field: 'id' });
    expect(toolMsgs[1]).toMatchObject({ ok: false, code: 'tool_error', message: expect.stringContaining('upstream socket reset') });
    expect(toolMsgs[4]).toMatchObject({ ok: false, code: 'limit_exceeded', message: expect.stringContaining('防死循环熔断') });
    // c1 rejected by schema (0), c2 executed & threw (1), c3 executed (2), c4 executed (3), c5 blocked by doom-loop before exec (still 3!)
    expect(execCount).toBe(3);
  });

  it('rejects discovery and proxy calls outside the subagent allowlist', async () => {
    const execute = vi.fn(async () => 'private');
    const lookup = { name: 'lookup', description: 'lookup', parameters: {}, access: 'read' as const, label: '查询', execute };
    const detail = { ...lookup, name: 'detail', discoverable: true, discoveryTopic: 'review' };
    const parentTools = new ToolRegistry({ specs: [lookup, detail, { ...detail, name: 'confirm' }] });
    expect((await parentTools.findTools('detail')).matchedNames).toEqual(['detail', 'confirm']);
    const onlyDetail = parentTools.cloneSubset(['detail']);
    expect((await onlyDetail.findTools('review')).matchedNames).toEqual(['detail']);
    const calls = [
      { name: 'find_tools', arguments: '{"query":"detail"}' },
      { name: 'call_discovered_tool', arguments: '{"tool":"detail"}' },
      { name: 'detail', arguments: '{}' },
    ];
    let round = 0;
    const result = await runSubagent({
      id: 'subset', buildInitialMessages: () => [{ role: 'user', content: '查阅' }], finalize: s => s.lastText,
    }, null, {
      provider, parentTools, allowedTools: ['lookup', 'detail'],
      transport: async () => {
        const request = calls[round++];
        return request
          ? { model: provider.model, toolCalls: [{ id: String(round), type: 'function', function: request }] }
          : { model: provider.model, content: '结束' };
      },
    });
    expect(result.state.activeDiscoveredTools).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(result.telemetry.flatMap(r => r.toolCalls.map(t => t.errorCode))).toEqual(Array(3).fill('tool_unavailable'));
  });
});
