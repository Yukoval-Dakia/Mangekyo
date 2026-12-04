import { describe, expect, it } from 'vitest';
import { computeContextBudget, manageAgentContextWindow, type ContextMessageLike } from '@mangekyo/executor-agent-platform';
import { discoverProviderModels, inferModelCapabilities, parseDiscoveredModel } from '@mangekyo/executor-llm-transport/discovery';
import { profileFor } from '@mangekyo/executor-llm-transport';
import { defaultStored, flatten, mergeSettings } from '@mangekyo/executor-llm-transport/settings';

describe('model-discovery & frontier context management', () => {
  it('discovers Magpie/OpenRouter/Anthropic models, merges endpoint metadata with catalog, and blocks unsafe URLs', async () => {
    await expect(discoverProviderModels({ baseUrl: 'http://evil.example.com/v1', protocol: 'openai' })).rejects.toThrow(/HTTPS/);

    const magpie = parseDiscoveredModel({
      id: 'auto/deepseek-v4.1-flash',
      display_name: 'DeepSeek V4.1 Flash',
      context_window: 1_048_000,
      max_output_tokens: 384_000,
      modalities: { input: ['text', 'image'], output: ['text'] },
      reasoning: true,
      reasoning_levels: ['medium', 'high', 'max'],
      tool_call: true,
    });
    expect(magpie?.capabilities).toMatchObject({
      contextWindow: 1_048_000,
      maxOutputTokens: 384_000,
      supportsVision: true,
      supportsReasoning: true,
      reasoningLevels: ['medium', 'high', 'max'],
      supportsTools: true,
      source: 'endpoint',
    });

    const bareOpenAi = inferModelCapabilities('openai/gpt-4.1-mini', 'openai');
    expect(bareOpenAi).toMatchObject({ contextWindow: 1_047_576, maxOutputTokens: 32_768, supportsVision: true, supportsReasoning: false, source: 'catalog' });

    const seen: { url: string; headers: Record<string, string> }[] = [];
    const discovered = await discoverProviderModels({
      baseUrl: 'https://api.anthropic.com',
      protocol: 'anthropic',
      apiKey: 'sk-ant-test',
      fetchImpl: (async (url, init) => {
        seen.push({ url: String(url), headers: init?.headers as Record<string, string> });
        return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', max_input_tokens: 200_000, max_tokens: 64_000 }] }), { status: 200 });
      }) as typeof fetch,
    });
    expect(seen[0]).toMatchObject({ url: 'https://api.anthropic.com/v1/models', headers: { 'x-api-key': 'sk-ant-test', 'anthropic-version': '2023-06-01' } });
    expect(discovered.models[0]?.capabilities).toMatchObject({ contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, source: 'endpoint' });

    const merged = mergeSettings(defaultStored('http://host.docker.internal:3425/v1', 'sk-vendor-secret'), {
      providers: [
        {
          id: 'default',
          vendorId: 'vendor-magpie',
          vendorName: 'Magpie',
          baseUrl: 'http://host.docker.internal:3425/v1',
          protocol: 'openai',
          model: 'gpt-4o',
          reasoningEffort: 'high',
          capabilities: { contextWindow: 128_000, maxOutputTokens: 16_384, supportsVision: true, supportsReasoning: false, supportsTools: true, source: 'endpoint' },
        },
        {
          id: 'model-2',
          vendorId: 'vendor-magpie',
          vendorName: 'Magpie',
          baseUrl: 'http://host.docker.internal:3425/v1',
          protocol: 'openai',
          model: 'group/powerful',
          reasoningEffort: 'high',
        },
      ],
      routes: { diagnostic: 'model-2', vision: 'default', background: 'default' },
      routeEfforts: { diagnostic: 'ultra', background: 'low' },
    });
    const flat = flatten(merged);
    expect(flat.capabilities?.contextWindow).toBe(128_000);
    expect(profileFor(flat).reasoningEffort).toBe('default');
    expect(merged.providers[1]?.apiKey).toBe('sk-vendor-secret');
    expect(flatten(merged, 'diagnostic')).toMatchObject({ model: 'group/powerful', reasoningEffort: 'ultra' });
    expect(flatten(merged, 'background')).toMatchObject({ model: 'gpt-4o', reasoningEffort: 'low' });
  });

  it('scales pure token budgets by model window and runs Stage-1 tool pruning + Stage-2 auto-compaction', () => {
    const small = computeContextBudget({ contextWindow: 16_384, maxOutputTokens: 4_096, supportsVision: false, supportsReasoning: false, supportsTools: true });
    const huge = computeContextBudget({ contextWindow: 1_048_000, maxOutputTokens: 128_000, supportsVision: true, supportsReasoning: true, supportsTools: true });
    expect(huge.historyTokenBudget).toBeGreaterThan(small.historyTokenBudget * 40);
    expect(huge.keepRecentTokens).toBeGreaterThan(small.keepRecentTokens * 10);

    const tinyCaps = { contextWindow: 4_096, maxOutputTokens: 1_024, autoCompactTokenLimit: 2_600, supportsVision: false, supportsReasoning: false, supportsTools: true };
    const toolHeavy: ContextMessageLike[] = [
      { role: 'system', content: '你是学习同伴。' },
      { role: 'user', content: '查一下错题。' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'read_workspace', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', name: 'read_workspace', content: '很长的工具原文内容。'.repeat(450) },
      { role: 'user', content: '继续分析下一题。' },
      { role: 'assistant', content: '好的，我们来看核心条件。' },
    ];
    const pruned = manageAgentContextWindow(toolHeavy, tinyCaps);
    expect(pruned.prunedToolMessages).toBe(1);
    expect(pruned.messages.find(m => m.tool_call_id === 'c1')?.content).toContain('较早工具输出已折叠');

    const overflowHistory: ContextMessageLike[] = [
      { role: 'system', content: '你是学习同伴。' },
      ...Array.from({ length: 14 }, (_, i) => ([
        { role: 'user' as const, content: `第 ${i + 1} 轮问题：` + '请详细推导能量守恒与动量守恒联立方程的边界条件。'.repeat(18) },
        { role: 'assistant' as const, content: `第 ${i + 1} 轮回答：` + '我们先列受力图并核对系统外力冲量是否为零。'.repeat(18) },
      ])).flat(),
    ];
    const compacted = manageAgentContextWindow(overflowHistory, tinyCaps);
    expect(compacted.compactedMessages).toBeGreaterThan(0);
    expect(compacted.messages[1]?.content).toContain('上下文自动压缩摘要');
    expect(compacted.messages.at(-1)?.content).toContain('第 14 轮回答');
  });
});
