import { expect, it, vi } from 'vitest';
import { ledgerFromRunEffect } from './companion-tools.ts';
import { teachingEffectStep } from './effect-step.ts';
import { runCompanionTurn } from './index.ts';
import { validateStepDispatchRules } from './turn-context.ts';
import {
  adaptWorkspaceResult,
  createLearningTurnAdapter,
  learningHostDefinitions,
  onDemandTools,
  toolCallSummary,
  toolFailure,
  type LearningTools,
  type ToolArgs,
} from './learning-tools.ts';
import { companionSchoolCopilotGuidance, runCompanionAgent } from './skills/companion-skill.ts';
import { deps, mockChat, model, toolCall, type ChatRequest } from './test/chat.ts';
import { hasDockerImage } from './test/docker.ts';

const names = ['search_learning', 'open_learning', 'read_context', 'find_tools', 'save_page', 'save_question', 'save_belief', 'save_edge', 'manage_activity', 'run_calculation', 'open_tool_result'];
const companionNames = [...names, 'call_discovered_tool', 'read_skill', 'read_skill_resource'];
const evidence = { id: '01M7WXCJFCDRQA3J4WW4HKBB2W', rev: 1, accessEpoch: '0', anchor: 'q1', excerpt: '2/5', direction: 'support' };
const hypothesis = { category: 'hypothesis', action: 'remember', scope: 'general', text: '可能把分母相加', evidence_refs: [evidence] };
const discoverable = ['external_source_read', 'save_method_template', 'query_learner_model'];

const binding = (execute: LearningTools['execute']): LearningTools => ({
  definitions: {
    ...learningHostDefinitions(false, ['tutoring']),
    ...Object.fromEntries(discoverable.map(name => [name, { type: 'function', function: { name, description: name, parameters: { type: 'object' } } }])),
  },
  execute, writes: () => [],
  writeKeys: (_, args) => typeof args.ref === 'string' ? [args.ref.replace(/@\d+$/, '')] : [],
  preparePython: async reads => ({ ok: true, values: reads.map(({ method }) => method === 'attempts' ? [{ id: 'paper-a' }] : []) }),
  authorizeHandles: async () => ({ ok: true }),
});
const provider = (plan: (body: ChatRequest, round: number) => readonly (readonly [string, ToolArgs])[] | undefined) =>
  mockChat((body, round) => plan(body, round)?.map(([name, args], i) => toolCall(`call-${round}-${i}`, name, args)) ?? '完成。');
const turn = (learningTools: LearningTools) => runCompanionTurn('请核对学习记录。', [], undefined, { ...deps, learningTools });

it('offers discovery with only a handout editor and executes only the authorized proxy call', async () => {
  const tool = 'edit_handout_blocks';
  const args = { operations: [{ op: 'skip', targetBlockId: 'next' }] };
  const editHandoutBlocks = vi.fn(async () => '{"ok":true}');
  const catalogs: string[][] = [], replies: unknown[] = [];
  provider((body, round) => {
    catalogs.push(body.tools.map(t => t.function.name));
    if (round) replies.push(JSON.parse(body.messages.at(-1)!.content));
    if (round === 0) return [['call_discovered_tool', { tool, arguments: args }]];
    if (round === 1) return [['find_tools', { query: tool }]];
    if (round === 2) return [['call_discovered_tool', { tool, arguments: { operations: [] } }]];
    if (round === 3) return [['call_discovered_tool', { tool, arguments: args }]];
    return undefined;
  });
  await runCompanionAgent([{ role: 'user', content: '跳过下一块。' }], { ...deps, editHandoutBlocks });
  expect(catalogs).toEqual(Array(5).fill(['call_discovered_tool', 'find_tools']));
  expect(replies).toMatchObject([
    { code: 'tool_unavailable' }, { items: [{ name: tool }] }, { code: 'invalid_args' }, { ok: true },
  ]);
  expect(editHandoutBlocks).toHaveBeenCalledExactlyOnceWith(args);
});

