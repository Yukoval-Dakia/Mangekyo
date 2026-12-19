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

describe('MAN-678 unified token estimator', () => {
  it('counts code points deterministically in integer tenths', () => {
    expect(estimateTokenTenths('ab中😀')).toBe(4 + 4 + 15 + 15);
    expect(estimateTokenCount('abcd')).toBe(2);
    expect(estimateTokenCount('中文')).toBe(3);
    expect(estimateTokenCount('')).toBe(0);
    for (const text of samples) {
      const tenths = estimateTokenTenths(text);
      expect(Number.isSafeInteger(tenths)).toBe(true);
      expect(estimateTokenCount(text)).toBe(Math.ceil(tenths / 10));
    }
  });

  it('routes context, budget, persona, learner-context and wire estimators through contracts', () => {
    for (const text of samples) {
      expect(estimateTokens(text)).toBe(estimateTokenCount(text));
      expect(estimateScoutTokens(text)).toBe(estimateTokenCount(text));
      expect(estimateBlockTokens(text)).toBe(text.trim() ? estimateTokenCount(text.trim()) : 0);
    }
    const persona = { addressAs: '小林', note: '少用感叹号' };
    const full = formatPersonaPrompt(persona);
    expect(formatPersonaPrompt(persona, estimateTokenCount(full))).toBe(full);
    expect(formatPersonaPrompt(persona, estimateTokenCount(full) - 1)).not.toBe(full);
    const settings = {
      activeProviderId: 'p', baseUrl: 'https://example.test/v1', model: 'm',
      protocol: 'openai' as const, reasoningEffort: 'default',
    };
    const route = { endpoint: 'https://example.test/v1/chat/completions', model: 'm', protocol: 'openai' as const };
    const counter = studioJitCounter([], settings);
    if (!counter) throw new Error('default JIT counter missing');
    const tokenizer = counter.tokenizer;
    for (const text of samples) {
      expect(tokenizer.countTextTokens(text, route)).toBe(estimateTokenCount(text) + 4);
      expect(tokenizer.countInputTokens([{ role: 'user', content: text }], route))
        .toBe(estimateTokenCount(text) + 20);
    }
    const large = 'a'.repeat(9_000);
    const caps = {
      contextWindow: 4096, maxOutputTokens: 2048, supportsVision: false,
      supportsReasoning: false, supportsTools: true,
    };
    const prompt = JSON.stringify([[{ role: 'user', content: large }], null]);
    const expected = Math.max(256, Math.min(2048, 4096 - estimateTokenCount(prompt)));
    expect(resolveModelMaxOutputTokens({
      baseUrl: 'https://example.test/v1', model: 'gpt-4o', capabilities: caps,
    }, { messages: [{ role: 'user', content: large }] })).toBe(expected);
  });

  it('applies the shared estimator to recall token budgets', async () => {
    const point = {
      lane: 'hard' as const, topic: 'goal' as const, text: '保持中文估算 abc',
      state: 's', why: 'w',
      sourceRefs: [{ id: 'fact-1', rev: 1 }], factRef: { id: 'fact-1', rev: 1 },
      priority: 1, truncated: false,
    };
    const witness = { id: 'fact-1', rev: 1, epoch: 'epoch-1', type: 'learner.preference', mode: 'following' as const };
    const rendered = JSON.stringify({ keypoints: [{
      lane: 'hard', topic: 'goal', text: point.text, state: 's', why: 'w',
      sourceRefs: point.sourceRefs, factRef: point.factRef, truncated: false, channelBadge: 'directive',
    }] });
    const budget = estimateTokenCount(rendered);
    const tx = {
      learner: 'learner-1',
      query: async <Row>() => ({ rows: [] as readonly Row[] }),
    };
    const ports = {
      held: new Set<string>(),
      openNode: async () => undefined,
      openEdge: async () => undefined,
      openCandidate: async () => undefined,
    };
    const run = (tokenBudget: number) => recallStudy(tx, {
      scene: 'companion_turn', query: '', anchors: [], tokenBudget, hard: [{ point, witnesses: [witness] }],
    }, ports);
    expect((await run(budget)).packet.regions.keypoints).toHaveLength(1);
    const limited = await run(budget - 1);
    expect(limited.packet.regions.keypoints).toBeUndefined();
    expect(limited.packet.omissions).toContainEqual(expect.objectContaining({ cause: 'budget', count: 1 }));
  });
});

