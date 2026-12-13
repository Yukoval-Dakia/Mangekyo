import { expect, it, vi } from 'vitest';
import { readProviderCompletion, requestCompletion } from '@mangekyo/executor-llm-transport';
import { anthropicRequestBody, readAnthropicCompletion } from '@mangekyo/executor-llm-transport/anthropic';
import { runCompanionAgent as runStudyAgent } from './skills/companion-skill.ts';
import { generateResearchDraft } from './skills/research-draft-skill.ts';
import { anthropicBlock, bodyOf, deps, providerModel, responseFrame, sseEvent, sseResponse, toolCall, watchFetch } from './test/chat.ts';

const anthropicProvider = { baseUrl: 'https://api.anthropic.test/v1', protocol: 'anthropic' as const, model: 'claude-sonnet-5', reasoningEffort: 'default' };
const anthropicStream = (content: string[], stopReason: string, model = anthropicProvider.model) =>
  [sseEvent('message_start', { message: { id: 'msg_1', type: 'message', model, content: [], usage: { input_tokens: 7 } } }), ...content,
    sseEvent('message_delta', { delta: { stop_reason: stopReason }, usage: { output_tokens: 5 } }), sseEvent('message_stop', {})].join('');

it('reads validated usage from OpenAI-compatible stream/non-stream completions and preserves usage across null frames', async () => {
  const usage = { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 };
  const usageFrame = (u: unknown) => 'data: ' + JSON.stringify({ model: providerModel, choices: [], usage: u }) + '\r\n\r\n';
  expect(await readProviderCompletion(sseResponse(responseFrame({ content: 'ok' }, undefined, 'stop') + usageFrame(usage) + 'data: [DONE]\r\n\r\n'), {})).toMatchObject({ content: 'ok', usage });
  expect(await readProviderCompletion(Response.json({ model: providerModel, usage, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }), {})).toMatchObject({ content: 'ok', usage });
  expect(await readProviderCompletion(sseResponse(responseFrame({ content: '太长' }, undefined, 'length') + usageFrame(usage) + 'data: [DONE]\r\n\r\n'), {})).toMatchObject({ truncated: true, usage });
  expect(await readProviderCompletion(sseResponse(responseFrame({ content: 'ok' }, undefined, 'stop') + usageFrame(usage) + usageFrame(null) + 'data: [DONE]\r\n\r\n'), {})).toMatchObject({ content: 'ok', usage });
  await expect(readProviderCompletion(sseResponse(usageFrame({ prompt_tokens: -1 })), {})).rejects.toThrow('Invalid completion usage');
});

function completionBody(...history: Record<string, unknown>[]) {
  return JSON.stringify({ model: anthropicProvider.model, max_completion_tokens: 2048,
    messages: [{ role: 'system', content: '系统' }, { role: 'user', content: '算一下' }, ...history],
    tools: [{ type: 'function', function: { name: 'run_sandbox', description: '验算', parameters: { type: 'object',
      properties: { code: { type: 'string' } }, required: ['code'] } } }] });
}

