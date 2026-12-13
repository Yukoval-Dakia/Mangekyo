import { describe, expect, it, vi } from 'vitest';
import {
  anthropicRequestBody,
  checkCompletionRequest,
  checkProviderOutcome,
  inferModelCapabilities,
  publicAssistantContent,
  requestCompletion,
  resolveModelMaxOutputTokens,
  runWithRouteFallback,
  sanitizeProtocolMarkup,
  classifyFatalProviderError,
  createStreamWatchdog,
  DEFAULT_IDLE_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_MS,
  DEFAULT_TTFT_MS,
  invokeWatchedCompletion,
  LlmTransportError,
  RouteCapabilityError,
  type CompletionTransport,
  parseDiscoveredModel,
  postWatchedCompletion,
  profileFor,
  retryBackoffMs,
  runWithWatchdog,
  TeachingError,
} from './index.ts';
import { prepareOpenAiCacheTopology, resolveModelAliases, verifyTeachingModel } from './provider.ts';
import { effortForTask } from './routing-policy.ts';

describe('@mangekyo/executor-llm-transport', () => {
  it('leaves the static prefix and cache key stable as turn data changes', () => {
    const constitution = { role: 'system', cache: 'static', content: 'Ask for reasoning without exposing the answer. '.repeat(30) };
    const conversation = [
      { role: 'user', content: 'first' }, { role: 'assistant', content: 'reply one' },
      { role: 'user', content: 'second' },
    ];
    const body = (dynamic: string) => ({
      model: 'claude-sonnet-4-5', max_tokens: 300, cache_ttl: '1h',
      messages: [constitution, { role: 'system', cache: 'dynamic', content: dynamic }, ...conversation],
      tools: [{ type: 'function', function: { name: 'find_tools', parameters: { type: 'object' } } }],
    });
    const claude = ['Monday', 'Tuesday'].map(day => anthropicRequestBody(body(day)));
    expect(claude[0]).toMatchObject({ system: [{ text: constitution.content, cache_control: { ttl: '1h' } }] });
    expect(claude[0]?.system).toEqual(claude[1]?.system);
    expect(claude[0]?.tools).toEqual(claude[1]?.tools);
    const [monday, tuesday] = claude.map(value => value.messages as { content: unknown[] }[]);
    expect(monday?.slice(0, 2)).toEqual(tuesday?.slice(0, 2));
    expect(monday?.[0]?.content).toMatchObject([{ text: 'first', cache_control: { ttl: '1h' } }]);
    expect(tuesday?.[2]?.content.at(-1)).toMatchObject({ text: 'Tuesday' });

    const [openMonday, openTuesday] = ['Monday', 'Tuesday'].map(day =>
      JSON.parse(prepareOpenAiCacheTopology(JSON.stringify(body(day)))));
    expect(openMonday.prompt_cache_key).toEqual(openTuesday.prompt_cache_key);
    expect(openMonday.prompt_cache_key).toMatch(/^mgy:/);
    expect(openMonday.messages.slice(0, -1)).toEqual(openTuesday.messages.slice(0, -1));
    expect(openTuesday.messages.at(-1).content).toBe('Tuesday');
  });

  it('preserves the tool tail, call ID and cache key when dynamic context changes', () => {
    const system = { role: 'system', content: 'Stable policy. '.repeat(30) };
    const call = { role: 'assistant', tool_calls: [{ id: 'calc', type: 'function' }] };
    const tool = { role: 'tool', tool_call_id: 'calc', content: '42' };
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } };
    const wire = (dynamic: string, user?: unknown) => JSON.parse(prepareOpenAiCacheTopology(JSON.stringify({
      messages: [system, { role: 'system', content: dynamic, cache: 'dynamic' }, ...(user ? [user] : []), call, tool],
    })));
    const text = wire('first', { role: 'user', content: 'question' });
    const mixed = wire('second', { role: 'user', content: [image] });
    expect(text.prompt_cache_key).toMatch(/^mgy:/);
    expect(mixed.prompt_cache_key).toBe(text.prompt_cache_key);
    expect(text.messages).toEqual([system, { role: 'user', content: 'question\n\nfirst' }, call, tool]);
    expect(mixed.messages).toEqual([system, { role: 'user', content: [image, { type: 'text', text: 'second' }] }, call, tool]);
    expect(wire('no user').messages).toEqual([system, { role: 'system', content: 'no user' }, call, tool]);
  });

  it('keeps a small selected model for short prompts and uses only authorized fallbacks', async () => {
    const caps = inferModelCapabilities('llama-3');
    const profiles = ['small', 'denied', 'large'].map(id => ({
      id, label: id, baseUrl: 'https://model.test/v1', model: id, protocol: 'openai' as const,
      reasoningEffort: 'default', apiKey: '', credentialRevision: id,
      capabilities: { ...caps, contextWindow: id === 'small' ? 4_096 : 128_000, maxOutputTokens: 512 },
    }));
    const settings = { providers: profiles, activeProviderId: 'small', fallbackRoutes: { assessment: ['denied', 'large'] },
      mcpServers: [], allowSearch: false };
    class Denied extends Error {}
    const attempts: string[] = [];
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
      choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
    }));
    const run = (text: string, businessError?: Error) => runWithRouteFallback(settings, 'assessment', async ({ profile, routeId }) => {
      attempts.push(routeId);
      if (businessError) throw businessError;
      if (routeId === 'denied') throw new Denied();
      if (text === 'retry' && routeId === 'small') checkProviderOutcome({ rejectedHttpStatus: 429 });
      const body = JSON.stringify({ max_tokens: 512, messages: [{ role: 'user', content: text }] });
      await requestCompletion('https://model.test', body, undefined, routeId, {}, profile);
      return { result: routeId, servedModel: profile.model };
    }, { isUnauthorized: (error): error is Denied => error instanceof Denied });
    try {
      await expect(run('hello')).resolves.toMatchObject({ result: 'small', audit: { fallbackHop: 0 } });
      await expect(run('长'.repeat(3_000))).resolves.toMatchObject({ result: 'large',
        audit: { fallbackHop: 2, fallbackReason: 'capability_mismatch', skippedUnauthorizedRoutes: ['denied'] } });
      await expect(run('retry')).resolves.toMatchObject({ result: 'large', audit: { fallbackReason: 'rate_limit' } });
      const businessError = new Error('写入失败：HTTP 503 timeout');
      await expect(run('hello', businessError)).rejects.toBe(businessError);
      const imageBody = JSON.stringify({ max_tokens: 512, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://img.test' } }] }] });
      await expect(requestCompletion('https://model.test', imageBody, undefined, 'no-image', {}, profiles[0])).rejects.toThrow('不支持图像');
      expect(attempts).toEqual(['small', 'small', 'denied', 'large', 'small', 'denied', 'large', 'small']);
      expect(send).toHaveBeenCalledTimes(3);
    } finally { send.mockRestore(); }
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

    const fetchSpy=vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(JSON.stringify({error:{message:'insufficient_quota'}}),{status:402}),);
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
    const translated=anthropicRequestBody({model:'claude-sonnet-4-5',max_tokens:1024,messages:[{role:'system',content:'OCR engine'},{role:'user',content:[{type:'text',text:'转写试卷'},{type:'image_url',image_url:{url:'data:image/jpg;base64,Zm9v YmFy',detail:'high'}},{type:'image_url',image_url:{url:'https://cdn.example.com/page1.png'}},],},],});
    const userMsgs = translated.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(userMsgs[0]?.content).toEqual([{type:'text',text:'转写试卷'},{type:'image',source:{type:'base64',media_type:'image/jpeg',data:'Zm9vYmFy'}},{type:'image',source:{type:'url',url:'https://cdn.example.com/page1.png'}},]);

    expect(()=>anthropicRequestBody({model:'claude-sonnet-4-5',max_tokens:1024,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'http://insecure.example.com/a.png'}}]}],}),).toThrow(LlmTransportError);

    expect(()=>anthropicRequestBody({model:'claude-sonnet-4-5',max_tokens:1024,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:text/plain;base64,QQ=='}}]}],}),).toThrow(LlmTransportError);
  });

  it('gates reasoningEffort by supportsReasoning and remote catalog reasoningLevels', () => {
    const discovered=parseDiscoveredModel({id:'vendor/custom-reasoner',reasoning:true,reasoning_levels:['medium','high'],});
    expect(profileFor({ baseUrl: 'https://api.example.com/v1', model: 'vendor/custom-reasoner', reasoningEffort: 'high', capabilities: discovered?.capabilities })).toMatchObject({ reasoningEffort: 'high' });
    expect(profileFor({ baseUrl: 'https://api.example.com/v1', model: 'vendor/custom-reasoner', reasoningEffort: 'low', capabilities: discovered?.capabilities })).toMatchObject({ reasoningEffort: 'default', reasoningDroppedReason: 'unsupported_by_endpoint' });
    expect(profileFor({baseUrl:'https://api.example.com/v1',model:'gpt-4o',reasoningEffort:'high',capabilities:{contextWindow:128_000,maxOutputTokens:16_384,supportsVision:true,supportsReasoning:false,supportsTools:true,source:'manual'},})).toMatchObject({ reasoningEffort: 'default', reasoningDroppedReason: 'unsupported_by_endpoint' });
    // MAN-88 three-state policy: catalog guess / missing capabilities optimistically passes through explicit effort
    expect(profileFor({ baseUrl: 'https://api.example.com/v1', model: 'group/flash', reasoningEffort: 'low', capabilities: { contextWindow: 128_000, maxOutputTokens: 8_192, supportsVision: false, supportsReasoning: false, supportsTools: true, source: 'catalog' } })).toEqual({ model: 'group/flash', reasoningEffort: 'low' });
    expect(profileFor({ baseUrl: 'https://api.example.com/v1', model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'low' })).toEqual({ model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'low' });
    expect(effortForTask('companion', 'high', false)).toBe('low');
    expect(effortForTask('companion', 'high', true)).toBe('high');
    expect(effortForTask('onboarding', 'xhigh', false)).toBe('low');
    expect(effortForTask('onboarding', 'high', true)).toBe('high');
    const huge = { baseUrl: 'https://api.example.com/v1', model: 'group/powerful', capabilities: { contextWindow: 1_048_576, maxOutputTokens: 1_048_576, supportsVision: true, supportsReasoning: true, supportsTools: true } };
    const msgs = [{ role: 'user', content: '解释康德的先验范畴' }];
    const maxOut = resolveModelMaxOutputTokens(huge, { messages: msgs });
    expect(maxOut).toBe(65_536);
    expect(() => checkCompletionRequest(huge, JSON.stringify({ model: huge.model, max_tokens: maxOut, messages: msgs }))).not.toThrow();
    expect(resolveModelMaxOutputTokens({ baseUrl: 'https://api.example.com/v1', model: 'auto/deepseek-v4.1-flash' })).toBe(128_000);
    expect(resolveModelMaxOutputTokens({ baseUrl: 'https://api.example.com/v1', model: 'deepseek-v3' })).toBe(8_192);
  });

  describe('completion context budget', () => {
    const contextWindow = 1_048_576;
    const provider = {
      baseUrl: 'https://api.example.com/v1',
      model: 'group/powerful',
      capabilities: { ...inferModelCapabilities('group/powerful'), contextWindow, maxOutputTokens: contextWindow },
    };
    const body = (approximateInputTokens: number, output?: Record<string, number>) => JSON.stringify({
      messages: [{ role: 'user', content: 'x'.repeat(Math.floor(approximateInputTokens * 3.6)) }],
      ...output,
    });

    it('accepts omitted output with a normal prompt when the gateway declares the whole window as output', () => {
      expect(() => checkCompletionRequest(provider, body(2_000))).not.toThrow();
    });

    it.each([contextWindow - 128, contextWindow + 1_000])('rejects omitted output with ~%i input tokens', input => {
      expect(() => checkCompletionRequest(provider, body(input))).toThrow(RouteCapabilityError);
    });

    it.each(['max_tokens', 'max_completion_tokens'])('rejects an explicit %s that overflows the window', field => {
      expect(() => checkCompletionRequest(provider, body(2_000, { [field]: contextWindow - 1_000 })))
        .toThrow(RouteCapabilityError);
    });

    it('checks max_output_tokens and instructions with a Responses input', () => {
      const request = { input: 'x'.repeat(3_600), instructions: 'x'.repeat(3_600) };
      expect(() => checkCompletionRequest(provider, JSON.stringify({ ...request, max_output_tokens: 65_536 }))).not.toThrow();
      expect(() => checkCompletionRequest(provider, JSON.stringify({ ...request, max_output_tokens: contextWindow - 1_500 })))
        .toThrow(RouteCapabilityError);
    });

    it('counts top-level system prompts with Messages input', () => {
      const messages = [{ role: 'user', content: 'hello' }];
      const system = [{ type: 'text', text: 'x'.repeat(3_600) }];
      const request = { messages, system, max_tokens: contextWindow - 500 };
      expect(() => checkCompletionRequest(provider, JSON.stringify(request))).toThrow(RouteCapabilityError);
    });

    it.each([
      { window: 128_000, characters: 414_000 },
      { window: contextWindow, characters: 3_330_000 },
    ])('reserves an extra 10% of estimated input in a $window-token window', ({ window, characters }) => {
      const route = { ...provider, capabilities: { ...provider.capabilities, contextWindow: window, maxOutputTokens: window } };
      const messages = [{ role: 'user', content: 'x'.repeat(characters) }];
      const estimatedInput = Math.ceil(JSON.stringify([messages, null]).length / 3.6);
      const output = resolveModelMaxOutputTokens(route, { messages });

      expect(output).toBe(window - estimatedInput - Math.ceil(estimatedInput * 0.1));
      expect(() => checkCompletionRequest(route, JSON.stringify({ messages, max_tokens: output }))).not.toThrow();
    });

    it('keeps the quarter-window ceiling on small routes', () => {
      const small = { ...provider, capabilities: { ...provider.capabilities, contextWindow: 63, maxOutputTokens: 64 } };
      const messages = [{ role: 'user', content: 'hello' }];
      const output = resolveModelMaxOutputTokens(small, { messages, explicitCap: 0 });

      expect(output).toBe(15);
      expect(() => checkCompletionRequest(small, JSON.stringify({ messages, max_tokens: output }))).not.toThrow();
    });

    it('still reserves the declared output budget when it is below the window', () => {
      const regular = { ...provider, capabilities: { ...provider.capabilities, contextWindow: 128_000, maxOutputTokens: 8_192 } };
      expect(() => checkCompletionRequest(regular, body(119_000))).not.toThrow();
      expect(() => checkCompletionRequest(regular, body(120_000))).toThrow(RouteCapabilityError);
    });
  });

  it('verifies model families, gateway router aliases, and configurable alias maps without false 502 rejections', () => {
    expect(verifyTeachingModel('vendor/default-2026-01-01', undefined, 'default')).toBe('vendor/default-2026-01-01');
    expect(() => verifyTeachingModel('unrelated-model', undefined, 'default')).toThrow(LlmTransportError);
    expect(() => verifyTeachingModel('', undefined, 'auto/deepseek-v4.1-flash')).toThrow(LlmTransportError);
    // MAN-68: routed gateway aliases & cross-namespace punctuation normalization
    expect(verifyTeachingModel('group/auto-deepseek-v4-1-flash', undefined, 'auto/deepseek-v4.1-flash')).toBe('group/auto-deepseek-v4-1-flash');
    expect(verifyTeachingModel('anthropic/claude-opus-4-6', undefined, 'group/powerful')).toBe('anthropic/claude-opus-4-6');
    expect(verifyTeachingModel('google/gemini-2.5-pro', undefined, 'openrouter/auto')).toBe('google/gemini-2.5-pro');
    expect(verifyTeachingModel('group/deepseek-v4-1-flash-20260601', undefined, 'deepseek/deepseek-v4.1-flash')).toBe('group/deepseek-v4-1-flash-20260601');
    const fromCsv = resolveModelAliases('team/main=gateway/alias-a,gateway/alias-b');
    expect(verifyTeachingModel('gateway/alias-b', undefined, 'team/main', fromCsv)).toBe('gateway/alias-b');
    const fromJson = resolveModelAliases(JSON.stringify({ 'gateway/mapped': 'team/main' }));
    expect(verifyTeachingModel('gateway/mapped', undefined, 'team/main', fromJson)).toBe('gateway/mapped');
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
    const streamedTools = new Response(
      [
        'data: {"id":"c2","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"reasoning_content":"先算合力"}}]}',
        'data: {"id":"c2","model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"tc1","type":"function","function":{"name":"calc","arguments":"{\\"x\\":1}"}}]},"finish_reason":"tool_calls"}]}',
        'data: [DONE]',
      ].join('\n\n') + '\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
    await expect(readProviderCompletion(streamedTools, { allowTools: true })).resolves.toMatchObject({
      reasoningContent: '先算合力',
      toolCalls: [{ id: 'tc1', function: { name: 'calc', arguments: '{"x":1}' } }],
    });

    const antBody = anthropicRequestBody({
      model: 'claude-sonnet-5',
      max_tokens: 512,
      tools: [{ type: 'function', function: { name: 'emit_json', description: 'emit', parameters: { type: 'object', properties: {} } } }],
      tool_choice: { type: 'function', function: { name: 'emit_json' } },
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'tu_1', type: 'function', function: { name: 'emit_json', arguments: '{}' } }] },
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
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentBodies.push(parsed);
      if (sentBodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort is not supported by this model' } }), { status: 400 });
      }
      return new Response(JSON.stringify({ id: 'c-fb', model: 'group/flash', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    });
    try {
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
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('routes injected fetch through canonical headers and Anthropic body translation (MAN-185)', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      if (calls.length === 1) {
        return Response.json({ id: 'c1', model: 'gpt-vision', choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] });
      }
      return Response.json({
        id: 'msg_1', type: 'message', model: 'claude-sonnet-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 7, output_tokens: 3 },
      });
    });
    const hooks = { fetch: fakeFetch as typeof fetch };

    const open = await requestCompletion(
      'https://open.test/v1/chat/completions',
      JSON.stringify({ model: 'gpt-vision', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
      'sk-open', 'req-open', hooks, { baseUrl: 'https://open.test', model: 'gpt-vision', protocol: 'openai' },
    );
    expect(open).toMatchObject({ content: 'ok' });
    const openHeaders = new Headers(calls[0]!.init.headers);
    expect(openHeaders.get('authorization')).toBe('Bearer sk-open');
    expect(openHeaders.get('x-client-request-id')).toBe('req-open');
    expect(openHeaders.get('content-type')).toBe('application/json');
    expect(openHeaders.get('anthropic-version')).toBeNull();
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({
      model: 'gpt-vision', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
    });

    const anthropic = await requestCompletion(
      'https://a.test/v1/messages',
      JSON.stringify({
        model: 'claude-sonnet-5', max_tokens: 64,
        messages: [
          { role: 'system', content: 'ocr engine' },
          { role: 'user', content: [
            { type: 'text', text: '转写' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
          ] },
        ],
      }),
      'sk-ant', 'req-ant', hooks, { baseUrl: 'https://a.test', model: 'claude-sonnet-5', protocol: 'anthropic' },
    );
    expect(anthropic).toMatchObject({ content: 'ok', usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } });
    const antHeaders = new Headers(calls[1]!.init.headers);
    expect(antHeaders.get('x-api-key')).toBe('sk-ant');
    expect(antHeaders.get('anthropic-version')).toBe('2023-06-01');
    expect(antHeaders.get('authorization')).toBeNull();
    expect(antHeaders.get('x-client-request-id')).toBe('req-ant');
    const antBody = JSON.parse(String(calls[1]!.init.body)) as {
      model: string; max_tokens: number; stream: boolean; system: unknown[]; messages: Array<{ content: unknown[] }>;
    };
    expect(antBody).toMatchObject({ model: 'claude-sonnet-5', max_tokens: 64, stream: true });
    expect(antBody.system).toMatchObject([{ type: 'text', text: 'ocr engine', cache_control: { type: 'ephemeral' } }]);
    expect(antBody.messages[0]?.content).toEqual([
      { type: 'text', text: '转写' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
    ]);
  });

  it('maps injected-fetch failures through the canonical retry and error semantics (MAN-185)', async () => {
    const endpoint = 'https://open.test/v1/chat/completions';
    const body = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 });
    const provider = { baseUrl: 'https://open.test', model: 'gpt-vision', protocol: 'openai' } as const;

    const fatal = vi.fn(async () => Response.json({ error: { message: 'invalid api key' } }, { status: 401 }));
    await expect(requestCompletion(endpoint, body, undefined, 'req-401', { maxRetries: 0, fetch: fatal as typeof fetch }, provider))
      .resolves.toMatchObject({ rejectedHttpStatus: 401, rejectedReason: expect.stringContaining('鉴权') });
    expect(fatal).toHaveBeenCalledTimes(1);

    const limited = vi.fn(async () => new Response('slow down', { status: 429 }));
    await expect(requestCompletion(endpoint, body, undefined, 'req-429', { maxRetries: 0, fetch: limited as typeof fetch }, provider))
      .resolves.toEqual({ rejectedHttpStatus: 429 });

    const retried = vi.fn(async () => new Response('upstream down', { status: 503 }));
    await expect(requestCompletion(
      endpoint, body, undefined, 'req-503', { maxRetries: 1, retryBaseDelayMs: 0, fetch: retried as typeof fetch }, provider,
    )).rejects.toMatchObject({ code: 'provider_unavailable', httpStatus: 503 });
    expect(retried).toHaveBeenCalledTimes(2);

    const offline = vi.fn(async () => { throw new TypeError('fetch failed'); });
    await expect(requestCompletion(endpoint, body, undefined, 'req-offline', { maxRetries: 0, fetch: offline as typeof fetch }, provider))
      .rejects.toMatchObject({ code: 'provider_unavailable' });

    const controller = new AbortController();
    controller.abort();
    const cancelled = vi.fn(async () => Response.json({ choices: [] }));
    await expect(requestCompletion(
      endpoint, body, undefined, 'req-abort', { maxRetries: 0, fetch: cancelled as typeof fetch }, provider, controller.signal,
    )).rejects.toMatchObject({ code: 'provider_timeout' });
    expect(cancelled).not.toHaveBeenCalled();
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

  it('skips the outer watchdog for transports that own retries and keeps it for the rest (MAN-209)', async () => {
    const endpoint = 'https://open.test/v1/chat/completions';
    const body = JSON.stringify({ model: 'group/flash', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
    const provider = { baseUrl: 'https://open.test', model: 'group/flash', protocol: 'openai' } as const;

    let attempts = 0;
    const flaky = vi.fn(async () => {
      attempts += 1;
      return attempts < 3
        ? new Response('upstream down', { status: 503 })
        : Response.json({ model: 'group/flash', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] });
    });
    const retrying: CompletionTransport = (ep, wire, key, requestId, hooks, prov, signal) =>
      requestCompletion(ep, wire, key, requestId, { ...hooks, fetch: flaky as typeof fetch }, prov, signal);
    const owned = Object.assign(retrying, { ownsWatchdog: true });

    await expect(invokeWatchedCompletion(endpoint, body, provider, 'req-owned', {
      ttftMs: 20, idleMs: 20, retryBaseDelayMs: 40, maxRetries: 2,
    }, owned)).resolves.toMatchObject({ content: 'ok' });
    expect(flaky).toHaveBeenCalledTimes(3);

    const stalled: CompletionTransport = () => new Promise<never>(() => {});
    await expect(invokeWatchedCompletion(endpoint, body, provider, 'req-unmarked', { ttftMs: 15 }, stalled))
      .rejects.toMatchObject({ code: 'provider_timeout' });

    const controller = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const cancellable: CompletionTransport = (_ep, _wire, _key, _requestId, _hooks, _prov, signal) => {
      seen.push(signal);
      return new Promise<never>((_, reject) => {
        signal?.addEventListener('abort', () => reject(new TeachingError('provider_timeout', 'cancelled')), { once: true });
      });
    };
    const pending = invokeWatchedCompletion(
      endpoint, body, provider, 'req-cancel', {}, Object.assign(cancellable, { ownsWatchdog: true }), controller.signal,
    );
    expect(seen[0]).toBe(controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'provider_timeout' });
  });

  it('sanitizes full-width DSML, tool_call_begin, and namespaced function_calls in both streaming and final text (MAN-102)', () => {
    expect(publicAssistantContent).toBe(sanitizeProtocolMarkup);
    const dsmlLeak = [
      '先把结论告诉你：',
      '<｜DSML｜function_calls>',
      '<｜DSML｜invoke name="open_learning"><｜DSML｜parameter name="id">abc</｜DSML｜parameter></｜DSML｜invoke>',
      '</｜DSML｜function_calls>',
      '楞次定律核心是阻碍磁通量变化。',
    ].join('');
    expect(sanitizeProtocolMarkup(dsmlLeak)).toBe('先把结论告诉你：楞次定律核心是阻碍磁通量变化。');

    const unclosedDsml = '前面一段。<｜DSML｜ calls>{"name":"mount_artifact","html":"<script>alert(1)</script>"}';
    expect(sanitizeProtocolMarkup(unclosedDsml)).toBe('前面一段。');

    const toolBeginEnd = '你好<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>open_learning<｜tool▁call▁end｜><｜tool▁calls▁end｜>世界';
    expect(sanitizeProtocolMarkup(toolBeginEnd)).toBe('你好世界');

    const antmlLeak = '<antml:function_calls><antml:invoke name="foo"><antml:parameter name="x">1</antml:parameter></antml:invoke></antml:function_calls>';
    expect(sanitizeProtocolMarkup(antmlLeak)).toBe('');

    const asciiPipe = '答复<|tool_call|>{"id":"1"}<|/tool_call|>完毕';
    expect(sanitizeProtocolMarkup(asciiPipe)).toBe('答复完毕');

    // Streaming chunk-by-chunk prefix buffering must never leak partial protocol tags
    const streamed = '结论：<｜DSML｜function_calls>{"bad":true}</｜DSML｜function_calls>OK';
    for (let i = 1; i <= streamed.length; i += 1) {
      const partial = sanitizeProtocolMarkup(streamed.slice(0, i));
      expect(partial).not.toContain('｜');
      expect(partial).not.toContain('DSML');
      expect(partial).not.toContain('bad');
    }
    const streamedTool = '看这里<｜tool▁call▁begin｜>payload<｜tool▁call▁end｜>完成';
    for (let i = 1; i <= streamedTool.length; i += 1) {
      const partial = sanitizeProtocolMarkup(streamedTool.slice(0, i));
      expect(partial).not.toContain('tool▁call');
      expect(partial).not.toContain('payload');
    }

    // Normal math, HTML snippets, and markdown tables stay intact
    const normal = '当 x < 3 且 a > 0 时，<div>表格</div>\n| A | B |\n| 1 | 2 |';
    expect(sanitizeProtocolMarkup(normal)).toBe(normal);
  });
});
