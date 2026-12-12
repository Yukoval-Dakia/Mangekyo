import { describe, expect, it, vi } from 'vitest';
import { parseSkillMarkdown, projectPlaybookToSkill, renderAvailableSkillsCatalog } from '@mangekyo/contracts/skill-spec';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import {
  AgentBudgets, runAgent, runAgentStep, runStructuredSkill, runSubagent, SkillRegistry, ToolRegistry, UsageAggregator,
  type AgentHarnessHooks, type AgentSpec, type EffectLedgerPort, type StructuredSkillSpec,
} from './index.ts';

const provider = { baseUrl: 'https://api.example.com/v1', model: 'auto/deepseek-v4.1-flash' };

describe('ADR-0015 AgentHarness v2 & Standard SKILL.md', () => {
  it('names the four existing round, tool and ledger stride budgets without overriding the single-shot stride', () => {
    expect(AgentBudgets).toEqual({
      default: { maxRounds: 20, toolCallBudget: 12, stride: 16 },
      singleShot: { maxRounds: 2, toolCallBudget: 1 },
      companionBrief: { maxRounds: 7, toolCallBudget: 6, stride: 8 },
      companionFull: { maxRounds: 13, toolCallBudget: 12, stride: 16 },
    });
  });

  it('supports 3-level SKILL.md progressive disclosure, Playbook projection, and traversal blocking', async () => {
    const doc = parseSkillMarkdown(`---
name: physics-fbd
title: 受力分析工作法
category: bridge_extend
role: primary
description: 力学受力分析卡壳时加载，按隔离体与牛顿定律逐步核查。
allowed-tools: [mount_artifact, run_calculation]
metadata:
  domain: physics
---

先选研究对象，再按重力→弹力→摩擦力顺序画隔离体受力图。
`);
    expect(doc.frontmatter).toMatchObject({
      name: 'physics-fbd',
      title: '受力分析工作法',
      allowedTools: ['mount_artifact', 'run_calculation'],
      metadata: { domain: 'physics' },
    });

    const skills = new SkillRegistry();
    skills.registerDocument(doc, {
      resources: new Map([['references/checklist.md', '# 核对清单\n1. 检查施力物体']]),
    });
    skills.registerPlaybook({
      id: 'PB_01',
      name: '斜面分解防错法',
      goal: '斜面受力先定坐标系再正交分解',
      strategySteps: ['沿斜面建 x 轴', '垂直斜面建 y 轴'],
      version: 2,
    });

    const catalog = skills.renderCatalog();
    expect(catalog).toContain('<available_skills>');
    expect(catalog.indexOf('physics-fbd')).toBeLessThan(catalog.indexOf('playbook-pb-01'));
    expect(skills.readResource('physics-fbd', '../secret.md').ok).toBe(false);
    expect(skills.readResource('physics-fbd', '/etc/passwd').ok).toBe(false);

    let round = 0;
    const res = await runAgent(
      {
        id: 'skill-pd-test',
        skills,
        buildInitialMessages: q => [
          { role: 'system', content: catalog, cache: 'static' },
          { role: 'user', content: q },
        ],
        finalize: s => s.lastText,
      },
      '斜面受力怎么画？',
      {
        provider,
        transport: async (_ep, body) => {
          const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
          if (round === 0) {
            round += 1;
            return {
              model: provider.model,
              toolCalls: [{ id: 's1', type: 'function', function: { name: 'read_skill', arguments: '{"name":"physics-fbd"}' } }],
            };
          }
          if (round === 1) {
            round += 1;
            const loaded = JSON.parse(parsed.messages.at(-1)!.content);
            expect(loaded).toMatchObject({ ok: true, name: 'physics-fbd', resources: ['references/checklist.md'] });
            return {
              model: provider.model,
              toolCalls: [{
                id: 's2', type: 'function',
                function: { name: 'read_skill_resource', arguments: '{"name":"physics-fbd","path":"references/checklist.md"}' },
              }],
            };
          }
          expect(parsed.messages.at(-1)!.content).toContain('检查施力物体');
          return { model: provider.model, content: '已按隔离体清单完成受力分析。' };
        },
      },
    );

    expect(res.output).toBe('已按隔离体清单完成受力分析。');
    expect(res.state.activatedSkills).toEqual(['physics-fbd']);
    expect(res.state.roundTelemetry?.[0]?.activatedSkills).toEqual(['physics-fbd']);
    expect(projectPlaybookToSkill({ id: 'x', name: '策略', strategySteps: ['步骤1'] }).body).toContain('不得覆盖宪法安全');
    expect(renderAvailableSkillsCatalog([])).toBe('');
  });

  it('enforces native OpenAI json_schema & Anthropic forced tool_choice with HTTP 400 fallback', async () => {
    const schemaSpec: StructuredSkillSpec<string, { score: number }> = {
      id: 'grade-json',
      jsonSchema: {
        name: 'grade_output',
        schema: { type: 'object', properties: { score: { type: 'integer' } }, required: ['score'], additionalProperties: false },
      },
      buildPrompt: q => [{ role: 'user', content: q }],
      parse: obj => ({ score: Number(obj.score) }),
    };

    const openAiBodies: Array<Record<string, unknown>> = [];
    const oaRes = await runStructuredSkill(schemaSpec, '打分', {
      provider,
      transport: async (_ep, body) => {
        openAiBodies.push(JSON.parse(body));
        return { model: provider.model, content: '{"score":95}' };
      },
    });
    expect(oaRes.output.score).toBe(95);
    expect(openAiBodies[0]?.response_format).toMatchObject({ type: 'json_schema', json_schema: { name: 'grade_output', strict: true } });

    const anthropicBodies: Array<Record<string, unknown>> = [];
    const antRes = await runStructuredSkill(schemaSpec, '打分', {
      provider: { baseUrl: 'https://api.anthropic.test/v1', protocol: 'anthropic', model: 'claude-sonnet-5' },
      transport: async (_ep, body) => {
        anthropicBodies.push(JSON.parse(body));
        return {
          model: 'claude-sonnet-5',
          toolCalls: [{ id: 'tu1', type: 'function', function: { name: 'grade_output', arguments: '{"score":88}' } }],
        };
      },
    });
    expect(antRes.output.score).toBe(88);
    expect(anthropicBodies[0]?.tool_choice).toEqual({ type: 'function', function: { name: 'grade_output' } });

    let fallbackAttempts = 0;
    const fbRes = await runStructuredSkill(schemaSpec, '打分', {
      provider,
      transport: async (_ep, body) => {
        fallbackAttempts += 1;
        const parsed = JSON.parse(body) as { response_format?: unknown };
        if (parsed.response_format) return { rejectedHttpStatus: 400, rejectedReason: 'json_schema unsupported' };
        return { model: provider.model, content: '```json\n{"score":77}\n```' };
      },
    });
    expect(fallbackAttempts).toBe(2);
    expect(fbRes.output.score).toBe(77);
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
          if (round === 1) return { model: provider.model, toolCalls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"mode":"bad"}' } }] };
          if (round === 2) return { model: provider.model, toolCalls: [{ id: 'c2', type: 'function', function: { name: 'lookup', arguments: '{"id":"boom"}' } }] };
          if (round <= 5) return { model: provider.model, toolCalls: [{ id: `c${round}`, type: 'function', function: { name: 'lookup', arguments: '{"id":"same"}' } }] };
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

  it('preserves OpenAI reasoning_content within same user turn, auto-continues truncated output, and wraps up gracefully on budget cap', async () => {
    const tools = new ToolRegistry({
      specs: [{
        name: 'echo',
        description: 'echo',
        parameters: { type: 'object', properties: { v: { type: 'string' } }, required: ['v'] },
        access: 'read',
        label: 'echo',
        execute: async a => String(a.v),
      }],
    });
    const seenAssistantWire: Array<Record<string, unknown>> = [];
    let r = 0;
    const res = await runAgent(
      {
        id: 'reasoning-budget-test',
        toolCallBudget: 1,
        maxContinuations: 1,
        buildInitialMessages: () => [{ role: 'user', content: '执行并回答' }],
        tools: () => tools,
        finalize: s => s.lastText,
      },
      null,
      {
        provider,
        transport: async (_ep, body) => {
          const parsed = JSON.parse(body) as { messages: Array<Record<string, unknown>>; tools?: unknown[] };
          for (const m of parsed.messages) if (m.role === 'assistant') seenAssistantWire.push(m);
          r += 1;
          if (r === 1) {
            return {
              model: provider.model,
              reasoningContent: '内部推理链 A',
              toolCalls: [
                { id: 't1', type: 'function', function: { name: 'echo', arguments: '{"v":"one"}' } },
                { id: 't2', type: 'function', function: { name: 'echo', arguments: '{"v":"two"}' } },
              ],
            };
          }
          if (r === 2) {
            expect(parsed.tools).toBeUndefined();
            return { model: provider.model, truncated: true, content: '前半段答案，' };
          }
          return { model: provider.model, content: '后半段补全。' };
        },
      },
    );

    expect(res.output).toBe('前半段答案，后半段补全。');
    expect(res.state.lastTruncated).toBe(false);
    expect(seenAssistantWire[0]?.reasoning_content).toBe('内部推理链 A');
    // After a new user message (continuation nudge), earlier assistant reasoning_content is omitted per DeepSeek spec
    expect(seenAssistantWire.at(-1)?.reasoning_content).toBeUndefined();
  });

  it('persists committed compaction checkpoints without prefix churn and restores archived handles across single_step', async () => {
    const compactor = vi.fn(async () => '- 目标：核查 01M7WXCJFCDRQA3J4WW4HKBB2W\n- 下一步：给出结论');
    const onCompaction = vi.fn();
    const seenPrefixes: string[] = [];
    const tools = new ToolRegistry({
      specs: [{
        name: 'big_read',
        description: 'big read',
        parameters: { type: 'object', properties: {} },
        access: 'read',
        label: '大读',
        execute: async (_a, ctx) => ctx.archive.publish('big_read', ctx.step, 'PAYLOAD_START_' + 'X'.repeat(10_000) + '_END'),
      }],
    });

    const spec: AgentSpec<null, string> = {
      id: 'step-archive-compact',
      compactor,
      hooks: { onCompaction },
      buildInitialMessages: () => [
        { role: 'system', content: '恒定宪法' },
        ...Array.from({ length: 10 }, (_, i) => ([
          { role: 'user' as const, content: `历史问 ${i} ` + '能量守恒与动量定理分析。'.repeat(22) },
          { role: 'assistant' as const, content: `历史答 ${i} ` + '先检查外力冲量与做功条件。'.repeat(22) },
        ])).flat(),
        { role: 'user', content: '读取大结果并打开' },
      ],
      tools: () => tools,
      finalize: s => s.lastText,
    };
    const tightProvider = {
      ...provider,
      capabilities: { contextWindow: 4_096, maxOutputTokens: 1_024, autoCompactTokenLimit: 2_200, supportsVision: false, supportsReasoning: false, supportsTools: true },
    };

    let handle = '';
    const transport: CompletionTransport = async (_ep, body) => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: string }> };
      seenPrefixes.push(JSON.stringify(parsed.messages.slice(0, 2)));
      const last = parsed.messages.at(-1)!;
      if (last.role === 'user') {
        return { model: provider.model, toolCalls: [{ id: 'b1', type: 'function', function: { name: 'big_read', arguments: '{}' } }] };
      }
      const toolJson = JSON.parse(last.content) as { handle?: string; text?: string };
      if (toolJson.handle && !toolJson.text) {
        handle = toolJson.handle;
        return {
          model: provider.model,
          toolCalls: [{ id: 'b2', type: 'function', function: { name: 'open_tool_result', arguments: JSON.stringify({ handle, start: 0 }) } }],
        };
      }
      expect(toolJson.text).toContain('PAYLOAD_START_');
      return { model: provider.model, content: '跨步读取成功。' };
    };

    const s0 = await runAgentStep(null, spec, null, { provider: tightProvider, stepMode: 'single_step', transport });
    expect(s0.kind).toBe('continue');
    if (s0.kind !== 'continue') throw new Error('expected continue');
    const serialized0 = JSON.parse(JSON.stringify(s0.state));
    const s1 = await runAgentStep(serialized0, spec, null, { provider: tightProvider, stepMode: 'single_step', transport });
    expect(s1.kind).toBe('continue');
    if (s1.kind !== 'continue') throw new Error('expected continue');
    const serialized1 = JSON.parse(JSON.stringify(s1.state));
    const s2 = await runAgentStep(serialized1, spec, null, { provider: tightProvider, stepMode: 'single_step', transport });
    expect(s2.kind).toBe('done');
    if (s2.kind !== 'done') throw new Error('expected done');

    expect(s2.result.output).toBe('跨步读取成功。');
    expect(compactor).toHaveBeenCalledTimes(1);
    expect(onCompaction).toHaveBeenCalledTimes(1);
    // Prefix (system + committed checkpoint summary) stays byte-for-byte identical across steps 0, 1, 2!
    expect(seenPrefixes[1]).toBe(seenPrefixes[0]);
    expect(seenPrefixes[2]).toBe(seenPrefixes[0]);
  });

  it('rejects discovery and proxy calls outside the subagent allowlist', async () => {
    const execute = vi.fn(async () => 'private');
    const lookup = { name: 'lookup', description: 'lookup', parameters: {}, access: 'read' as const, label: '查询', execute };
    const parentTools = new ToolRegistry({
      specs: [lookup, { ...lookup, name: 'detail', discoverable: true }],
    });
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

  it('runs isolated runSubagent with allowlisted tools, child EffectLedger, Hooks & per-round telemetry', async () => {
    const parentTools = new ToolRegistry({
      specs: [
        { name: 'read_safe', description: 'safe read', parameters: { type: 'object', properties: {} }, access: 'read', label: '只读', execute: async () => 'safe-data' },
        { name: 'write_danger', description: 'write', parameters: { type: 'object', properties: {} }, access: 'serial', label: '写入', execute: async () => 'mutated' },
      ],
    });
    const ledgerProviders: string[] = [];
    const ledger: EffectLedgerPort = {
      async runEffect(req, invoke) {
        ledgerProviders.push(req.provider);
        return invoke(`sub-${req.index}`);
      },
    };
    const hookEvents: string[] = [];
    const hooks: AgentHarnessHooks = {
      beforeModelCall: ({ round }) => { hookEvents.push(`beforeModel:${round}`); },
      afterModelCall: ({ round, telemetry }) => { hookEvents.push(`afterModel:${round}:tools=${telemetry.toolCalls.length}`); },
      beforeToolCall: ({ name }) => {
        hookEvents.push(`beforeTool:${name}`);
        if (name === 'read_safe') return undefined;
        return { block: true, reason: '子智能体禁止写操作' };
      },
      afterToolCall: ({ name }) => { hookEvents.push(`afterTool:${name}`); },
    };

    const parentUsage = new UsageAggregator(provider.model);
    let round = 0;
    const subRes = await runSubagent(
      {
        id: 'researcher',
        buildInitialMessages: q => [{ role: 'user', content: q }],
        finalize: s => s.lastText,
      },
      '帮我只读调研',
      {
        provider,
        subagentId: 'r1',
        parentTools,
        allowedTools: ['read_safe'],
        budget: { maxRounds: 4, toolCallBudget: 2, timeoutMs: 10_000 },
        effectLedger: ledger,
        parentUsage,
        hooks,
        transport: async (_ep, body) => {
          const parsed = JSON.parse(body) as { tools?: Array<{ function: { name: string } }> };
          const offered = (parsed.tools ?? []).map(t => t.function.name);
          expect(offered).toContain('read_safe');
          expect(offered).not.toContain('write_danger');
          round += 1;
          if (round === 1) {
            return {
              model: provider.model,
              usage: { prompt_tokens: 100, completion_tokens: 20, cache_read_input_tokens: 80, cache_total_input_tokens: 100 },
              toolCalls: [{ id: 'sub-c1', type: 'function', function: { name: 'read_safe', arguments: '{}' } }],
            };
          }
          return {
            model: provider.model,
            usage: { prompt_tokens: 120, completion_tokens: 30, cache_read_input_tokens: 100, cache_total_input_tokens: 120 },
            content: '调研完成：safe-data',
          };
        },
      },
    );

    expect(subRes.output).toBe('调研完成：safe-data');
    expect(subRes.telemetry).toHaveLength(2);
    expect(subRes.telemetry[0]?.cacheHitRate).toBeCloseTo(0.8);
    expect(subRes.telemetry[0]?.toolCalls[0]).toMatchObject({ name: 'read_safe', status: 'done' });
    expect(ledgerProviders.every(p => p.startsWith('subagent:r1:'))).toBe(true);
    expect(parentUsage.finish().inputTokens).toBe(220);
    expect(hookEvents).toEqual(['beforeModel:0', 'beforeTool:read_safe', 'afterTool:read_safe', 'afterModel:0:tools=1', 'beforeModel:1', 'afterModel:1:tools=0']);
  });
});