it('rejects malformed native tool calls and translates multi-round Anthropic Messages with caching & usage', async () => {
  await expect(readAnthropicCompletion(Response.json({ type: 'message', model: 'test', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'one', name: 'lookup', input: null }] }), { allowTools: true })).rejects.toThrow('Invalid tool input');

  const toolStream = anthropicStream([
    ...anthropicBlock(0, { type: 'thinking', thinking: '' }, { type: 'thinking_delta', thinking: '私有推理' }),
    ...anthropicBlock(1, { type: 'tool_use', id: 'toolu_1', name: 'run_sandbox', input: {} }, {
      type: 'input_json_delta', partial_json: '{"code":"print' }, { type: 'input_json_delta', partial_json: '(45)"}' }),
  ], 'tool_use');
  const textStream = anthropicStream(anthropicBlock(0, { type: 'text', text: '' }, { type: 'text_delta', text: '验算完成。' }), 'end_turn');
  const fetch = watchFetch().mockResolvedValueOnce(sseResponse(toolStream)).mockResolvedValueOnce(sseResponse(textStream));
  const complete = (id: string, ...history: Record<string, unknown>[]) =>
    requestCompletion(`${anthropicProvider.baseUrl}/messages`, completionBody(...history), 'secret', id, { allowTools: true }, anthropicProvider);
  const first = await complete('request-1');
  const assistantContent = [{ type: 'thinking', thinking: '私有推理' }, { type: 'tool_use', id: 'toolu_1',
    name: 'run_sandbox', input: { code: 'print(45)' } }];
  expect(first).toMatchObject({ model: 'claude-sonnet-5', toolCalls: [{ id: 'toolu_1', function: { name: 'run_sandbox',
    arguments: '{"code":"print(45)"}' } }], providerTurn: { protocol: 'anthropic', content: assistantContent } });
  const second = await complete('request-2', { role: 'assistant', content: null, tool_calls: [toolCall('toolu_1',
    'run_sandbox', { code: 'print(45)' })], providerTurn: 'providerTurn' in first ? first.providerTurn : undefined }, {
    role: 'tool', tool_call_id: 'toolu_1', content: '45' });
  expect(second).toMatchObject({ content: '验算完成。', model: 'claude-sonnet-5', usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } });

  const [initial, continuation] = fetch.mock.calls;
  const h = new Headers(initial?.[1]?.headers);
  expect([String(initial?.[0]), h.get('x-api-key'), h.get('anthropic-version'), h.get('authorization')]).toEqual(['https://api.anthropic.test/v1/messages', 'secret', '2023-06-01', null]);
  const outbound = bodyOf(initial?.[1]);
  expect(outbound).toMatchObject({ model: 'claude-sonnet-5', max_tokens: 2048, stream: true, system: [{ type: 'text',
    text: '系统', cache_control: { type: 'ephemeral' } }], tools: [{ name: 'run_sandbox', input_schema: { type: 'object' } }] });
  expect(outbound).not.toHaveProperty('output_config');
  expect(bodyOf(continuation?.[1]).messages).toEqual([{ role: 'user', content: [{ type: 'text', text: '算一下' }] }, { role: 'assistant', content: assistantContent }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '45' }] }]);
});

it('journals real model usage on study-agent effects and enforces protocol bounds & caching', async () => {
  const usage = { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 }, effects: unknown[] = [];
  const fetch = watchFetch().mockResolvedValueOnce(sseResponse(responseFrame({ content: '好的。' }, undefined, 'stop') + 'data: ' + JSON.stringify({ model: providerModel, choices: [], usage }) + '\r\n\r\ndata: [DONE]\r\n\r\n'));
  const result = await runStudyAgent([{ role: 'user', content: '解释一下。' }], {
    provider: deps.provider, runEffect: async (step, invoke) => { const raw = await invoke(String(step.index)); effects.push({ step, result: JSON.parse(raw) }); return raw; },
  });
  expect(result).toMatchObject({ message: '好的。', reportedModel: providerModel, usage });
  expect(effects).toMatchObject([{ step: { index: 0 }, result: { reportedModel: providerModel, usage } }]);
  expect(bodyOf(fetch.mock.calls[0]?.[1]).stream_options).toEqual({ include_usage: true });

  expect(anthropicRequestBody({ model: 'claude-sonnet-5', max_tokens: 100, stream: false, messages: [{ role: 'user', content: 'hi' }] }).stream).toBe(false);
  const unclosed = sseResponse(anthropicStream([sseEvent('content_block_start', { index: 0, content_block: {
    type: 'tool_use', id: 'tu_1', name: 'run_sandbox', input: {} } }), sseEvent('content_block_delta', { index: 0,
    delta: { type: 'input_json_delta', partial_json: '{"code":"1"}' } })], 'end_turn'));
  await expect(readAnthropicCompletion(unclosed, { allowTools: true })).rejects.toThrow('Incomplete tool call');
  const sparse = await readAnthropicCompletion(sseResponse(anthropicStream(anthropicBlock(2, { type: 'text', text: '' }, { type: 'text_delta', text: 'ok' }), 'end_turn')), {});
  expect('providerTurn' in sparse && sparse.providerTurn?.content).toEqual([{ type: 'text', text: 'ok' }]);
  expect(await readAnthropicCompletion(Response.json({ type: 'message', model: 'claude-sonnet-5',
    stop_reason: 'max_tokens', content: [{ type: 'tool_use', id: 'tu_1', name: 'run_sandbox', input: null }] }), {
    allowTools: true })).toMatchObject({ truncated: true });
  for (const [resp, msg] of [
    [new Response('{bad', { headers: { 'content-type': 'application/json' } }), 'Invalid completion'],
    [Response.json({ error: { message: 'boom' } }), 'Provider response error: boom'],
    [Response.json({ model: 'm', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'a'.repeat(64_001) } }] }), 'Completion content too large'],
    [sseResponse(`data: ${JSON.stringify({ model: 'm', choices: [{ delta: { reasoning_content: 'r'.repeat(400_000) } }] })}\n\n`.repeat(44)), 'Completion stream too large'],
  ] as const) await expect(readProviderCompletion(resp, {})).rejects.toThrow(msg);
  await expect(generateResearchDraft('heavy_tutor_prep', '{}', async () => 'null')).rejects.toThrow();
  const call = vi.fn(async () => JSON.stringify({ title: '', question: '1+1=?', answer: 2 }));
  await expect(generateResearchDraft('question_author', '{}', call)).rejects.toThrow();
  expect(call).toHaveBeenCalledTimes(1);

  expect(anthropicRequestBody({ model: 'claude-sonnet-5', max_tokens: 100, messages: [{ role: 'system', content: 's' }, { role: 'system', content: 'd', cache: 'dynamic' }, { role: 'user', content: 'hi' }] }).system)
    .toEqual([{ type: 'text', text: 's', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'd' }]);
  const parsed = await readAnthropicCompletion(sseResponse([
    sseEvent('message_start', { message: { id: 'm1', type: 'message', model: 'claude-sonnet-5', content: [], usage: { input_tokens: 10, cache_creation_input_tokens: 4, cache_read_input_tokens: 6 } } }),
    ...anthropicBlock(0, { type: 'thinking', thinking: '' }, { type: 'signature_delta', signature: 'sig-' }, { type: 'signature_delta', signature: 'p2' }),
    ...anthropicBlock(1, { type: 'text', text: '' }, { type: 'text_delta', text: 'ok' }),
    sseEvent('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }), sseEvent('message_stop', {}),
  ].join('')), {});
  expect(parsed).toMatchObject({ usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, cache_creation_input_tokens: 4, cache_read_input_tokens: 6 }, providerTurn: { content: [{ signature: 'sig-p2' }, { text: 'ok' }] } });
  const calls = Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, type: 'function', function: { name: `mcp_my-tool_${i}`, arguments: '{}' } }));
  expect(await readProviderCompletion(Response.json({ model: 'm', choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: calls } }] }), { allowTools: true })).toMatchObject({ toolCalls: expect.arrayContaining([expect.objectContaining({ id: 'c7' })]) });
  await expect(runStudyAgent([{ role: 'user', content: 'hi' }], { ...deps, turnTimeoutMs: -1 })).rejects.toThrow('本轮教学用时已达上限');
});

