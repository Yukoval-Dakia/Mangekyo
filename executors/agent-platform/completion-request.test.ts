import { checkCompletionRequest, RouteCapabilityError } from '@mangekyo/executor-llm-transport';
import { describe, expect, it } from 'vitest';
import { assembleCompletionRequest, type CompletionRequest } from './completion-request.ts';
import { runStructuredSkill } from './structured-runner.ts';

describe('completion request budgeting', () => {
  const contextWindow = 1_048_576;
  const provider = {
    baseUrl: 'https://api.example.com/v1',
    model: 'group/powerful',
    capabilities: {
      contextWindow,
      maxOutputTokens: contextWindow,
      supportsVision: true,
      supportsReasoning: true,
      supportsTools: true,
    },
  };
  const messages = [{ role: 'user', content: 'Prepare a study plan.' }];
  const tools = [{
    type: 'function',
    function: { name: 'read_notes', description: 'Read study notes', parameters: { type: 'object' } },
  }];

  it('assembles a valid cold-start request with tools and a capped output', () => {
    const body = assembleCompletionRequest({ provider, messages, tools });

    expect(JSON.parse(body)).toMatchObject({ tools, max_tokens: 65_536 });
    expect(() => checkCompletionRequest(provider, body)).not.toThrow();
  });

  it('reduces output headroom for both tool definitions and response schemas', () => {
    const providerWithSmallWindow = {
      ...provider,
      capabilities: { ...provider.capabilities, contextWindow: 4_096, maxOutputTokens: 4_096 },
    };
    const prompt = [{ role: 'user', content: 'x'.repeat(10_800) }];
    const responseFormat: CompletionRequest['responseFormat'] = {
      type: 'json_schema',
      json_schema: { name: 'plan', schema: { type: 'object', description: 'x'.repeat(900) } },
    };
    const request = { provider: providerWithSmallWindow, messages: prompt };
    const plain = assembleCompletionRequest(request);
    const withTools = assembleCompletionRequest({ ...request, tools });
    const withSchema = assembleCompletionRequest({ ...request, tools, responseFormat });

    expect(JSON.parse(withTools).max_tokens).toBeLessThan(JSON.parse(plain).max_tokens);
    expect(JSON.parse(withSchema).max_tokens).toBeLessThan(JSON.parse(withTools).max_tokens);
    expect(() => checkCompletionRequest(providerWithSmallWindow, withSchema)).not.toThrow();
  });

  it('rejects input that exceeds the window even with default output', () => {
    const body = assembleCompletionRequest({ provider, messages: [{ role: 'user', content: 'x'.repeat(3_800_000) }], tools });

    expect(() => checkCompletionRequest(provider, body)).toThrow(RouteCapabilityError);
  });

  it('rejects an explicit output budget that would overflow the window', () => {
    const body = assembleCompletionRequest({ provider, messages, tools, explicitMaxTokens: contextWindow });

    expect(() => checkCompletionRequest(provider, body)).toThrow(RouteCapabilityError);
  });

  it('uses input headroom for a structured skill without an explicit budget', async () => {
    const contextWindow = 4_096;
    const prompt = [{ role: 'user' as const, content: 'x'.repeat(12_600) }];
    const result = await runStructuredSkill({
      id: 'study_plan',
      mode: 'background',
      buildPrompt: () => prompt,
      parse: output => output,
    }, null, {
      provider: { ...provider, capabilities: { ...provider.capabilities, contextWindow, maxOutputTokens: contextWindow } },
      transport: async (_url, body) => {
        expect(JSON.parse(body).max_tokens).toBe(256);
        return { content: '{"plan":"Read the notes"}' };
      },
    });

    expect(result.output).toEqual({ plan: 'Read the notes' });
  });
});
