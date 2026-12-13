import { describe, expect, it } from 'vitest';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import {
  executeToolBatch,
  manageAgentContextWindow,
  runAgent,
  runDualBlindSolve,
  runStructuredSkill,
  salvageTruncatedArray,
  ToolRegistry,
  TurnSteeringRegistry,
  type AgentSpec,
  type EffectLedgerPort,
  type StructuredSkillSpec,
} from './index.ts';

function createMemoryLedger(): { ledger: EffectLedgerPort; executions: number } {
  const store = new Map<string, string>();
  const stats = { executions: 0 };
  const ledger: EffectLedgerPort = {
    async runEffect(req, invoke) {
      const key = `${req.index}:${req.provider}:${req.requestDigest}`;
      const hit = store.get(key);
      if (hit !== undefined) return hit;
      stats.executions += 1;
      const result = await invoke(`req-${req.index}`);
      store.set(key, result);
      return result;
    },
    get executions() {
      return stats.executions;
    },
  } as EffectLedgerPort & { executions: number };
  return { ledger, get executions() { return stats.executions; } };
}

describe('@mangekyo/executor-agent-platform AgentRunner', () => {
  it('injects mid-turn steer between tool execution and next round without HTTP 409', async () => {
    const registry = new TurnSteeringRegistry();
    const turnId = 'turn-steer-1';
    let releaseTool!: () => void;
    let markToolStarted!: () => void;
    const toolStarted = new Promise<void>(resolve => { markToolStarted = resolve; });

    const tools = new ToolRegistry({
      specs: [{
        name: 'read_note',
        description: 'Read a note',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        access: 'read',
        label: '读取笔记',
        async execute(args) {
          markToolStarted();
          await new Promise<void>(done => { releaseTool = done; });
          return JSON.stringify({ id: args.id, text: '牛顿第一定律笔记' });
        },
      }],
    });

    const seenPayloads: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    let round = 0;
    const transport: CompletionTransport = async (_ep, body) => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> };
      seenPayloads.push(parsed);
      if (round++ === 0) {
        return {
          model: 'auto/deepseek-v4.1-flash',
          toolCalls: [{ id: 'c1', type: 'function', function: { name: 'read_note', arguments: '{"id":"n1"}' } }],
        };
      }
      return { model: 'auto/deepseek-v4.1-flash', content: '已按你的补充改讲牛顿第二定律。' };
    };

    const runPromise = runAgent(
      {
        id: 'companion-test',
        buildInitialMessages: q => [{ role: 'user', content: q }],
        tools: () => tools,
        finalize: s => s.lastText,
      },
      '先看看笔记',
      {
        provider: { baseUrl: 'https://api.example.com/v1', model: 'auto/deepseek-v4.1-flash' },
        turnId,
        steeringRegistry: registry,
        transport,
      },
    );

    await toolStarted;
    const first = await registry.enqueueSteer(turnId, 'msg-1', '等等，我其实想问牛顿第二定律。');
    const dup = await registry.enqueueSteer(turnId, 'msg-1', '等等，我其实想问牛顿第二定律。');
    expect(first).toEqual({ accepted: true });
    expect(dup).toEqual({ accepted: true, deduplicated: true });
    releaseTool();

    const res = await runPromise;
    expect(res.output).toBe('已按你的补充改讲牛顿第二定律。');
    const round1Msgs = seenPayloads[1]!.messages;
    expect(round1Msgs.some(m => m.role === 'tool' && String(m.content).includes('牛顿第一定律笔记'))).toBe(true);
    expect(round1Msgs.some(m => m.role === 'user' && m.content === '等等，我其实想问牛顿第二定律。')).toBe(true);

    const tools2 = new ToolRegistry({
      specs: [{
        name: 'ping',
        description: 'ping',
        parameters: { type: 'object', properties: {} },
        access: 'read',
        label: 'ping',
        execute: async () => 'pong',
      }],
    });
    const reg2 = new TurnSteeringRegistry();
    let r2 = 0;
    const followUpRes = await runAgent(
      {
        id: 'follow-up-test',
        buildInitialMessages: q => [{ role: 'user', content: q }],
        tools: () => tools2,
        finalize: s => s.lastText,
      },
      '你好',
      {
        provider: { baseUrl: 'https://api.example.com/v1', model: 'auto/deepseek-v4.1-flash' },
        turnId: 'turn-followup-1',
        steeringRegistry: reg2,
        transport: async () => {
          r2 += 1;
          if (r2 === 1) {
            await reg2.enqueueFollowUp('turn-followup-1', 'fu-1', '顺便再出 1 道基础题。');
            return { model: 'auto/deepseek-v4.1-flash', content: '第一轮答复' };
          }
          return { model: 'auto/deepseek-v4.1-flash', content: '第二轮跟进答复' };
        },
      },
    );
    expect(r2).toBe(2);
    expect(followUpRes.output).toBe('第二轮跟进答复');
  });

  it('supports EffectLedger replay with 0 duplicate provider calls', async () => {
    const ledger = createMemoryLedger();
    let providerCalls = 0;
    let toolCalls = 0;

    const tools = new ToolRegistry({
      specs: [{
        name: 'calc',
        description: 'compute',
        parameters: { type: 'object', properties: { x: { type: 'number' } } },
        access: 'serial',
        label: '计算',
        execute: async args => {
          toolCalls += 1;
          return JSON.stringify({ result: Number(args.x) * 2 });
        },
      }],
    });

    const transport: CompletionTransport = async (_ep, body) => {
      providerCalls += 1;
      const parsed = JSON.parse(body) as { messages: Array<{ role: string }> };
      if (!parsed.messages.some(m => m.role === 'tool')) {
        return {
          model: 'auto/deepseek-v4.1-flash',
          usage: { prompt_tokens: 10, completion_tokens: 5 },
          toolCalls: [{ id: 't1', type: 'function', function: { name: 'calc', arguments: '{"x":21}' } }],
        };
      }
      return {
        model: 'auto/deepseek-v4.1-flash',
        usage: { prompt_tokens: 20, completion_tokens: 8 },
        content: '结果是 42。',
      };
    };

    const spec: AgentSpec<string, string> = {
      id: 'temporal-step',
      buildInitialMessages: q => [{ role: 'user', content: q }],
      tools: () => tools,
      finalize: s => s.lastText,
    };

    const options = {
      provider: { baseUrl: 'https://api.example.com/v1', model: 'auto/deepseek-v4.1-flash' },
      effectLedger: ledger.ledger, transport, turnId: 'ledger-replay',
    };
    const first = await runAgent(spec, '算 21*2', options);
    const replay = await runAgent(spec, '算 21*2', options);
    expect(replay.output).toBe('结果是 42。');
    expect(replay.state.messages).toEqual(first.state.messages);
    expect(replay.usage.inputTokens).toBe(30);
    expect(providerCalls).toBe(2);
    expect(toolCalls).toBe(1);
  });

  it('prunes/compacts context via transformContext and enforces executeToolBatch read/write barriers', async () => {
    const order: string[] = [];
    const calls=[{id:'r1',access:'read'as const},{id:'r2',access:'read'as const},{id:'w1',access:['page:1']as const},{id:'w2',access:['page:2']as const},{id:'w3',access:['page:1']as const},];
    const appended: string[] = [];
    await executeToolBatch(calls, {
      access: c => c.access,
      readLimit: 4,
      async execute(c) {
        order.push(`start:${c.id}`);
        if (c.id === 'w1') await new Promise(r => setTimeout(r, 15));
        order.push(`end:${c.id}`);
        return c.id;
      },
      append(c, res) {
        appended.push(`${c.id}=${res}`);
      },
    });
    expect(appended).toEqual(['r1=r1', 'r2=r2', 'w1=w1', 'w2=w2', 'w3=w3']);
    // w3 shares key 'page:1' with w1, so w3 must start after w1 ends
    expect(order.indexOf('start:w3')).toBeGreaterThan(order.indexOf('end:w1'));

    let sawCompactPrompt = false;
    const res = await runAgent(
      {
        id: 'compact-test',
        buildInitialMessages: () => [
          { role: 'system', content: '系统规则' },
          ...Array.from({ length: 12 }, (_, i) => ([
            { role: 'user' as const, content: `问题 ${i}: ` + '详细推导力学能量守恒与动量守恒边界条件。'.repeat(25) },
            { role: 'assistant' as const, content: `回答 ${i}: ` + '先画受力分析图并检查冲量条件。'.repeat(25) },
          ])).flat(),
          { role: 'user', content: '总结一下' },
        ],
        finalize: s => s.lastText,
      },
      null,
      {
        provider: {
          baseUrl: 'https://api.example.com/v1',
          model: 'gpt-4o',
          capabilities: { contextWindow: 4_096, maxOutputTokens: 1_024, autoCompactTokenLimit: 2_400, supportsVision: false, supportsReasoning: false, supportsTools: true },
        },
        transport: async (_ep, body) => {
          const parsed = JSON.parse(body) as { messages: Array<{ content: string }> };
          sawCompactPrompt = parsed.messages.some(m => String(m.content).includes('上下文自动压缩摘要'));
          return { model: 'gpt-4o', content: '已总结' };
        },
      },
    );
    expect(sawCompactPrompt).toBe(true);
    expect(res.output).toBe('已总结');
  });

  it('runs StructuredSkill (background cap, empty/repair retry, salvage) and DualBlindSolve', async () => {
    const skill: StructuredSkillSpec<string, { items: Array<{ n: number }> }> = {
      id: 'bg-extract',
      mode: 'background',
      maxTokens: 1_024,
      retryOnEmpty: 1,
      retryOnTruncated: true,
      buildPrompt: q => [{ role: 'user', content: q }],
      parse: obj => ({ items: Array.isArray(obj.items) ? (obj.items as Array<{ n: number }>) : [] }),
      salvageTruncated: raw => salvageTruncatedArray(raw, 'items'),
    };
    let attempt = 0;
    const res = await runStructuredSkill(skill, 'extract', {
      provider: { baseUrl: 'https://api.example.com/v1', model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'high' },
      transport: async (_ep, body) => {
        const parsed = JSON.parse(body) as { reasoning_effort?: string };
        expect(parsed.reasoning_effort).toBe('low');
        attempt += 1;
        if (attempt === 1) return { model: 'auto/deepseek-v4.1-flash', content: '   ' };
        if (attempt === 2) return { model: 'auto/deepseek-v4.1-flash', content: 'not json' };
        return { model: 'auto/deepseek-v4.1-flash', content: '{"items":[{"n":7}]}' };
      },
    });
    expect(res.output.items).toEqual([{ n: 7 }]);

    const blindSolver = (id: string): StructuredSkillSpec<string, string> => ({
      id,
      buildPrompt: q => [{ role: 'user', content: q }],
      parse: obj => String(obj.answer ?? ''),
    });
    const blind = await runDualBlindSolve(
      { draft: '2+2=?', solvers: [blindSolver('s1'), blindSolver('s2')], equivalent: (a, b) => a === b },
      {
        provider: { baseUrl: 'https://api.example.com/v1', model: 'auto/deepseek-v4.1-flash' },
        transport: async () => ({ model: 'auto/deepseek-v4.1-flash', content: '{"answer":"4"}' }),
      },
    );
    expect(blind.agreed).toBe(true);
    expect(blind.solverAnswers).toEqual(['4', '4']);
  });

  it('prunes/truncates current-turn oversized tool outputs and avoids EffectLedger index collision at 15 tool calls', async () => {
    const big = 'A'.repeat(25_000);
    const managed = manageAgentContextWindow(
      [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'analyze this' },
        { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'noop', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 't1', name: 'noop', content: big },
        { role: 'assistant', content: null, tool_calls: [{ id: 't2', type: 'function', function: { name: 'noop', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 't2', name: 'noop', content: big },
      ],
      { contextWindow: 8_192, maxOutputTokens: 1_024, autoCompactTokenLimit: 6_000 },
    );
    expect(managed.estimatedTokens).toBeLessThanOrEqual(6_000);
    expect(managed.prunedToolMessages).toBeGreaterThanOrEqual(1);
    const seenToolCallIds = new Set<string>();
    for (const m of managed.messages) {
      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls as Array<{ id: string }>) seenToolCallIds.add(tc.id);
      } else if (m.role === 'tool') {
        expect(seenToolCallIds.has(m.tool_call_id ?? '')).toBe(true);
      }
    }

    const recorded = new Map<number, string>();
    const ledger: EffectLedgerPort = {
      async runEffect(req, invoke) {
        const prev = recorded.get(req.index);
        if (prev !== undefined) throw new Error(`EffectLedger index ${req.index} collided: prev=${prev} vs curr=${req.provider}`);
        recorded.set(req.index, req.provider);
        return invoke(`req-${req.index}`);
      },
    };
    const tools = new ToolRegistry({
      specs: [{ name: 'noop', description: 'noop', parameters: { type: 'object', properties: {} }, access: 'read', label: 'noop', execute: async () => 'ok' }],
    });
    let round = 0;
    const out = await runAgent(
      { id: 'collision-test', toolCallBudget: 20, buildInitialMessages: () => [{ role: 'user', content: 'go' }], tools: () => tools, finalize: s => s.lastText },
      null,
      {
        provider: { baseUrl: 'https://api.example.com/v1', model: 'gpt-4o' },
        turnId: 'collision-turn',
        effectLedger: ledger,
        transport: async () => round++ === 0
          ? { model: 'gpt-4o', toolCalls: Array.from({ length: 15 }, (_, i) => ({ id: `c${i}`, type: 'function' as const, function: { name: 'noop', arguments: '{}' } })) }
          : { model: 'gpt-4o', content: 'done' },
      },
    );
    expect(out.output).toBe('done');
    expect(recorded.size).toBe(19);

    const burst = manageAgentContextWindow(
      [
        { role: 'system', content: 'S'.repeat(4_000) },
        ...Array.from({ length: 10 }, () => [{ role: 'user' as const, content: '物'.repeat(120) }, { role: 'assistant' as const, content: '理'.repeat(120) }]).flat(),
        { role: 'assistant', content: null, tool_calls: Array.from({ length: 15 }, (_, i) => ({ id: `b${i}`, type: 'function', function: { name: 'noop', arguments: '{}' } })) },
        ...Array.from({ length: 15 }, (_, i) => ({ role: 'tool' as const, tool_call_id: `b${i}`, name: 'noop', content: '题'.repeat(219) })),
      ],
      { contextWindow: 4_096, maxOutputTokens: 1_024, autoCompactTokenLimit: 2_048 },
    );
    expect(burst.estimatedTokens).toBeLessThanOrEqual(2_048);

    const strictStore = new Map<number, { digest: string; result: string }>();
    let transportCalls = 0;
    const strictLedger: EffectLedgerPort = {
      async runEffect(req, invoke) {
        const hit = strictStore.get(req.index);
        if (hit) {
          if (hit.digest !== req.requestDigest) throw new Error(`EffectIdentityMismatch at index ${req.index}`);
          return hit.result;
        }
        const result = await invoke(`req-${req.index}`);
        strictStore.set(req.index, { digest: req.requestDigest, result });
        return result;
      },
    };
    const fallbackSpec: AgentSpec<null, string> = {
      id: 'fallback-400-test',
      fallbackToJsonOnTool400: true,
      buildInitialMessages: () => [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
      tools: () => tools,
      finalize: s => s.lastText,
    };
    const fallbackTransport: CompletionTransport = async (_ep, body) => {
      transportCalls += 1;
      const parsed = JSON.parse(body) as { tools?: unknown[] };
      if (parsed.tools?.length) return { rejectedHttpStatus: 400, rejectedReason: 'tools unsupported' };
      return { model: 'gpt-4o', content: 'fallback ok' };
    };
    const first = await runAgent(fallbackSpec, null, { provider: { baseUrl: 'https://api.example.com/v1', model: 'gpt-4o' }, effectLedger: strictLedger, transport: fallbackTransport });
    const replayed = await runAgent(fallbackSpec, null, { provider: { baseUrl: 'https://api.example.com/v1', model: 'gpt-4o' }, effectLedger: strictLedger, transport: fallbackTransport });
    expect(first.output).toBe('fallback ok');
    expect(replayed.output).toBe('fallback ok');
    expect(transportCalls).toBe(2);
  });

  it('breaks open_tool_result repeat/cap loops, supports length+query windowing, and forces wrap-up on 2 trips (MAN-102)', async () => {
    const bigBody = [
      '第1节 磁通量概念介绍 ' + '甲'.repeat(2500),
      '第2节 楞次定律：感应电流的磁场总要阻碍引起感应电流的磁通量的变化。',
      '第3节 法拉第电磁感应定律 ' + '乙'.repeat(6500),
    ].join('\n');
    const tools = new ToolRegistry({
      specs: [{
        name: 'open_learning',
        description: 'open big textbook',
        parameters: { type: 'object', properties: {} },
        access: 'read',
        label: '打开教材',
        execute: async (_a, ctx) => ctx.archive.publish('open_learning', ctx.step, bigBody),
      }],
    });

    const toolReplies: Array<Record<string, unknown>> = [];
    const seenBodies: Array<{ tools?: unknown[]; messages: Array<{ role: string; content: unknown; cache?: string }> }> = [];
    let handle = '';
    let round = 0;

    const res = await runAgent(
      {
        id: 'man102-open-loop',
        maxRounds: 8,
        toolCallBudget: 12,
        buildInitialMessages: () => [{ role: 'system', content: '恒定系统提示' }, { role: 'user', content: '讲清楞次定律' }],
        tools: () => tools,
        finalize: s => s.lastText,
      },
      null,
      {
        provider: { baseUrl: 'https://api.example.com/v1', model: 'deepseek-v4.1-flash' },
        transport: async (_ep, body) => {
          const parsed = JSON.parse(body) as { tools?: unknown[]; messages: Array<{ role: string; content: unknown; cache?: string }> };
          seenBodies.push(parsed);
          const lastTool = [...parsed.messages].reverse().find(m => m.role === 'tool');
          if (lastTool && typeof lastTool.content === 'string') {
            const payload = JSON.parse(lastTool.content) as Record<string, unknown>;
            toolReplies.push(payload);
            if (typeof payload.handle === 'string' && !handle) handle = payload.handle;
          }
          round += 1;
          if (round === 1) {
            return { model: 'deepseek-v4.1-flash', toolCalls: [{ id: 'r1', type: 'function', function: { name: 'open_learning', arguments: '{}' } }] };
          }
          if (round === 2) {
            return { model: 'deepseek-v4.1-flash', toolCalls: [{ id: 'r2', type: 'function', function: { name: 'open_tool_result', arguments: JSON.stringify({ handle, length: 4000, query: '楞次定律' }) } }] };
          }
          if (round === 3) {
            // Same (handle, start=0, query='楞次定律') repeated a 2nd time -> trip #1 immediately!
            return { model: 'deepseek-v4.1-flash', toolCalls: [{ id: 'r3', type: 'function', function: { name: 'open_tool_result', arguments: JSON.stringify({ handle, length: 4000, query: '楞次定律' }) } }] };
          }
          if (round === 4) {
            // Repeat again -> trip #2 -> disables tools & sets wrapUpReason='doom_loop'
            return { model: 'deepseek-v4.1-flash', toolCalls: [{ id: 'r4', type: 'function', function: { name: 'open_tool_result', arguments: JSON.stringify({ handle, length: 4000, query: '楞次定律' }) } }] };
          }
          return { model: 'deepseek-v4.1-flash', content: '楞次定律核心是阻碍磁通量的变化。' };
        },
      },
    );

    expect(res.output).toBe('楞次定律核心是阻碍磁通量的变化。');
    expect(res.state.toolsEnabled).toBe(false);
    expect(res.state.wrapUpReason).toBe('doom_loop');
    expect(toolReplies[1]).toMatchObject({
      handle,
      totalChars: bigBody.length,
      truncated: true,
      matchedLines: [expect.objectContaining({ line: 2, text: expect.stringContaining('楞次定律') })],
    });
    expect(toolReplies[2]).toMatchObject({ ok: false, code: 'limit_exceeded', message: expect.stringContaining('防死循环熔断') });
    expect(toolReplies[3]).toMatchObject({ ok: false, code: 'limit_exceeded', message: expect.stringContaining('防死循环熔断') });
    // Round 5 must have tools disabled AND trailing dynamic wrap-up system instruction
    const wrapUpReq = seenBodies[4]!;
    expect(wrapUpReq.tools).toBeUndefined();
    expect(wrapUpReq.messages.at(-1)).toMatchObject({
      role: 'system',
      cache: 'dynamic',
      content: expect.stringContaining('严禁再输出任何工具调用协议标签'),
    });
  });

  it('enforces maxOpensPerHandle = 4 and triggers protocol_leak_retry or AgentError when finalWrapUp emits DSML (MAN-102)', async () => {
    const bigBody = 'A'.repeat(25_000);
    const tools = new ToolRegistry({
      specs: [{
        name: 'big_fetch',
        description: 'fetch big text',
        parameters: { type: 'object', properties: {} },
        access: 'read',
        label: '读取大文本',
        execute: async (_a, ctx) => ctx.archive.publish('big_fetch', ctx.step, bigBody),
      }],
    });

    // Part 1: maxOpensPerHandle = 4 trips on 5th distinct offset
    let handle = '';
    let r = 0;
    const replies: Array<Record<string, unknown>> = [];
    const capRes = await runAgent(
      {
        id: 'man102-max-opens',
        maxRounds: 8,
        toolCallBudget: 12,
        buildInitialMessages: () => [{ role: 'user', content: '读完' }],
        tools: () => tools,
        finalize: s => s.lastText,
      },
      null,
      {
        provider: { baseUrl: 'https://api.example.com/v1', model: 'deepseek-v4.1-flash' },
        transport: async (_ep, body) => {
          const msgs = (JSON.parse(body) as { messages: Array<{ role: string; content: string }> }).messages;
          const last = msgs.at(-1);
          if (last?.role === 'tool') {
            const p = JSON.parse(last.content) as Record<string, unknown>;
            replies.push(p);
            if (typeof p.handle === 'string' && !handle) handle = p.handle;
          }
          r += 1;
          if (r === 1) return { model: 'deepseek-v4.1-flash', toolCalls: [{ id: 'f1', type: 'function', function: { name: 'big_fetch', arguments: '{}' } }] };
          if (r <= 6) {
            return {
              model: 'deepseek-v4.1-flash',
              toolCalls: [{ id: `o${r}`, type: 'function', function: { name: 'open_tool_result', arguments: JSON.stringify({ handle, start: (r - 2) * 4000, length: 4000 }) } }],
            };
          }
          return { model: 'deepseek-v4.1-flash', content: '已完成总结。' };
        },
      },
    );
    expect(capRes.output).toBe('已完成总结。');
    expect(replies[5]).toMatchObject({ ok: false, code: 'limit_exceeded', message: expect.stringContaining('单句柄读取上限') });

    // Part 2: finalWrapUp emits only <｜DSML｜...> -> triggers 1 protocol_leak_retry and recovers cleanly
    let leakRound = 0;
    const recovered = await runAgent(
      {
        id: 'man102-leak-recover',
        maxRounds: 2,
        buildInitialMessages: () => [{ role: 'user', content: '给我讲讲' }],
        tools: () => tools,
        finalize: s => s.lastText,
      },
      null,
      {
        provider: { baseUrl: 'https://api.example.com/v1', model: 'deepseek-v4.1-flash' },
        transport: async (_ep, body) => {
          const parsed = JSON.parse(body) as { tools?: unknown[]; messages: Array<{ role: string; content: unknown; cache?: string }> };
          leakRound += 1;
          if (leakRound === 1) {
            return { model: 'deepseek-v4.1-flash', toolCalls: [{ id: 'b1', type: 'function', function: { name: 'big_fetch', arguments: '{}' } }] };
          }
          expect(parsed.tools).toBeUndefined();
          expect(parsed.messages.at(-1)).toMatchObject({ role: 'system', cache: 'dynamic' });
          if (leakRound === 2) {
            return { model: 'deepseek-v4.1-flash', content: '<｜DSML｜function_calls><｜DSML｜invoke name="mount_artifact"></｜DSML｜invoke></｜DSML｜function_calls>' };
          }
          return { model: 'deepseek-v4.1-flash', content: '这是干净的自然语言回答。' };
        },
      },
    );
    expect(recovered.output).toBe('这是干净的自然语言回答。');
    expect(recovered.state.protocolLeakRetries).toBe(1);

    // Part 3: persistent protocol-only output throws explicit AgentError('model_failed')
    await expect(
      runAgent(
        {
          id: 'man102-leak-fail',
          maxRounds: 2,
          buildInitialMessages: () => [{ role: 'user', content: '测试失败' }],
          finalize: s => s.lastText,
        },
        null,
        {
          provider: { baseUrl: 'https://api.example.com/v1', model: 'deepseek-v4.1-flash' },
          transport: async () => ({
            model: 'deepseek-v4.1-flash',
            content: '<｜tool▁call▁begin｜>{"name":"x"}<｜tool▁call▁end｜>',
          }),
        },
      ),
    ).rejects.toMatchObject({ code: 'model_failed' });
  });

  it('trips the Doom-Loop fuse after 4 consecutive tool errors across rounds (MAN-226)', async () => {
    let execCount = 0;
    const tools = new ToolRegistry({
      specs: [{
        name: 'flaky_lookup',
        description: 'Flaky lookup',
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        access: 'serial',
        label: '不稳定查询',
        async execute() {
          execCount += 1;
          throw new Error('upstream socket reset');
        },
      }],
    });
    const payloads: Array<{ tools?: unknown[]; messages: Array<{ role: string; content: unknown; cache?: string }> }> = [];
    let round = 0;
    const res = await runAgent(
      {
        id: 'man226-consecutive-errors',
        maxRounds: 8,
        toolCallBudget: 12,
        buildInitialMessages: () => [{ role: 'user', content: '查记录' }],
        tools: () => tools,
        finalize: s => s.lastText,
      },
      null,
      {
        provider: { baseUrl: 'https://api.example.com/v1', model: 'deepseek-v4.1-flash' },
        doomLoop: { maxConsecutiveToolErrors: 4, maxTripsBeforeWrapUp: 1 },
        transport: async (_ep, body) => {
          payloads.push(JSON.parse(body) as (typeof payloads)[number]);
          round += 1;
          if (round <= 4) {
            return {
              model: 'deepseek-v4.1-flash',
              toolCalls: [{
                id: `e${round}`, type: 'function',
                function: { name: 'flaky_lookup', arguments: JSON.stringify({ id: `e${round}` }) },
              }],
            };
          }
          return { model: 'deepseek-v4.1-flash', content: '连续失败，已停止调用并说明阻塞。' };
        },
      },
    );

    expect(res.output).toBe('连续失败，已停止调用并说明阻塞。');
    expect(execCount).toBe(4);
    expect(res.state.doomLoop?.consecutiveToolErrors).toBe(4);
    expect(res.state.doomLoop?.tripCount).toBe(1);
    expect(res.state.wrapUpReason).toBe('doom_loop');
    expect(res.state.toolsEnabled).toBe(false);
    const wrapUpRequest = payloads[4]!;
    expect(wrapUpRequest.tools).toBeUndefined();
    expect(wrapUpRequest.messages.at(-1)).toMatchObject({
      role: 'system', cache: 'dynamic', content: expect.stringContaining('连续触发重复调用'),
    });
  });

  it('does not trip on mixed same-round and cross-round tool errors and successes (MAN-226)', async () => {
    let execCount = 0;
    const tools = new ToolRegistry({
      specs: [
        {
          name: 'mixed_fail',
          description: 'Always fails',
          parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          access: 'serial',
          label: '失败查询',
          async execute() {
            execCount += 1;
            throw new Error('upstream timeout');
          },
        },
        {
          name: 'mixed_ok',
          description: 'Always succeeds',
          parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          access: 'serial',
          label: '成功查询',
          async execute() {
            execCount += 1;
            return JSON.stringify({ ok: true });
          },
        },
      ],
    });
    const failCall = (id: string) => ({
      id, type: 'function' as const,
      function: { name: 'mixed_fail', arguments: JSON.stringify({ id }) },
    });
    const okCall = (id: string) => ({
      id, type: 'function' as const,
      function: { name: 'mixed_ok', arguments: JSON.stringify({ id }) },
    });
    let round = 0;
    const res = await runAgent(
      {
        id: 'man226-mixed-errors',
        maxRounds: 10,
        toolCallBudget: 20,
        buildInitialMessages: () => [{ role: 'user', content: '查记录' }],
        tools: () => tools,
        finalize: s => s.lastText,
      },
      null,
      {
        provider: { baseUrl: 'https://api.example.com/v1', model: 'deepseek-v4.1-flash' },
        doomLoop: { maxConsecutiveToolErrors: 4 },
        transport: async () => {
          round += 1;
          if (round <= 2) return { model: 'deepseek-v4.1-flash', toolCalls: [failCall(`e${round}`)] };
          if (round === 3) return { model: 'deepseek-v4.1-flash', toolCalls: [failCall('e3'), okCall('s3')] };
          if (round <= 6) return { model: 'deepseek-v4.1-flash', toolCalls: [failCall(`e${round}`)] };
          return { model: 'deepseek-v4.1-flash', content: '混合调用未误熔断。' };
        },
      },
    );

    expect(res.output).toBe('混合调用未误熔断。');
    expect(execCount).toBe(7);
    expect(res.state.doomLoop?.consecutiveToolErrors).toBe(3);
    expect(res.state.doomLoop?.tripCount).toBe(0);
    expect(res.state.wrapUpReason).toBeUndefined();
    expect(res.state.toolsEnabled).toBe(true);
  });

  it('keeps recoverable invalid_args out of the consecutive execution-error streak (MAN-226)', async () => {
    let execCount = 0;
    const tools = new ToolRegistry({
      specs: [{
        name: 'guided_lookup',
        description: 'Guided lookup',
        parameters: {
          type: 'object', properties: { id: { type: 'string', minLength: 2 } }, required: ['id'], additionalProperties: false,
        },
        access: 'serial',
        label: '参数查询',
        async execute(args) {
          execCount += 1;
          return JSON.stringify({ ok: true, id: args.id });
        },
      }],
    });
    let round = 0;
    const res = await runAgent(
      {
        id: 'man226-invalid-args',
        maxRounds: 8,
        toolCallBudget: 12,
        buildInitialMessages: () => [{ role: 'user', content: '查记录' }],
        tools: () => tools,
        finalize: s => s.lastText,
      },
      null,
      {
        provider: { baseUrl: 'https://api.example.com/v1', model: 'deepseek-v4.1-flash' },
        doomLoop: { maxConsecutiveToolErrors: 4, maxTripsBeforeWrapUp: 1 },
        transport: async () => {
          round += 1;
          if (round <= 4) {
            return {
              model: 'deepseek-v4.1-flash',
              toolCalls: [{
                id: `i${round}`, type: 'function',
                function: { name: 'guided_lookup', arguments: JSON.stringify({ id: String(round) }) },
              }],
            };
          }
          return { model: 'deepseek-v4.1-flash', content: '参数已修正。' };
        },
      },
    );

    expect(res.output).toBe('参数已修正。');
    expect(execCount).toBe(0);
    expect(res.state.doomLoop?.consecutiveToolErrors).toBe(0);
    expect(res.state.doomLoop?.tripCount).toBe(0);
    expect(res.state.wrapUpReason).toBeUndefined();
  });
});

