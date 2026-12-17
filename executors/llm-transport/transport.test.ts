import { describe, expect, it, vi } from 'vitest';
import { sanitizeProtocolMarkup } from './provider-stream.ts';
import {
  requestCompletion,
  classifyFatalProviderError,
  createStreamWatchdog,
  DEFAULT_IDLE_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_MS,
  DEFAULT_TTFT_MS,
  LlmTransportError,
  postWatchedCompletion,
  retryBackoffMs,
  runWithWatchdog,
  TeachingError,
} from './index.ts';

describe('@mangekyo/executor-llm-transport', () => {
  it('withholds partial and complete nested call markup across the entire stream', () => {
    for (const pipe of ['|', '｜', '||', '｜｜']) {
      const marker = pipe + 'DSML' + pipe;
      const block = `<${marker} calls>\n<${marker} invoke name="read_context">hidden</${marker} invoke>\n</${marker} calls>`;
      for (let i = 1; i <= block.length; i++) expect(sanitizeProtocolMarkup('A' + block.slice(0, i))).toBe('A');
      expect(sanitizeProtocolMarkup('A' + block + 'B < 4')).toBe('AB < 4');
    }
  });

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

    {
      using fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(JSON.stringify({ error: { message: 'insufficient_quota' } }), { status: 402 }));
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
    }
    expect(TeachingError).toBe(LlmTransportError);
  });

  it('preserves upstream SSE error details and converts reasoning-length exhaustion to truncated completion', async () => {
    const { readProviderCompletion } = await import('./provider-stream.ts');
    const reasoningCutSse = new Response(
      [
        'data: {"id":"c1","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"reasoning_content":"thinking"}}]}',
        'data: {"error":{"message":"cut at its length, the whole output spent on reasoning (limit was 1200 tokens)","type":"api_error"}}',
        'data: [DONE]',
      ].join('\n\n') + '\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
    await expect(readProviderCompletion(reasoningCutSse, {})).resolves.toMatchObject({
      id: 'c1',
      model: 'deepseek-v4.1-flash',
      truncated: true,
    });

    const quotaSse = new Response(
      'data: {"error":{"message":"insufficient_quota on upstream account","type":"api_error"}}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
    await expect(readProviderCompletion(quotaSse, {})).rejects.toThrow(/insufficient_quota/);
  });

  it('preserves OpenAI reasoning_content and translates Anthropic tool_choice & tool_result.is_error', async () => {
    const { readProviderCompletion } = await import('./provider-stream.ts');
    const { anthropicRequestBody } = await import('./anthropic-provider.ts');
    const tool = { index: 0, id: 'tc1', type: 'function', function: { name: 'calc', arguments: '{"x":1}' } };
    const frame = (delta: object, finish_reason?: string) =>
      'data: ' + JSON.stringify({ id: 'c2', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta, finish_reason }] });
    const streamedTools = new Response(
      [frame({ reasoning_content: '先算合力' }), frame({ tool_calls: [tool] }, 'tool_calls'), 'data: [DONE]'].join('\n\n') + '\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
    await expect(readProviderCompletion(streamedTools, { allowTools: true })).resolves.toMatchObject({
      reasoningContent: '先算合力',
      toolCalls: [{ id: 'tc1', function: { name: 'calc', arguments: '{"x":1}' } }],
    });

    const antBody = anthropicRequestBody({
      model: 'claude-sonnet-5',
      max_tokens: 512,
      tools: [
        {
          type: 'function',
          function: { name: 'emit_json', description: 'emit', parameters: { type: 'object', properties: {} } },
        },
      ],
      tool_choice: { type: 'function', function: { name: 'emit_json' } },
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'tu_1', type: 'function', function: { name: 'emit_json', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'tu_1', content: '{"ok":false}', is_error: true },
      ],
    });
    expect(antBody.tool_choice).toEqual({ type: 'tool', name: 'emit_json' });
    const toolUserMsg = (antBody.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>)[2];
    expect(toolUserMsg?.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'tu_1', is_error: true });
  });

  it('retries once without reasoning_effort on HTTP 400 reasoning rejection and records fallback_after_400 (MAN-88)', async () => {
    const sentBodies: Record<string, unknown>[] = [];
    const fallbacks: string[] = [];
    using fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentBodies.push(parsed);
      if (sentBodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort is not supported by this model' } }),
          { status: 400 },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'c-fb',
          model: 'group/flash',
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    });
    const res = await requestCompletion(
      'https://example.com/v1/chat/completions',
      JSON.stringify({ model: 'group/flash', reasoning_effort: 'low', messages: [{ role: 'user', content: '你好' }] }),
      'sk-test',
      'req-man88-400',
      { onReasoningFallback: r => fallbacks.push(r) },
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(sentBodies[0]).toHaveProperty('reasoning_effort', 'low');
    expect(sentBodies[1]).not.toHaveProperty('reasoning_effort');
    expect(fallbacks).toEqual(['fallback_after_400']);
    expect(res).toMatchObject({ content: 'ok', reasoningDroppedReason: 'fallback_after_400' });
  });

  it('bounds a response body that stalls after headers arrive (MAN-234)', async () => {
    const stalled = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"choices":')); },
    });
    const slowBody = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(stalled, {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const provider = { baseUrl: 'https://open.test', model: 'gpt-vision', protocol: 'openai' } as const;
    await expect(requestCompletion(
      'https://open.test/v1/chat/completions',
      JSON.stringify({ model: 'gpt-vision', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
      undefined, 'req-post-header-stall', { maxRetries: 0, ttftMs: 20, fetch: slowBody as typeof fetch }, provider,
    )).rejects.toMatchObject({ code: 'provider_timeout' });
    expect(slowBody.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
