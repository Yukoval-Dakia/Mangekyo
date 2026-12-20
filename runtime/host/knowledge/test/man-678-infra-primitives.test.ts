import { describe, expect, it } from 'vitest';
import { estimateTokenCount, estimateTokenTenths } from '@mangekyo/contracts';
import { estimateTokens } from '@mangekyo/executor-agent-platform';
import {
  inferModelCapabilities, parseDiscoveredModel, resolveModelCapabilities,
} from '@mangekyo/executor-llm-transport/discovery';
import { checkRouteCapability, resolveModelMaxOutputTokens } from '@mangekyo/executor-llm-transport/routing';
import { flatten } from '@mangekyo/executor-llm-transport/settings';
import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import { formatPersonaPrompt } from '@mangekyo/module-companion/views/persona';
import { estimateBlockTokens, estimateScoutTokens } from '@mangekyo/module-companion/views/recall-budget';
import { studioJitCounter } from '../learner-context.ts';

const samples = ['hello world', '课堂里的公式 a+b=1', '😀 emoji', ''];
const baseUrl = 'https://example.test/v1';

describe('MAN-678 unified token estimator', () => {
  it('counts code points deterministically in integer tenths', () => {
    expect([estimateTokenTenths('ab中😀'), estimateTokenCount('abcd'), estimateTokenCount('中文'), estimateTokenCount('')])
      .toEqual([38, 2, 3, 0]);
    for (const text of samples) {
      const tenths = estimateTokenTenths(text);
      expect([Number.isSafeInteger(tenths), estimateTokenCount(text)]).toEqual([true, Math.ceil(tenths / 10)]);
    }
  });

  it('routes context, budget, persona, learner-context and wire estimators through contracts', () => {
    for (const text of samples) {
      const expected = estimateTokenCount(text);
      expect([estimateTokens(text), estimateScoutTokens(text), estimateBlockTokens(text)])
        .toEqual([expected, expected, text.trim() ? estimateTokenCount(text.trim()) : 0]);
    }
    const persona = { addressAs: '小林', note: '少用感叹号' };
    const full = formatPersonaPrompt(persona);
    expect(formatPersonaPrompt(persona, estimateTokenCount(full))).toBe(full);
    expect(formatPersonaPrompt(persona, estimateTokenCount(full) - 1)).not.toBe(full);
    const settings = { activeProviderId: 'p', baseUrl, model: 'm', protocol: 'openai' as const, reasoningEffort: 'default' };
    const route = { endpoint: `${baseUrl}/chat/completions`, model: 'm', protocol: 'openai' as const };
    const tokenizer = studioJitCounter([], settings)!.tokenizer;
    for (const text of samples) {
      const count = estimateTokenCount(text);
      expect([tokenizer.countTextTokens(text, route), tokenizer.countInputTokens([{ role: 'user', content: text }], route)])
        .toEqual([count + 4, count + 20]);
    }
    const large = 'a'.repeat(9_000);
    const caps = {
      contextWindow: 4096, maxOutputTokens: 2048,
      supportsVision: false, supportsReasoning: false, supportsTools: true,
    };
    const prompt = JSON.stringify([[{ role: 'user', content: large }], null]);
    const expected = Math.max(256, Math.min(2048, 4096 - estimateTokenCount(prompt)));
    const cappedRoute = { baseUrl, model: 'gpt-4o', capabilities: caps };
    expect(resolveModelMaxOutputTokens(cappedRoute, { messages: [{ role: 'user', content: large }] })).toBe(expected);
  });

  it('applies the shared estimator to recall token budgets', async () => {
    const point = {
      lane: 'hard' as const, topic: 'goal' as const, text: '保持中文估算 abc', state: 's', why: 'w',
      sourceRefs: [{ id: 'fact-1', rev: 1 }], factRef: { id: 'fact-1', rev: 1 }, priority: 1, truncated: false,
    };
    const witness = { id: 'fact-1', rev: 1, epoch: 'epoch-1', type: 'learner.preference', mode: 'following' as const };
    const rendered = JSON.stringify({ keypoints: [{
      lane: 'hard', topic: 'goal', text: point.text, state: 's', why: 'w',
      sourceRefs: point.sourceRefs, factRef: point.factRef, truncated: false, channelBadge: 'directive',
    }] });
    const budget = estimateTokenCount(rendered);
    const tx = { learner: 'learner-1', query: async <Row>() => ({ rows: [] as readonly Row[] }) };
    const none = async () => undefined;
    const ports = { held: new Set<string>(), openNode: none, openEdge: none, openCandidate: none };
    const run = (tokenBudget: number) => recallStudy(tx, {
      scene: 'companion_turn', query: '', anchors: [], tokenBudget, hard: [{ point, witnesses: [witness] }],
    }, ports);
    const [fit, limited] = [await run(budget), await run(budget - 1)];
    expect([fit.packet.regions.keypoints?.length, limited.packet.regions.keypoints, limited.packet.omissions])
      .toMatchObject([1, undefined, expect.arrayContaining([expect.objectContaining({ cause: 'budget', count: 1 })])]);
  });
});