it('accepts >2MB SSE streams from high-reasoning tool turns while still rejecting runaway streams', async () => {
  const reasoningFrame = `data: ${JSON.stringify({
    choices: [{ delta: { reasoning_content: '推演' }, finish_reason: null, index: 0, logprobs: null }],
    created: 1796222067,
    id: '2a49cb72d5eea8dda30b7dfab8004ad0',
    model: 'group/auto-deepseek-v4-1-flash',
    object: 'chat.completion.chunk',
    usage: null,
  })}\n\n`;
  const toolFrame = responseFrame(
    { tool_calls: [{ index: 0, id: 'call_starter_1', type: 'function', function: { name: 'submit_starter_questions', arguments: '{"mode":"merge","starterQuestions":[]}' } }] },
    undefined,
    'tool_calls',
  );
  // ~8,500 frames * ~255 chars ≈ 2.17 MB of SSE wire text (typical of high-reasoning ~7,000-token turns)
  const openaiPayload = reasoningFrame.repeat(8_500) + toolFrame + 'data: [DONE]\n\n';
  expect(openaiPayload.length).toBeGreaterThan(2 * 1024 * 1024);
  const openaiLarge = sseResponse(openaiPayload);
  const openaiResult = await readProviderCompletion(openaiLarge, { allowTools: true });
  expect(openaiResult).toMatchObject({
    toolCalls: [{ id: 'call_starter_1', function: { name: 'submit_starter_questions' } }],
  });

  const thinkingDelta = sseEvent('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: '推演'.repeat(120) } });
  const anthropicLarge = sseResponse(anthropicStream([
    sseEvent('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }),
    thinkingDelta.repeat(7_500),
    sseEvent('content_block_stop', { index: 0 }),
    ...anthropicBlock(1, { type: 'tool_use', id: 'toolu_starter_1', name: 'submit_starter_questions', input: {} }, { type: 'input_json_delta', partial_json: '{"mode":"merge","starterQuestions":[]}' }),
  ], 'tool_use'));
  const anthropicResult = await readAnthropicCompletion(anthropicLarge, { allowTools: true });
  expect(anthropicResult).toMatchObject({
    toolCalls: [{ id: 'toolu_starter_1', function: { name: 'submit_starter_questions' } }],
  });
});
