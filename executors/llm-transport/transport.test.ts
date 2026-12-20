import { describe, expect, it, vi } from 'vitest';
import { readProviderCompletion, sanitizeProtocolMarkup } from './provider-stream.ts';
import { anthropicRequestBody } from './anthropic-provider.ts';
import {
  classifyFatalProviderError, createStreamWatchdog, DEFAULT_MAX_RETRIES, DEFAULT_RETRY_BASE_MS,
  LlmTransportError, postWatchedCompletion, requestCompletion, retryBackoffMs, runWithWatchdog, TeachingError,
} from './index.ts';

const sse = (frames: readonly string[]) =>
  new Response(frames.join('\n\n') + '\n\n', { headers: { 'content-type': 'text/event-stream' } });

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
    expect([DEFAULT_MAX_RETRIES, DEFAULT_RETRY_BASE_MS]).toEqual([5, 1_000]);
    const wd = createStreamWatchdog();
    expect([wd.ttftMs, wd.idleMs, wd.phase()]).toEqual([90_000, 60_000, 'ttft']);
    wd.touch();
    expect(wd.phase()).toBe('idle');
    wd.dispose();

    const makeError = (r: string, m: string) => new LlmTransportError('provider_timeout', `${r}:${m}`);
    const shortTtft = createStreamWatchdog({ ttftMs: 15, idleMs: 25 });
    await expect(runWithWatchdog(new Promise(() => {}), shortTtft, makeError)).rejects.toThrow(/^ttft:/);
    const shortIdle = createStreamWatchdog({ ttftMs: 50, idleMs: 15 });
    shortIdle.touch();
    await expect(runWithWatchdog(new Promise(() => {}), shortIdle, makeError)).rejects.toThrow(/^idle:/);

    const delays = [1, 2, 3, 4, 5].map(attempt => retryBackoffMs(attempt, DEFAULT_RETRY_BASE_MS));
    expect([
      delays[0]! >= 850, delays[0]! <= 1150, delays[4]! <= 15_000,
      delays[3]! > delays[0]! * 4, retryBackoffMs(1, 1000, '3'),
    ]).toEqual([true, true, true, true, 3000]);
  });

  it('fast-fails 401/402/403 and structured billing/auth codes without prose inference', async () => {
    const jsonErr = (error: object) => JSON.stringify({ error });
    for (const message of ['insufficient balance', '中文不同提示', '']) {
      expect(classifyFatalProviderError(401, jsonErr({ message }))).toContain('HTTP 401');
      expect(classifyFatalProviderError(402, jsonErr({ message }))).toContain('HTTP 402');
      expect(classifyFatalProviderError(403, '')).toContain('HTTP 403');
      expect(classifyFatalProviderError(500, jsonErr({ code: 'insufficient_quota', message }))).toContain('500');
      expect(classifyFatalProviderError(500, jsonErr({ type: 'authentication_error', message }))).toContain('500');
    }
    expect(classifyFatalProviderError(500, 'insufficient_quota on account')).toBeUndefined();
    const fakeBody = jsonErr({ type: 'server_error', message: '余额不足 invalid_api_key HTTP 401' });
    expect(classifyFatalProviderError(500, fakeBody)).toBeUndefined();
    using fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(jsonErr({ message: '任意文案' }), { status: 402 }));
    const outcome = await postWatchedCompletion(
      'https://example.com/v1/chat/completions', new Headers({ 'content-type': 'application/json' }), '{}',
      { maxRetries: 5 }, undefined, async () => ({ content: 'ok' }),
    );
    expect([fetchSpy.mock.calls.length, outcome, TeachingError])
      .toMatchObject([1, { rejectedHttpStatus: 402, fatalKind: 'quota' }, LlmTransportError]);
  });

  it('converts only structured truncation codes to truncated and preserves structured SSE errors', async () => {
    const errSse = (error: object) => sse([
      'data: {"id":"c1","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"reasoning_content":"t"}}]}',
      `data: ${JSON.stringify({ error })}`, 'data: [DONE]',
    ]);
    await expect(readProviderCompletion(errSse({ code: 'reasoning_max_tokens', message: '中文改写' }), {}))
      .resolves.toMatchObject({ id: 'c1', model: 'deepseek-v4.1-flash', truncated: true });
    const proseErr = errSse({ type: 'api_error', message: 'cut at its length, spent on reasoning' });
    await expect(readProviderCompletion(proseErr, {})).rejects.toThrow();
    const quotaSse = sse(['data: {"error":{"code":"insufficient_quota","message":"changed"}}']);
    await expect(readProviderCompletion(quotaSse, {})).rejects.toMatchObject({
      structured: { code: 'insufficient_quota' },
    });
  });

  it('preserves OpenAI reasoning_content and translates Anthropic tool_choice & tool_result.is_error', async () => {
    const tool = { index: 0, id: 'tc1', type: 'function', function: { name: 'calc', arguments: '{"x":1}' } };
    const frame = (delta: object, finish_reason?: string) =>
      'data: ' + JSON.stringify({ id: 'c2', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta, finish_reason }] });
    const streamedTools = sse([frame({ reasoning_content: '先算合力' }), frame({ tool_calls: [tool] }, 'tool_calls'), 'data: [DONE]']);
    await expect(readProviderCompletion(streamedTools, { allowTools: true })).resolves.toMatchObject({
      reasoningContent: '先算合力',
      toolCalls: [{ id: 'tc1', function: { name: 'calc', arguments: '{"x":1}' } }],
    });

    const antBody = anthropicRequestBody({
      model: 'claude-sonnet-5', max_tokens: 512,
      tools: [{ type: 'function', function: { name: 'emit_json', description: 'emit', parameters: { type: 'object', properties: {} } } }],
      tool_choice: { type: 'function', function: { name: 'emit_json' } },
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'tu_1', type: 'function', function: { name: 'emit_json', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'tu_1', content: '{"ok":false}', is_error: true },
      ],
    });
    expect([antBody.tool_choice,
      (antBody.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>)[2]?.content[0]])
      .toMatchObject([{ type: 'tool', name: 'emit_json' }, { type: 'tool_result', tool_use_id: 'tu_1', is_error: true }]);
  });

  it.each([
    [{ type: 'invalid_request_error', code: 'unsupported_parameter', param: 'reasoning_effort', message: '中文' }, 2],
    [{ type: 'invalid_request_error', code: 'unsupported_parameter', param: 'reasoning_effort', message: '' }, 2],
    [{ type: 'invalid_request_error', message: 'Unsupported parameter: reasoning_effort' }, 1],
  ])('retries once without reasoning_effort only on structured param error (MAN-88/622)', async (err, expected) => {
    const sentBodies: Record<string, unknown>[] = [], fallbacks: string[] = [];
    const ok = Response.json({
      id: 'c-fb', model: 'group/flash',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
    });
    using fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return sentBodies.length === 1 ? Response.json({ error: err }, { status: 400 }) : ok.clone();
    });
    const res = await requestCompletion(
      'https://example.com/v1/chat/completions',
      JSON.stringify({ model: 'group/flash', reasoning_effort: 'low', messages: [{ role: 'user', content: '你好' }] }),
      'sk-test', 'req-man88-400', { onReasoningFallback: r => fallbacks.push(r) },
    );
    expect(fetchSpy).toHaveBeenCalledTimes(expected);
    expect(res).toMatchObject(expected === 2
      ? { content: 'ok', reasoningDroppedReason: 'fallback_after_400' } : { rejectedHttpStatus: 400 });
    if (expected === 2) {
      expect(['reasoning_effort' in sentBodies[1]!, fallbacks]).toEqual([false, ['fallback_after_400']]);
    }
  });

  it('strips Anthropic output_config on HTTP 400 param rejection and retries once', async () => {
    const sentBodies: Record<string, unknown>[] = [], fallbacks: string[] = [];
    const reject = {
      type: 'error',
      error: { type: 'invalid_request_error', param: 'output_config', message: 'unsupported' },
    };
    const ok = {
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
      stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }],
    };
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return sentBodies.length === 1 ? Response.json(reject, { status: 400 }) : Response.json(ok);
    });
    const provider = {
      baseUrl: 'https://api.anthropic.com', protocol: 'anthropic' as const, model: 'claude-sonnet-5',
    };
    const res = await requestCompletion(
      'https://api.anthropic.com/v1/messages',
      JSON.stringify({
        model: 'claude-sonnet-5', max_tokens: 128, reasoning_effort: 'low',
        messages: [{ role: 'user', content: '你好' }],
      }),
      'sk-ant', 'req-ant-400',
      { fetch: mockFetch as typeof fetch, onReasoningFallback: r => fallbacks.push(r) },
      provider,
    );
    expect([mockFetch.mock.calls.length, sentBodies[0]?.output_config, 'output_config' in sentBodies[1]!,
      fallbacks, res]).toMatchObject([2, { effort: 'low' }, false, ['fallback_after_400'],
      { content: 'ok', reasoningDroppedReason: 'fallback_after_400' }]);
  });

  it('stops conservatively after 1 POST on unknown stream payload or read errors', async () => {
    const url = 'https://example.com/v1/chat/completions';
    const body = JSON.stringify({ model: 'group/flash', messages: [{ role: 'user', content: 'hi' }] });
    for (const err of [{ message: 'opaque' }, { type: 'api_error', message: 'opaque' }]) {
      const mockFetch = vi.fn(async () => sse([`data: ${JSON.stringify({ error: err })}`]));
      await expect(requestCompletion(
        url, body, 'sk-test', 'req-unknown-sse',
        { retryBaseDelayMs: 0, fetch: mockFetch as typeof fetch },
      )).rejects.toMatchObject({ code: 'provider_response' });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    }
    const antFetch = vi.fn(async () => sse([
      `data: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'opaque' } })}`,
    ]));
    await expect(requestCompletion(
      'https://api.anthropic.com/v1/messages',
      JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
      'sk-ant', 'req-ant-unknown', { retryBaseDelayMs: 0, fetch: antFetch as typeof fetch },
      { baseUrl: 'https://api.anthropic.com', protocol: 'anthropic', model: 'claude-sonnet-5' },
    )).rejects.toMatchObject({ code: 'provider_response' });
    expect(antFetch).toHaveBeenCalledTimes(1);

    const readFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    await expect(postWatchedCompletion(
      url, new Headers({ 'content-type': 'application/json' }), '{}',
      { retryBaseDelayMs: 0, fetch: readFetch as typeof fetch }, undefined,
      async () => { throw new Error('unexpected parser crash'); },
    )).rejects.toMatchObject({ code: 'provider_response' });
    expect(readFetch).toHaveBeenCalledTimes(1);
  });

  it('retries explicit transient stream errors, protocol truncations, and network disconnects', async () => {
    const okOpenAi = () => Response.json({
      id: 'c-ok', model: 'group/flash',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
    });
    const okAnt = () => Response.json({
      id: 'm-ok', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
      stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }],
    });
    for (const first of [
      () => sse(['data: {"error":{"code":"rate_limit_exceeded","message":"busy"}}']),
      () => sse(['data: {"id":"c1","choices":[{"index":0,"delta":{"content":"partial"}}]}']),
    ]) {
      let posts = 0;
      const mockFetch = vi.fn(async () => (++posts === 1 ? first() : okOpenAi()));
      await expect(requestCompletion(
        'https://example.com/v1/chat/completions',
        JSON.stringify({ model: 'group/flash', messages: [{ role: 'user', content: 'hi' }] }),
        'sk-test', 'req-retry-ok', { retryBaseDelayMs: 0, fetch: mockFetch as typeof fetch },
      )).resolves.toMatchObject({ content: 'ok' });
      expect(posts).toBe(2);
    }

    let antPosts = 0;
    const antFetch = vi.fn(async () => (++antPosts === 1
      ? sse(['data: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}']) : okAnt()));
    await expect(requestCompletion(
      'https://api.anthropic.com/v1/messages',
      JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
      'sk-ant', 'req-ant-retry', { retryBaseDelayMs: 0, fetch: antFetch as typeof fetch },
      { baseUrl: 'https://api.anthropic.com', protocol: 'anthropic', model: 'claude-sonnet-5' },
    )).resolves.toMatchObject({ content: 'ok' });
    expect(antPosts).toBe(2);

    let netPosts = 0;
    const netFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    await expect(postWatchedCompletion(
      'https://example.com/v1/chat/completions', new Headers({ 'content-type': 'application/json' }), '{}',
      { retryBaseDelayMs: 0, fetch: netFetch as typeof fetch }, undefined,
      async () => {
        if (++netPosts === 1) {
          throw new TypeError('terminated', {
            cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
          });
        }
        return { content: 'ok' };
      },
    )).resolves.toEqual({ content: 'ok' });
    expect(netPosts).toBe(2);
  });

  it('bounds a response body that stalls after headers arrive (MAN-234)', async () => {
    const stalled = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"choices":')); } });
    const slowBody = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(stalled, { status: 200, headers: { 'content-type': 'application/json' } }));
    const provider = { baseUrl: 'https://open.test', model: 'gpt-vision', protocol: 'openai' } as const;
    await expect(requestCompletion(
      'https://open.test/v1/chat/completions',
      JSON.stringify({ model: 'gpt-vision', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
      undefined, 'req-post-header-stall', { maxRetries: 0, ttftMs: 20, fetch: slowBody as typeof fetch }, provider,
    )).rejects.toMatchObject({ code: 'provider_timeout' });
    expect(slowBody.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});