describe('tool dispatch policies', () => {
  const provider = { baseUrl: 'https://example.test/v1', model: 'gpt-4o' };
  const call = (id: string, name: string, args: object) => ({
    id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) },
  });
  const spec = (execute: () => Promise<string>): AgentSpec<null, string> => ({
    id: 'dispatch', buildInitialMessages: () => [{ role: 'user', content: 'lookup' }],
    tools: () => new ToolRegistry({
      toolSurface: { kind: 'progressive', archive: false },
      specs: [{
        name: 'lookup', description: 'lookup', parameters: { type: 'object' }, label: 'lookup', access: 'serial',
        discoverable: true, execute, recoveryTarget: args => String(args.key),
      }],
    }),
    finalize: state => state.lastText,
  });

  it('applies hooks and the recovery guard to the actual tool, retaining the wire call id', async () => {
    const seen: string[] = [];
    let calls = 0;
    const agent = spec(async () => {
      calls++;
      return JSON.stringify({ ok: false, code: 'not_found', next: { tool: 'lookup', args: { key: 'other' } } });
    });
    let round = 0;
    const result = await runAgent(agent, null, {
      provider, hooks: {
        beforeToolCall({ name, args }) {
          seen.push(`${name}/${args.key}`);
          if (args.key === 'denied') return { block: true, reason: 'denied' };
          return undefined;
        },
      },
      transport: async () => {
        if (++round === 1) return { model: provider.model, toolCalls: [call('find', 'find_tools', { query: 'lookup' })] };
        if (round === 2) return {
          model: provider.model,
          toolCalls: ['denied', 'initial', 'other', 'other'].map((key, i) =>
            call(String(i), 'call_discovered_tool', { tool: 'lookup', arguments: { key } })),
        };
        return { model: provider.model, content: 'done' };
      },
    });
    expect(seen).toEqual(['find_tools/undefined', 'lookup/denied', 'lookup/initial', 'lookup/other']);
    expect(calls).toBe(2);
    const tools = result.state.messages.filter(m => m.role === 'tool');
    expect(tools[1]).toMatchObject({ name: 'call_discovered_tool', tool_call_id: '0', is_error: true });
    expect(JSON.parse(tools.at(-1)!.content)).toMatchObject({ recovery_exhausted: true });
    expect(result.state.roundTelemetry?.[1]?.toolCalls.map(t => t.name)).toEqual(Array(4).fill('lookup'));
  });

  it('does not retry insufficient_quota after a successful tool round', async () => {
    let calls = 0;
    await expect(runAgent(spec(async () => 'ok'), null, {
      provider, transport: async () => {
        if (++calls === 1) return { model: provider.model, toolCalls: [call('find', 'find_tools', { query: 'lookup' })] };
        return { rejectedHttpStatus: 429, rejectedReason: 'insufficient_quota' };
      },
    })).rejects.toMatchObject({ code: 'model_unavailable' });
    expect(calls).toBe(2);
  });
});