it.each([false, true])('preserves resident MCP tools unless discovery is requested (%s)', async discoverTools => {
  const tool = { name: 'lookup', description: 'lookup', inputSchema: { type: 'object' } };
  const server = { id: 'notes', url: 'https://unused.invalid/mcp', allowedTools: [tool.name] };
  const catalog: string[] = [];
  mockChat(body => {
    catalog.push(...body.tools.map(t => t.function.name));
    return '完成。';
  });
  await runCompanionAgent([{ role: 'user', content: '查阅。' }], {
    ...deps, tools: { mcpServers: [server] }, discoverTools,
    runEffect: (step, invoke) => step.index === 20_000 ? Promise.resolve(JSON.stringify([tool])) : deps.runEffect(step, invoke),
  });
  expect(catalog).toContain('open_tool_result');
  expect(catalog.includes('find_tools')).toBe(discoverTools);
  expect(catalog.includes('call_discovered_tool')).toBe(discoverTools);
  expect(catalog.some(name => name.startsWith('mcp_lookup_'))).toBe(!discoverTools);
});

it('projects every learning tool while the frozen provider catalog keeps its proxy and archive checks', async () => {
  const tool = 'query_learner_model';
  const authorizeHandles = vi.fn(async () => toolFailure('access_revoked', '已撤权。', { tool: 'read_context', args: {} }));
  const host = {
    ...binding(async name => ({ ok: true, data: { name, text: '内容'.repeat(2000) } })),
    authorizeHandles,
  };
  const adapter = createLearningTurnAdapter(host, model);
  expect(adapter.resident.map(d => d.function.name)).toEqual(names);
  expect(adapter.discoverable.map(d => d.function.name)).toEqual(discoverable);
  const catalogs: string[][] = [];
  provider((body, round) => {
    catalogs.push(body.tools.map(t => t.function.name));
    if (round === 0) return [['find_tools', { query: tool }]];
    if (round === 1) return [['call_discovered_tool', { tool, arguments: {} }]];
    const reply = JSON.parse(body.messages.at(-1)!.content);
    if (round === 2) {
      expect(reply).toMatchObject({ archived: true, tool, next: { tool: 'open_tool_result' } });
      return [[reply.next.tool, reply.next.args]];
    }
    expect(reply).toMatchObject({ ok: false, code: 'access_revoked' });
    expect(reply).not.toHaveProperty('data');
    return undefined;
  });
  await turn(host);
  expect(catalogs).toEqual(Array(4).fill(companionNames));
  expect(authorizeHandles.mock.calls).toEqual([[[17], 33]]);
});

it('rechecks the same archived source before reading it, calculating from it or inserting it into a page', async () => {
  const authorizeHandles = vi.fn(async () => toolFailure('access_revoked', '已撤权。', { tool: 'read_context', args: {} }));
  const execute = vi.fn<LearningTools['execute']>(async () => ({ ok: true, data: { text: '内容'.repeat(2000) } }));
  const preparePython = vi.fn<LearningTools['preparePython']>();
  const adapter = createLearningTurnAdapter({ ...binding(execute), authorizeHandles, preparePython }, model);
  const call = (name: string, args: ToolArgs, step: number) => adapter.execute(name, args, step, Promise.resolve());
  const archived = await call('open_learning', { refs: 'source' }, 1);
  const { handle } = JSON.parse(archived!.content);
  expect(typeof handle).toBe('string');

  const cases: [string, ToolArgs][] = [
    ['open_tool_result', { handle }],
    ['run_calculation', { code: 'print(1)', inputs: [handle, handle] }],
    ['save_page', { ref: 'page', insert_artifacts: [handle] }],
  ];
  for (const [index, [name, args]] of cases.entries()) {
    const out = await call(name, args, index + 2);
    expect(out?.isError).toBe(true);
    expect(JSON.parse(out!.content)).toMatchObject({ ok: false, code: 'access_revoked' });
  }
  expect(authorizeHandles.mock.calls).toEqual([[[1], 2], [[1], 3], [[1], 4]]);
  expect(preparePython).not.toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(1);
});