describe('MAN-678 explicit model capability precedence', () => {
  it('prefers catalog metadata and configured overrides over fragile name regexes', () => {
    const explicit = { contextWindow: 4096, maxOutputTokens: 512,
      supportsVision: false, supportsReasoning: true, supportsTools: false };
    const configured = { ...explicit, source: 'manual', capabilitiesSource: 'configured' };
    const stored = { activeProviderId: 'p', mcpServers: [], allowSearch: false, providers: [{
      id: 'p', label: 'p', baseUrl, protocol: 'openai' as const, model: 'gpt-4o',
      reasoningEffort: 'default', apiKey: '', capabilities: { ...explicit, source: 'manual' as const },
    }] };
    expect([
      inferModelCapabilities('gpt-4o', 'openai'),
      inferModelCapabilities('mystery-vision-reasoner-gemini-claude-1m-vl', 'openai'),
      parseDiscoveredModel({ id: 'mystery-vision-vl' })?.capabilities,
      parseDiscoveredModel({ id: 'mystery-vision-vl', context_window: 32_000 })?.capabilities,
      parseDiscoveredModel({ id: 'gpt-4o' })?.capabilities.capabilitiesSource,
      resolveModelCapabilities('gpt-4o', 'openai', explicit),
      checkRouteCapability({ model: 'gpt-4o', capabilities: explicit }, { vision: true }).ok,
      checkRouteCapability({ model: 'mystery-vision-vl', capabilities: { ...explicit, supportsVision: true } },
        { vision: true }).ok,
      resolveModelMaxOutputTokens({ baseUrl, model: 'gpt-4o', capabilities: explicit }, { explicitCap: 4096 }),
      resolveModelMaxOutputTokens({ baseUrl, model: 'gpt-4o' }, { explicitCap: 4096 }),
      flatten(stored).capabilities,
    ]).toMatchObject([
      { contextWindow: 128_000, maxOutputTokens: 16_384, supportsVision: true,
        supportsReasoning: false, capabilitiesSource: 'catalog' },
      { contextWindow: 128_000, maxOutputTokens: 8_192, supportsVision: false,
        supportsReasoning: false, capabilitiesSource: 'inferred' },
      { supportsVision: false, supportsReasoning: false, capabilitiesSource: 'inferred' },
      { contextWindow: 32_000, source: 'endpoint', capabilitiesSource: 'configured' },
      'catalog', configured, false, true, 512, 4096, configured,
    ]);
  });

  it('recognizes catalogued vision variants without guessing unknown models', () => {
    for (const model of [
      'qwen-vl', 'qwen2-vl', 'qwen2.5-vl', 'qwen3-vl', 'qwen3-omni',
      'llama-3.2-vision', 'meta-llama/llama-3.2-11b-vision-instruct', 'deepseek-vl', 'kimi-vl', 'minimax-vl',
    ]) expect([inferModelCapabilities(model, 'openai'), checkRouteCapability({ model }, { vision: true }).ok])
      .toMatchObject([{ supportsVision: true, capabilitiesSource: 'catalog' }, true]);
    for (const model of ['qwen3', 'qwen2.5', 'llama-3.2', 'mystery-vl-vision-omni'])
      expect(inferModelCapabilities(model, 'openai')).toMatchObject({
        supportsVision: false, capabilitiesSource: model.startsWith('mystery') ? 'inferred' : 'catalog',
      });
  });
});