describe('MAN-678 explicit model capability precedence', () => {
  it('prefers catalog metadata and configured overrides over fragile name regexes', () => {
    expect(inferModelCapabilities('gpt-4o', 'openai')).toMatchObject({
      contextWindow: 128_000, maxOutputTokens: 16_384,
      supportsVision: true, supportsReasoning: false, capabilitiesSource: 'catalog',
    });
    expect(inferModelCapabilities('mystery-vision-reasoner-gemini-claude-1m-vl', 'openai')).toMatchObject({
      contextWindow: 128_000, maxOutputTokens: 8_192,
      supportsVision: false, supportsReasoning: false, capabilitiesSource: 'inferred',
    });
    expect(parseDiscoveredModel({ id: 'mystery-vision-vl' })?.capabilities).toMatchObject({
      supportsVision: false, supportsReasoning: false, capabilitiesSource: 'inferred',
    });
    expect(parseDiscoveredModel({ id: 'mystery-vision-vl', context_window: 32_000 })?.capabilities).toMatchObject({
      contextWindow: 32_000, source: 'endpoint', capabilitiesSource: 'configured',
    });
    expect(parseDiscoveredModel({ id: 'gpt-4o' })?.capabilities.capabilitiesSource).toBe('catalog');
    const explicit = {
      contextWindow: 4096, maxOutputTokens: 512, supportsVision: false,
      supportsReasoning: true, supportsTools: false,
    };
    expect(resolveModelCapabilities('gpt-4o', 'openai', explicit)).toMatchObject({
      ...explicit, source: 'manual', capabilitiesSource: 'configured',
    });
    expect(checkRouteCapability({ model: 'gpt-4o', capabilities: explicit }, { vision: true }).ok).toBe(false);
    expect(checkRouteCapability({
      model: 'mystery-vision-vl', capabilities: { ...explicit, supportsVision: true },
    }, { vision: true }).ok).toBe(true);
    expect(resolveModelMaxOutputTokens({
      baseUrl: 'https://example.test/v1', model: 'gpt-4o', capabilities: explicit,
    }, { explicitCap: 4096 })).toBe(512);
    expect(resolveModelMaxOutputTokens({
      baseUrl: 'https://example.test/v1', model: 'gpt-4o',
    }, { explicitCap: 4096 })).toBe(4096);
    const stored = {
      providers: [{
        id: 'p', label: 'p', baseUrl: 'https://example.test/v1', protocol: 'openai' as const,
        model: 'gpt-4o', reasoningEffort: 'default', apiKey: '',
        capabilities: { ...explicit, source: 'manual' as const },
      }],
      activeProviderId: 'p', mcpServers: [], allowSearch: false,
    };
    expect(flatten(stored).capabilities).toMatchObject({
      ...explicit, source: 'manual', capabilitiesSource: 'configured',
    });
  });

  it('recognizes catalogued vision variants without guessing unknown models', () => {
    const visionModels = [
      'qwen-vl', 'qwen2-vl', 'qwen2.5-vl', 'qwen3-vl', 'qwen3-omni',
      'llama-3.2-vision', 'meta-llama/llama-3.2-11b-vision-instruct',
      'deepseek-vl', 'kimi-vl', 'minimax-vl',
    ];
    for (const model of visionModels) {
      expect(inferModelCapabilities(model, 'openai')).toMatchObject({
        supportsVision: true, capabilitiesSource: 'catalog',
      });
      expect(checkRouteCapability({ model }, { vision: true }).ok).toBe(true);
    }
    for (const model of ['qwen3', 'qwen2.5', 'llama-3.2', 'mystery-vl-vision-omni']) {
      expect(inferModelCapabilities(model, 'openai')).toMatchObject({
        supportsVision: false,
        capabilitiesSource: model.startsWith('mystery') ? 'inferred' : 'catalog',
      });
    }
  });
});