it.each([
  { full: false, override: undefined, calls: 6, stride: 8 },
  { full: true, override: undefined, calls: 12, stride: 16 },
  { full: true, override: 2, calls: 2, stride: 16 },
  { full: false, override: 0, calls: 0, stride: 8 },
])('reserves the final response after $calls tool calls with stride $stride', async ({ full, override, calls, stride }) => {
  const steps: number[] = [];
  const send = mockChat((body, round) => {
    if (!body.tools?.length) return '结束。';
    const name = full ? 'open_learning' : 'open_memory_region';
    const args = full ? { refs: String(round) } : { region: 'recent', start: round, basisDigest: 'a' };
    return [toolCall(String(round), name, args)];
  });
  await runCompanionAgent([{ role: 'user', content: '展开。' }], {
    ...deps,
    ...(override !== undefined ? { toolCallBudget: override } : {}),
    ...(full ? {
      learningTools: binding(async (_, args, ctx) => {
        steps.push(ctx.step);
        return { ok: true, data: args };
      }),
    } : {
      openMemoryRegion: async (args, step) => {
        steps.push(step);
        return JSON.stringify(args);
      },
    }),
  });
  expect(steps).toEqual(Array.from({ length: calls }, (_, i) => 1 + stride * i));
  expect(send).toHaveBeenCalledTimes(calls + 1);
});

it.each([
  ['search_learning', 'not_found', { query: '分母' }, { query: '分数' }],
  ['open_learning', 'access_revoked', { refs: 'old' }, { refs: 'current_attempt' }],
  ['read_context', 'basis_stale', { intent: 'tutoring', expand: { region: 'recent', start: 0, basisDigest: '0'.repeat(64) } }, { intent: 'tutoring' }],
  ['save_page', 'version_conflict', { ref: 'page', expected_rev: 1 }, { ref: 'page', expected_rev: 2 }],
  ['save_question', 'invalid_args', { title: '分数', prompt: '' }, { title: '分数', prompt: '比较两种方法' }],
  ['save_belief', 'evidence_not_opened', hypothesis, { ...hypothesis, scope: 'current_object' }],
  ['save_edge', 'invalid_args', { kind: 'prereq_of', from: 'a', to: 'a', scope: '测试' }, { kind: 'prereq_of', from: 'a', to: 'b', scope: '测试' }],
  ['manage_activity', 'limit_exceeded', { action: 'reconcile_schoolwork', topic: '校内作业' }, { action: 'reconcile_schoolwork', topic: '校内作业二' }],
] as const)('golden %s repairs %s in one model decision', async (name, code, first, retry) => {
  let executions = 0;
  const host = binding(async (_, args) => {
    if (executions++ === 0) {
      expect(args).toEqual(first);
      const failure = toolFailure(code, '请按下一步重试。', { tool: name, args: retry });
      return name === 'open_learning' ? adaptWorkspaceResult(JSON.stringify({ ...failure, next: { tool: 'read_workspace', args: { id: 'current_attempt' } } }), name) : failure;
    }
    expect(args).toEqual(retry);
    return { ok: true, data: { ref: 'opened' } };
  });
  provider((body, round) => {
    expect([body.model, body.reasoning_effort, body.tools.map(t => t.function.name)]).toEqual([model, 'high', companionNames]);
    if (!round) return [[name, first]];
    const value = JSON.parse(body.messages.at(-1)!.content);
    if (round === 1) {
      expect(value).toMatchObject({ ok: false, code, message: expect.any(String), next: { tool: name, args: retry } });
      expect([...value.message].length).toBeLessThanOrEqual(60);
      if (code === 'not_found') expect(value.candidates).toEqual([]);
      return [[value.next.tool, value.next.args]];
    }
    expect(value).toEqual({ ok: true, data: { ref: 'opened' } });
    return undefined;
  });
  expect([(await turn(host)).reportedModel, executions]).toEqual([model, 2]);
});

