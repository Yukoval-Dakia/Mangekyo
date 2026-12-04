import { describe, expect, it, vi } from 'vitest';
import {
  anthropicRequestBody,
  classifyFatalProviderError,
  createStreamWatchdog,
  DEFAULT_IDLE_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_MS,
  DEFAULT_TTFT_MS,
  LlmTransportError,
  parseDiscoveredModel,
  postWatchedCompletion,
  profileFor,
  retryBackoffMs,
  runWithWatchdog,
  TeachingError,
} from './index.ts';

describe('@mangekyo/executor-llm-transport', () => {
  it('enforces TTFT 90s / idle 60s defaults, 5x exponential backoff, and watchdog timeouts', async () => {
    expect(DEFAULT_TTFT_MS).toBe(90_000);
    expect(DEFAULT_IDLE_MS).toBe(60_000);
    expect(DEFAULT_MAX_RETRIES).toBe(5);
    expect(DEFAULT_RETRY_BASE_MS).toBe(1_000);

    const wd = createStreamWatchdog();
    expect(wd.ttftMs).toBe(90_000);
    expect(wd.idleMs).toBe(60_000);
    expect(wd.phase()).toBe('ttft');
    wd.touch();
    expect(wd.phase()).toBe('idle');
    wd.dispose();

    const shortTtft = createStreamWatchdog({ ttftMs: 15, idleMs: 25 });
    await expect(
      runWithWatchdog(new Promise(() => {}), shortTtft, (r, m) => new LlmTransportError('provider_timeout', `${r}:${m}`)),
    ).rejects.toThrow(/^ttft:/);

    const shortIdle = createStreamWatchdog({ ttftMs: 50, idleMs: 15 });
    shortIdle.touch();
    await expect(
      runWithWatchdog(new Promise(() => {}), shortIdle, (r, m) => new LlmTransportError('provider_timeout', `${r}:${m}`)),
    ).rejects.toThrow(/^idle:/);

    const delays = [1, 2, 3, 4, 5].map(attempt => retryBackoffMs(attempt, DEFAULT_RETRY_BASE_MS));
    expect(delays[0]).toBeGreaterThanOrEqual(850);
    expect(delays[0]).toBeLessThanOrEqual(1150);
    expect(delays[4]).toBeLessThanOrEqual(15_000);
    expect(delays[3]!).toBeGreaterThan(delays[0]! * 4);
    expect(retryBackoffMs(1, 1000, '3')).toBe(3000);
  });

  it('fast-fails 401/402/403 and billing/auth error patterns without retrying', async () => {
    expect(classifyFatalProviderError(401, 'bad key')).toContain('HTTP 401');
    expect(classifyFatalProviderError(402, '')).toContain('HTTP 402');
    expect(classifyFatalProviderError(403, '')).toContain('HTTP 403');
    expect(classifyFatalProviderError(500, 'insufficient_quota on account')).toContain('余额或额度不足');
    expect(classifyFatalProviderError(500, 'invalid_api_key provided')).toContain('鉴权或权限不足');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'insufficient_quota' } }), { status: 402 }),
    );
    try {
      const outcome = await postWatchedCompletion(
        'https://example.com/v1/chat/completions',
        new Headers({ 'content-type': 'application/json' }),
        '{}',
        { maxRetries: 5 },
        undefined,
        async () => ({ content: 'ok' }),
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({ rejectedHttpStatus: 402 });
    } finally {
      fetchSpy.mockRestore();
    }
    expect(TeachingError).toBe(LlmTransportError);
  });

  it('translates user image_url data & https blocks for Anthropic and rejects invalid image URLs cleanly', () => {
    const translated = anthropicRequestBody({
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      messages: [
        { role: 'system', content: 'OCR engine' },
        {
          role: 'user',
          content: [
            { type: 'text', text: '转写试卷' },
            { type: 'image_url', image_url: { url: 'data:image/jpg;base64,Zm9v YmFy', detail: 'high' } },
            { type: 'image_url', image_url: { url: 'https://cdn.example.com/page1.png' } },
          ],
        },
      ],
    });
    const userMsgs = translated.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(userMsgs[0]?.content).toEqual([
      { type: 'text', text: '转写试卷' },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'Zm9vYmFy' } },
      { type: 'image', source: { type: 'url', url: 'https://cdn.example.com/page1.png' } },
    ]);

    expect(() =>
      anthropicRequestBody({
        model: 'claude-sonnet-4-5',
        max_tokens: 1024,
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://insecure.example.com/a.png' } }] }],
      }),
    ).toThrow(LlmTransportError);

    expect(() =>
      anthropicRequestBody({
        model: 'claude-sonnet-4-5',
        max_tokens: 1024,
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:text/plain;base64,QQ==' } }] }],
      }),
    ).toThrow(LlmTransportError);
  });

  it('gates reasoningEffort by supportsReasoning and remote catalog reasoningLevels', () => {
    const discovered = parseDiscoveredModel({
      id: 'vendor/custom-reasoner',
      reasoning: true,
      reasoning_levels: ['medium', 'high'],
    });
    expect(profileFor({ baseUrl: 'https://api.example.com/v1', model: 'vendor/custom-reasoner', reasoningEffort: 'high', capabilities: discovered?.capabilities }).reasoningEffort).toBe('high');
    expect(profileFor({ baseUrl: 'https://api.example.com/v1', model: 'vendor/custom-reasoner', reasoningEffort: 'low', capabilities: discovered?.capabilities }).reasoningEffort).toBe('default');
    expect(profileFor({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o',
      reasoningEffort: 'high',
      capabilities: { contextWindow: 128_000, maxOutputTokens: 16_384, supportsVision: true, supportsReasoning: false, supportsTools: true },
    }).reasoningEffort).toBe('default');
  });
});