it('runs up to four reads, serializes shared-ref writes, and stops second recovery', async () => {
  let activeReads = 0, peakReads = 0, peakWrites = 0;
  const activeRefs = new Set<string>();
  const host = binding(async (name, args, { priorRead }) => {
    if (name === 'open_learning') {
      peakReads = Math.max(peakReads, ++activeReads);
      await new Promise(r => setImmediate(r));
      activeReads--;
      await priorRead;
    } else {
      const key = String(args.ref).split('@')[0]!;
      expect(activeRefs.has(key)).toBe(false);
      activeRefs.add(key);
      peakWrites = Math.max(peakWrites, activeRefs.size);
      await new Promise(r => setImmediate(r));
      activeRefs.delete(key);
    }
    return { ok: true, data: args };
  });
  provider((body, round) => round === 2
    ? (expect(body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content).data.refs ?? JSON.parse(m.content).data.ref)).toEqual(['a', 'b', 'c', 'd', 'page@1', 'page@2', 'other']), undefined)
    : round ? [['save_page', { ref: 'page@1' }], ['save_page', { ref: 'page@2' }], ['save_page', { ref: 'other' }]] : ['a', 'b', 'c', 'd'].map(ref => ['open_learning', { refs: ref }]));
  await turn(host);
  expect([peakReads, peakWrites]).toEqual([4, 2]);

  const seen: string[] = [];
  const retryHost = binding(async name => (seen.push(name), name === 'open_learning' ? { ok: true, data: {} } : toolFailure('evidence_not_opened', '先打开原始依据。', { tool: 'open_learning', args: { refs: 'source' } })));
  provider((body, round) => round === 4
    ? (expect(JSON.parse(body.messages.at(-1)!.content)).toMatchObject({ ok: false, code: 'limit_exceeded', recovery_exhausted: true }), undefined)
    : round % 2 ? [['open_learning', { refs: 'source' }]] : [['save_page', { ref: 'page' }]]);
  await turn(retryHost);
  expect(seen).toEqual(['save_page', 'open_learning', 'save_page']);
});

it.each([discoverable.slice(0, 1), discoverable.slice(1)].map(batch => ({ batch })))(
  'golden find_tools discovers and executes hosted tools on demand ($batch)', async ({ batch }) => {
    expect(onDemandTools).toEqual(discoverable);
    const executed: string[] = [];
    const host = binding(async name => (executed.push(name), { ok: true, data: { status: 'scheduled' } }));
    provider((body, round) => {
      const offered = body.tools.map(t => t.function.name);
      expect(offered).toEqual(companionNames);
      if (round === 0) return batch.map(name => ['find_tools', { query: name }]);
      return round === 1 ? batch.map(name => [name, {}]) : undefined;
    });
    await turn(host);
    expect(executed).toEqual(batch);
  });

it('honors the proxy instruction returned by find_tools while keeping the progressive catalog frozen', async () => {
  const tool = 'query_learner_model';
  const executed: string[] = [];
  const replies: unknown[] = [];
  const host = binding(async name => {
    executed.push(name);
    return { ok: true, data: {} };
  });
  provider((body, round) => {
    expect(body.tools.map(t => t.function.name)).toEqual(companionNames);
    if (!round) return [['find_tools', { query: tool }]];
    replies.push(JSON.parse(body.messages.at(-1)!.content));
    if (round === 1) return [['call_discovered_tool', { tool, arguments: {} }]];
    return undefined;
  });
  await turn(host);
  expect(replies).toMatchObject([{ message: expect.stringContaining('call_discovered_tool') }, { ok: true }]);
  expect(executed).toEqual([tool]);
});

it('resolves loose find_tools hints, caps empty discovery, and replays golden run_calculation', async () => {
  const executed: string[] = [], replies: unknown[] = [];
  const host = binding(async name => (executed.push(name), { ok: true, data: { status: 'saved' } }));
  provider((body, round) => {
    if (round === 0) return [['find_tools', { query: '把偏好记进长期记忆' }]];
    if (round === 1) { replies.push(JSON.parse(body.messages.at(-1)!.content)); return [['save_belief', { category: 'directive', action: 'remember', kind: 'preference', quote_excerpt: '请核对学习记录。' }]]; }
    if (round === 2) return [['find_tools', { query: 'zzzqqq' }], ['find_tools', { query: 'zzzwww' }]];
    replies.push(JSON.parse(body.messages.at(-1)!.content));
    return undefined;
  });
  await turn(host);
  expect([replies[0], replies.at(-1), executed]).toEqual([expect.objectContaining({ ok: true, data: expect.objectContaining({ tool: 'save_belief', available: true }) }), expect.objectContaining({ ok: false, code: 'limit_exceeded' }), ['save_belief']]);

  const calcHost = binding(async () => { throw new Error('Expected an executor-owned calculation'); });
  const prepare = vi.spyOn(calcHost, 'preparePython'), reads = [{ method: 'attempts', args: { subject: 'math' } }];
  provider((body, round) => !round ? [['run_calculation', { code: 'print(1)', reads }]] : (expect(JSON.parse(body.messages.at(-1)!.content)).toEqual({ ok: true, data: { text: '1' } }), undefined));
  await runCompanionTurn('请验算。', [], undefined, {
    ...deps, learningTools: calcHost,
    runEffect: (step, invoke) => step.provider === 'tool:run_calculation' ? Promise.resolve(JSON.stringify({ ok: true, text: '1', artifacts: [] })) : deps.runEffect(step, invoke),
  });
  expect(prepare).toHaveBeenCalledExactlyOnceWith(reads, 1);
});

it.skipIf(!hasDockerImage('mangekyo-calculation:1'))('uses Python handles for a chart and a short radar result', { timeout: 30_000 }, async () => {
  const radar = { in_flight_todos: { state: 'available', item: { kind: 'personalized_extractor', state: 'ready' } } };
  let handle = '';
  const host = binding(async (name, _, { handles }) => {
    if (name === 'read_context') return { ok: true, data: radar };
    expect(name).toBe('save_page');
    expect(handles[handle]).toMatchObject({ step: 1, mediaType: 'image/png' });
    expect(Buffer.from(handles[handle]!.value, 'base64').subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    return { ok: true, data: { status: 'saved', undo_token: 'undo' } };
  });
  const authorize = vi.spyOn(host, 'authorizeHandles');
  const chartCode = `import mangekyo as mk, numpy as np\nfrom sympy import factor\nimport matplotlib.pyplot as plt\nrows = mk.attempts(subject='math'); rows.clear(); assert len(mk.attempts(subject='math')) == 1\ntry:\n    mk.attempts(subject='history')\nexcept ValueError:\n    pass\nelse:\n    raise RuntimeError("Undeclared read")\nassert not hasattr(mk, "mutate")\nprint(factor(12), mk.attempts(subject='math')[0]['id'])\nplt.plot(np.array([1, 2, 4])); plt.savefig("chart.png")\n`;
  provider((body, round) => {
    if (!round) return [['run_calculation', { reads: [{ method: 'attempts', args: { subject: 'math' } }], code: chartCode }]];
    if (round === 1) {
      const res = JSON.parse(body.messages.at(-1)!.content);
      expect.soft(res).toMatchObject({ ok: true, data: { text: '12 paper-a' }, artifacts: [{ name: 'chart.png', mediaType: 'image/png' }] });
      const chartHandle = res.artifacts?.[0]?.handle;
      expect.soft(chartHandle).toMatch(/^@calc_/);
      if (typeof chartHandle !== 'string') return undefined;
      handle = chartHandle;
      return [['save_page', { ref: 'page', expected_rev: 1, insert_artifacts: [handle], patch: [{ op: 'insert_after', target: 'intro' }] }]];
    }
    if (round === 2) return [['read_context', { intent: 'radar' }]];
    const res = JSON.parse(body.messages.at(-1)!.content);
    if (round === 3) {
      expect.soft(res).toEqual({ ok: true, data: radar, handle: expect.stringMatching(/^@res_/) });
      if (typeof res.handle !== 'string') return undefined;
      return [['run_calculation', { inputs: [res.handle], code: "import json\nprint(json.loads(next(iter(inputs.values())))['data']['in_flight_todos']['item']['state'])" }]];
    }
    expect.soft(res.data?.text?.trim()).toBe('ready');
    return undefined;
  });
  await turn(host);
  expect(authorize.mock.calls).toEqual([[[1], 17], [[33], 49]]);
});

it('exposes unified save_belief catalog without legacy save_memory, recovers equivalent targetRef args, and keeps calculation errors actionable', async () => {
  const memoryTools = vi.fn(async () => '{"ok":true}');
  provider((body, round) => {
    const def = body.tools.find(t => t.function.name === 'save_belief');
    expect([Boolean(def), body.tools.some(t => t.function.name === 'save_memory'), body.messages.some(m => m.role === 'system' && m.content.includes('用 save_belief'))]).toEqual([true, false, true]);
    if (!def || round) return undefined;
    expect(def.function.parameters.oneOf).toMatchObject([
      { properties: { category: { enum: ['directive'] }, action: { enum: ['remember', 'update', 'forget'] } } },
      { properties: { category: { enum: ['hypothesis'] }, evidence_refs: { items: { required: ['id', 'rev', 'accessEpoch', 'anchor', 'excerpt', 'direction'] } } } },
    ]);
    return [['save_belief', hypothesis]];
  });
  await runCompanionTurn('请核对我的原答。', [], undefined, { ...deps, tools: {}, memoryTools, beliefTools: true });
  expect(memoryTools).toHaveBeenCalledWith('save_belief', hypothesis, 1);

  const seen: string[] = [];
  const host = binding(async (name, args) => (seen.push(name), name === 'open_learning' ? { ok: true, data: { opened: args } }
    : seen.filter(x => x === 'save_page').length === 1 ? toolFailure('evidence_not_opened', '先打开。', { tool: 'open_learning', args: { refs: ['source'] } }) : { ok: true, data: { saved: true } }));
  provider((body, r) => r === 0 ? [['save_page', { ref: 'page@1' }]] : r === 1 ? [['open_learning', { refs: 'source', lens: 'diagnose' }]]
    : r === 2 ? [['save_page', { ref: 'page@2', title: '改' }]] : r === 3 ? [['run_calculation', { code: '1/0' }]]
    : (expect(JSON.parse(body.messages.at(-1)!.content)).toMatchObject({ ok: false, code: 'invalid_args', next: { tool: 'run_calculation', args: {} }, message: expect.stringContaining('ZeroDivisionError') }), undefined));
  await runCompanionTurn('测试恢复。', [], undefined, { ...deps, learningTools: host, runEffect: (step, invoke) => step.provider === 'tool:run_calculation'
    ? Promise.resolve(JSON.stringify({ ok: false, code: 'execution_failed', field: 'code', message: 'Traceback (most recent call last):\n  File "<study>", line 1\nZeroDivisionError: division by zero' })) : deps.runEffect(step, invoke) });
  expect(seen).toEqual(['save_page', 'open_learning', 'save_page']);
});

it('does not tag internal turn:steer steps with jitContext or fail dispatch rules', async () => {
  const seen: { provider: string; jitContext?: boolean; label?: string }[] = [];
  const cfg = { activeProviderId: 'p1', baseUrl: 'http://x/v1', protocol: 'openai' as const, model, reasoningEffort: 'high' as const, apiKey: 'k', allowSearch: false, exaApiKey: '', providers: [], mcpServers: [] };
  const ledger = ledgerFromRunEffect(async (step, invoke) => {
    const rec = teachingEffectStep(step, invoke, {});
    seen.push({ provider: step.provider, ...(step.jitContext ? { jitContext: true } : {}), label: rec.request.label });
    validateStepDispatchRules({ step, learningV1: true, hasRetention: false, hasSelected: false, selectedUnchanged: true, settings: cfg, current: cfg, submission: { caseId: 'companion', sessionId: 's1', providerId: 'p1', baseUrl: cfg.baseUrl, protocol: cfg.protocol, model, jitCounterId: 'c1' }, hasJit: true, jitCounter: { id: 'c1', endpoint: 'http://x/v1/chat/completions', model }, grants: [] });
    return rec.reply(await rec.invoke('r1', fn => fn()));
  }, { jitContext: true });
  expect(await ledger.runEffect({ index: 3, provider: 'turn:steer', model, requestDigest: 'd1' }, async () => '[]')).toBe('[]');
  expect(seen).toEqual([{ provider: 'turn:steer', label: 'turn:steer' }]);
  const mountErr = adaptWorkspaceResult(JSON.stringify({ ok: false, code: 'invalid_args', field: 'view', message: 'bad', selfHeal: { code: 'ARTIFACT_SCHEMA_ERROR', suggestion: 'use v2' } }), 'mount_artifact');
  expect(mountErr).toMatchObject({ ok: false, next: { tool: 'mount_artifact', args: {} }, selfHeal: { code: 'ARTIFACT_SCHEMA_ERROR' } });
});

it('injects school-copilot natural-intent guidance and supports manage_activity schoolwork/overload discovery', async () => {
  const seenSystems: string[] = [];
  const calls: Array<{ name: string; args: ToolArgs }> = [];
  const host = binding(async (name, args) => {
    calls.push({ name, args });
    return { ok: true, data: { status: 'saved', ruleId: '01M7WXCJFCDRQA3J4WW4HKBB2W', rev: 1 } };
  });
  provider((body, round) => {
    if (round === 0) {
      seenSystems.push(...body.messages.filter(m => m.role === 'system').map(m => m.content));
      return [['manage_activity', { action: 'reconcile_schoolwork', topic: '导数单调性大卷', minutes: 30 }]];
    }
    return undefined;
  });
  await turn(host);
  expect(seenSystems).toContain(companionSchoolCopilotGuidance);
  expect(calls).toEqual([{ name: 'manage_activity', args: { action: 'reconcile_schoolwork', topic: '导数单调性大卷', minutes: 30 } }]);
  expect(toolCallSummary('manage_activity', { action: 'reconcile_schoolwork', topic: '导数单调性大卷' })).toBe('导数单调性大卷');
  expect(toolCallSummary('manage_activity', { action: 'report_overload', sentence: '发烧缺课两天' })).toBe('发烧缺课两天');

  const artifact = {
    type: 'function' as const,
    function: { name: 'mount_artifact', description: 'mount', parameters: { type: 'object', properties: {} } },
  };
  const discoverableTurn = createLearningTurnAdapter(
    { ...host, definitions: learningHostDefinitions(false, ['tutoring'], artifact) },
    model,
  );
  expect(discoverableTurn.discoverable.map(d => d.function.name)).toEqual(['query_learner_model', 'manage_activity']);
  expect(discoverableTurn.resident.map(d => d.function.name)).toEqual(names.map(n => n === 'manage_activity' ? 'mount_artifact' : n));
  expect((await discoverableTurn.registry.findTools('manage_activity')).matchedNames).toEqual(['manage_activity']);
  expect((await discoverableTurn.registry.findTools('校内作业核销')).matchedNames).toContain('manage_activity');
  expect((await discoverableTurn.registry.findTools('过载缺课保护')).matchedNames).toContain('manage_activity');
});

it('records successfully activated companion skills through the runner on the matching round', async () => {
  const activated: string[][] = [];
  provider((_, round) => round === 0 ? [['read_skill', { name: 'companion' }]] : undefined);
  await runCompanionAgent([{ role: 'user', content: '举个例子。' }], {
    ...deps, learningTools: binding(async () => ({ ok: true, data: {} })),
    onRound: telemetry => activated.push([...(telemetry.activatedSkills ?? [])]),
  });
  expect(activated).toEqual([['companion'], []]);
});
