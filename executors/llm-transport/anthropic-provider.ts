import { readBoundedText } from './bounded-response.ts';
import { LlmTransportError, postWatchedCompletion } from './provider.ts';
import {
  type CompletionUsage,
  maximumStream,
  readSseData,
  type Completion,
  type FunctionCall,
  type ProviderHooks,
} from './provider-stream.ts';

const anthropicVersion = '2023-06-01';
const maximumContent = 64_000;
const maximumArguments = 64_000;
const maximumToolCalls = 16;
const maximumBlocks = 32;
const effortLevels = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const replayableBlocks = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use']);
const dataImageRe = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i;

type AnthropicResult = Completion | { rejectedHttpStatus: number; rejectedReason?: string };
type AnthropicBlock = Record<string, unknown>;
type MessageBlock = { role: 'user' | 'assistant'; content: AnthropicBlock[] };
type StreamBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'tool_use'; id: string; name: string; initial: Record<string, unknown>; json: string; complete: boolean }
  | { type: 'raw'; block: AnthropicBlock }
  | { type: 'ignored' };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function toolArguments(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') throw new Error('Invalid tool arguments');
  if (!value.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('Invalid tool arguments');
  }
  const input = record(parsed);
  if (!input) throw new Error('Invalid tool arguments');
  return input;
}

function messageText(value: unknown): string {
  if (typeof value !== 'string' || !value.length) {
    throw new LlmTransportError('provider_configuration', '教学模型消息内容无效。');
  }
  return value;
}

function userImageBlock(part: Record<string, unknown>): AnthropicBlock {
  const imageObj = record(part.image_url);
  const rawUrl = typeof imageObj?.url === 'string' ? imageObj.url.trim() : '';
  if (!rawUrl) {
    throw new LlmTransportError('provider_configuration', '教学模型图片地址无效。');
  }
  const dataMatch = dataImageRe.exec(rawUrl);
  if (dataMatch) {
    const rawMedia = dataMatch[1]!.toLowerCase();
    const mediaType = rawMedia === 'image/jpg' ? 'image/jpeg' : rawMedia;
    const data = dataMatch[2]!.replace(/\s+/g, '');
    if (!data) {
      throw new LlmTransportError('provider_configuration', '教学模型图片数据为空。');
    }
    return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
  }
  if (rawUrl.toLowerCase().startsWith('data:')) {
    throw new LlmTransportError('provider_configuration', '教学模型图片数据格式不支持或无效。');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LlmTransportError('provider_configuration', '教学模型图片链接无效。');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new LlmTransportError('provider_configuration', 'Anthropic 协议仅支持 base64 data URL 或 HTTPS 图片链接。');
  }
  return { type: 'image', source: { type: 'url', url: parsed.href } };
}

function userMessageBlocks(content: unknown): AnthropicBlock[] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: messageText(content) }];
  }
  if (!Array.isArray(content)) {
    throw new LlmTransportError('provider_configuration', '教学模型消息内容无效。');
  }
  const blocks: AnthropicBlock[] = [];
  for (const item of content) {
    const part = record(item);
    if (!part || typeof part.type !== 'string') {
      throw new LlmTransportError('provider_configuration', '教学模型多模态消息格式无效。');
    }
    if (part.type === 'text') {
      if (typeof part.text !== 'string') {
        throw new LlmTransportError('provider_configuration', '教学模型文本分片格式无效。');
      }
      if (part.text.length > 0) blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      blocks.push(userImageBlock(part));
    } else {
      throw new LlmTransportError('provider_configuration', `教学模型不支持的内容分片类型：${part.type}`);
    }
  }
  return blocks;
}

/**
 * Translate OpenAI-shaped chat completion requests (including multimodal `user`
 * `image_url` blocks and tool use) into Anthropic's native Messages API.
 *
 * Prompt-cache topology (MAN-30): static system text and the tool list carry
 * `cache_control` breakpoints; a third rolling breakpoint rides the last block
 * of the penultimate user turn so completed history is served from cache. Any
 * `cache:'dynamic'` system content is folded into the newest user turn's tail —
 * never inside or before the cached conversation prefix, where even a handful
 * of changing bytes would end the longest-prefix match and zero the hit rate.
 */
export function anthropicRequestBody(value: unknown): Record<string, unknown> {
  const body = record(value);
  if (!body) throw new LlmTransportError('provider_configuration', '教学模型请求格式无效。');
  const cacheTtl = body.cache_ttl === '1h' ? '1h' : body.cache_ttl === '5m' ? '5m' : undefined;
  const cacheControl = () => (cacheTtl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' });
  const model = body.model;
  if (typeof model !== 'string' || !model) {
    throw new LlmTransportError('provider_configuration', '教学模型请求缺少模型名称。');
  }
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (!Number.isInteger(maxTokens) || (maxTokens as number) <= 0 || (maxTokens as number) > 1_000_000) {
    throw new LlmTransportError('provider_configuration', '教学模型请求缺少有效的生成上限。');
  }
  if (!Array.isArray(body.messages)) {
    throw new LlmTransportError('provider_configuration', '教学模型请求缺少消息。');
  }

  const staticSystem: string[] = [];
  const dynamicSystem: string[] = [];
  const messages: MessageBlock[] = [];
  const push = (role: MessageBlock['role'], blocks: AnthropicBlock[]) => {
    if (!blocks.length) throw new LlmTransportError('provider_configuration', '教学模型消息内容为空。');
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };

  for (const item of body.messages) {
    const message = record(item);
    if (!message) throw new LlmTransportError('provider_configuration', '教学模型消息格式无效。');
    if (message.role === 'system') {
      if (typeof message.content !== 'string') {
        throw new LlmTransportError('provider_configuration', '教学模型系统消息格式无效。');
      }
      if (message.cache === 'dynamic') dynamicSystem.push(message.content);
      else staticSystem.push(message.content);
      continue;
    }
    if (message.role === 'user') {
      push('user', userMessageBlocks(message.content));
      continue;
    }
    if (message.role === 'assistant') {
      const providerTurn = record(message.providerTurn);
      if (providerTurn) {
        if (providerTurn.protocol !== 'anthropic' || !Array.isArray(providerTurn.content) ||
            providerTurn.content.length === 0 || providerTurn.content.length > maximumBlocks) {
          throw new LlmTransportError('provider_configuration', '教学模型助手原始内容无效。');
        }
        const raw = providerTurn.content.map(record);
        const rawCalls = raw.filter((block): block is Record<string, unknown> => block?.type === 'tool_use');
        const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        if (raw.some(block => !block || typeof block.type !== 'string' || !replayableBlocks.has(block.type)) ||
            rawCalls.length !== calls.length ||
            rawCalls.some((block, position) => block.id !== record(calls[position])?.id)) {
          throw new LlmTransportError('provider_configuration', '教学模型原始内容与工具调用不一致。');
        }
        push('assistant', raw as AnthropicBlock[]);
        continue;
      }
      const blocks: AnthropicBlock[] = [];
      if (typeof message.content === 'string' && message.content.length) {
        blocks.push({ type: 'text', text: message.content });
      } else if (message.content !== undefined && message.content !== null && typeof message.content !== 'string') {
        throw new LlmTransportError('provider_configuration', '教学模型助手消息格式无效。');
      }
      if (Array.isArray(message.tool_calls)) {
        for (const callItem of message.tool_calls) {
          const call = record(callItem);
          const fn = record(call?.function);
          const id = call?.id;
          const name = fn?.name;
          if (typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(id) ||
              typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(name)) {
            throw new LlmTransportError('provider_configuration', '教学模型工具调用格式无效。');
          }
          let input: Record<string, unknown>;
          try {
            input = toolArguments(fn?.arguments);
          } catch {
            throw new LlmTransportError('provider_configuration', '工具调用参数必须是 JSON 对象。');
          }
          blocks.push({ type: 'tool_use', id, name, input });
        }
      }
      push('assistant', blocks);
      continue;
    }
    if (message.role === 'tool') {
      const id = message.tool_call_id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(id)) {
        throw new LlmTransportError('provider_configuration', '教学模型工具结果缺少调用标识。');
      }
      const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
      const image = record(message.image);
      const content = image?.mediaType === 'image/png' && typeof image.data === 'string'
        ? [{ type: 'text', text }, { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } }]
        : text;
      push('user', [{ type: 'tool_result', tool_use_id: id, content }]);
      continue;
    }
    throw new LlmTransportError('provider_configuration', '教学模型消息角色无效。');
  }

  const request: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    messages,
    stream: body.stream === false ? false : true,
  };
  const staticText = staticSystem.filter(Boolean).join('\n\n');
  const dynamicText = dynamicSystem.filter(Boolean).join('\n\n');
  const systemBlocks: AnthropicBlock[] = [
    ...(staticText ? [{ type: 'text', text: staticText, cache_control: cacheControl() }] : []),
    ...(dynamicText && cacheTtl === undefined ? [{ type: 'text', text: dynamicText }] : []),
  ];
  if (systemBlocks.length) request.system = systemBlocks;
  if (dynamicText && cacheTtl !== undefined) {
    const tailBlock = { type: 'text', text: dynamicText };
    const last = messages.at(-1);
    if (last?.role === 'user') last.content.push(tailBlock);
    else messages.push({ role: 'user', content: [tailBlock] });
  }
  const userPositions = messages.flatMap((message, index) => (message.role === 'user' ? [index] : []));
  if (cacheTtl !== undefined && userPositions.length >= 2) {
    const rolling = messages[userPositions[userPositions.length - 2]!]!;
    const anchor = rolling.content.at(-1);
    if (anchor && !anchor.cache_control) anchor.cache_control = cacheControl();
  }
  if (Array.isArray(body.tools) && body.tools.length) {
    const lastToolIdx = body.tools.length - 1;
    request.tools = body.tools.map((toolItem, idx) => {
      const tool = record(toolItem);
      const fn = record(tool?.function);
      const name = fn?.name;
      if (!fn || typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(name)) {
        throw new LlmTransportError('provider_configuration', '教学模型工具定义无效。');
      }
      return {
        name,
        ...(typeof fn.description === 'string' && fn.description ? { description: fn.description } : {}),
        input_schema: record(fn.parameters) ?? { type: 'object', properties: {} },
        ...(cacheTtl !== undefined && idx === lastToolIdx ? { cache_control: cacheControl() } : {}),
      };
    });
  }
  const effort = body.reasoning_effort;
  if (effort !== undefined && effort !== 'default') {
    if (typeof effort !== 'string' || !effortLevels.has(effort)) {
      throw new LlmTransportError('provider_configuration', '该教学模型不支持所选思考强度。');
    }
    request.output_config = { effort };
  }
  return request;
}

function readAnthropicMessage(value: unknown, hooks: ProviderHooks): Completion {
  const message = record(value);
  if (!message || (message.type !== undefined && message.type !== 'message')) {
    const failure = record(message?.error);
    throw new Error(typeof failure?.message === 'string' ? failure.message : 'Invalid completion');
  }
  const model = message.model;
  if (model !== undefined && model !== null) hooks.model?.(model);
  if (!Array.isArray(message.content) || message.content.length > maximumBlocks) throw new Error('Invalid completion');
  const rawUsage = record(message.usage);
  const usage = anthropicUsage(
    rawUsage?.input_tokens,
    rawUsage?.output_tokens,
    rawUsage?.cache_creation_input_tokens,
    rawUsage?.cache_read_input_tokens,
  );
  const stop = message.stop_reason;
  if (stop === 'max_tokens') {
    let partial = '';
    for (const item of message.content) {
      const b = record(item);
      if (b?.type === 'text' && typeof b.text === 'string' && partial.length + b.text.length <= maximumContent) partial += b.text;
    }
    return { id: message.id, model, truncated: true, ...(partial ? { content: partial } : {}), ...(usage ? { usage } : {}) };
  }

  let content = '';
  const calls: FunctionCall[] = [];
  for (const item of message.content) {
    const block = record(item);
    if (block?.type === 'text' && typeof block.text === 'string') {
      content += block.text;
      if (content.length > maximumContent) throw new Error('Completion content too large');
    } else if (block?.type === 'tool_use') {
      if (!hooks.allowTools) throw new Error('Unexpected completion channel');
      const id = block.id;
      const name = block.name;
      const input = record(block.input);
      if (!input || JSON.stringify(input).length > maximumArguments) throw new Error('Invalid tool input');
      if (typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(id) ||
          typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(name)) {
        throw new Error('Incomplete tool call');
      }
      calls.push({ id, type: 'function', function: { name, arguments: JSON.stringify(input) } });
      if (calls.length > maximumToolCalls) throw new Error('Too many tool calls');
    } else if (block?.type !== 'thinking' && block?.type !== 'redacted_thinking') {
      throw new Error('Unexpected completion channel');
    }
  }

  if (stop === 'tool_use') {
    if (!hooks.allowTools || !calls.length) throw new Error('Incomplete tool call');
    if (new Set(calls.map(call => call.id)).size !== calls.length) throw new Error('Incomplete tool calls');
    return {
      id: message.id,
      model,
      toolCalls: calls,
      providerTurn: { protocol: 'anthropic', content: message.content as unknown[] },
      ...(usage ? { usage } : {}),
    };
  }
  if (stop === 'end_turn' || stop === 'stop_sequence' || stop === 'refusal') {
    if (calls.length) throw new Error('Incomplete tool call');
    return {
      id: message.id,
      model,
      content,
      providerTurn: { protocol: 'anthropic', content: message.content as unknown[] },
      ...(usage ? { usage } : {}),
    };
  }
  throw new Error('Unusable completion');
}

function tokenCount(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isFinite(value) || value < 0) {
    throw new Error('Invalid completion usage');
  }
  return value;
}

function anthropicUsage(input: unknown, output: unknown, cacheCreation?: unknown, cacheRead?: unknown): CompletionUsage | undefined {
  const prompt_tokens = tokenCount(input);
  const completion_tokens = tokenCount(output);
  const cache_creation_input_tokens = tokenCount(cacheCreation);
  const cache_read_input_tokens = tokenCount(cacheRead);
  if (prompt_tokens === undefined && completion_tokens === undefined &&
      cache_creation_input_tokens === undefined && cache_read_input_tokens === undefined) {
    return undefined;
  }
  const inputParts = [prompt_tokens, cache_creation_input_tokens, cache_read_input_tokens];
  const cache_total_input_tokens = inputParts.some(part => part !== undefined)
    ? inputParts.reduce<number>((sum, part) => sum + (part ?? 0), 0)
    : undefined;
  return {
    ...(prompt_tokens === undefined ? {} : { prompt_tokens }),
    ...(completion_tokens === undefined ? {} : { completion_tokens }),
    ...(prompt_tokens === undefined || completion_tokens === undefined ? {} : { total_tokens: prompt_tokens + completion_tokens }),
    ...(cache_creation_input_tokens === undefined ? {} : { cache_creation_input_tokens }),
    ...(cache_read_input_tokens === undefined ? {} : { cache_read_input_tokens }),
    ...(cache_total_input_tokens === undefined ? {} : { cache_total_input_tokens }),
  };
}

function blockIndex(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) >= maximumBlocks) {
    throw new Error('Invalid content block');
  }
  return value as number;
}

export async function readAnthropicCompletion(response: Response, hooks: ProviderHooks): Promise<Completion> {
  if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream') {
    const text = await readBoundedText(response, maximumStream);
    hooks.onActivity?.();
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error('Invalid completion');
    }
    return readAnthropicMessage(value, hooks);
  }

  let content = '';
  let model: unknown;
  let id: unknown;
  let finished = false;
  let stopReason: string | undefined;
  let truncated = false;
  let usage: CompletionUsage | undefined;
  let sawToolBlock = false;
  const calls: FunctionCall[] = [];
  const blocks: (StreamBlock | undefined)[] = [];
  const rawContent: AnthropicBlock[] = [];

  const appendText = async (text: string) => {
    if (!text) return;
    content += text;
    if (content.length > maximumContent) throw new Error('Completion content too large');
    if (!sawToolBlock) await hooks.content?.(content);
  };

  let received = 0;
  await readSseData(response, async (payload) => {
    received += payload.length;
    if (received > maximumStream) throw new Error('Completion stream too large');
    if (payload === '[DONE]') {
      finished = true;
      return true;
    }
    const event = record(JSON.parse(payload));
    if (!event || typeof event.type !== 'string') throw new Error('Invalid completion event');
    switch (event.type) {
      case 'message_start': {
        const message = record(event.message);
        if (!message) throw new Error('Invalid completion event');
        if (message.model !== undefined && message.model !== null) {
          hooks.model?.(message.model);
          model = message.model;
        }
        id ??= message.id;
        const rawUsage = record(message.usage);
        usage = anthropicUsage(
          rawUsage?.input_tokens,
          undefined,
          rawUsage?.cache_creation_input_tokens,
          rawUsage?.cache_read_input_tokens,
        ) ?? usage;
        return false;
      }
      case 'content_block_start': {
        const index = blockIndex(event.index);
        const block = record(event.content_block);
        if (!block || blocks[index]) throw new Error('Invalid content block');
        if (block.type === 'text') {
          const text = typeof block.text === 'string' ? block.text : '';
          blocks[index] = { type: 'text', text };
          rawContent[index] = { ...block, text };
          await appendText(text);
        } else if (block.type === 'tool_use') {
          if (!hooks.allowTools) throw new Error('Unexpected completion channel');
          const callId = block.id;
          const name = block.name;
          const initial = block.input === undefined ? {} : record(block.input);
          if (!initial || JSON.stringify(initial).length > maximumArguments) throw new Error('Invalid tool input');
          if (typeof callId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(callId) ||
              typeof name !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(name) || !initial) {
            throw new Error('Incomplete tool call');
          }
          blocks[index] = { type: 'tool_use', id: callId, name, initial, json: '', complete: false };
          rawContent[index] = { ...block, input: initial };
          sawToolBlock = true;
          await hooks.toolCallsStart?.({ id: callId, name });
        } else if (block.type === 'thinking') {
          const thinking = typeof block.thinking === 'string' ? block.thinking : '';
          const signature = typeof block.signature === 'string' ? block.signature : '';
          blocks[index] = { type: 'thinking', thinking, signature };
          rawContent[index] = { ...block, thinking };
          if (thinking) await hooks.thinking?.(thinking);
        } else if (block.type === 'redacted_thinking') {
          blocks[index] = { type: 'raw', block };
          rawContent[index] = block;
        } else {
          throw new Error('Unsupported completion block');
        }
        return false;
      }
      case 'content_block_delta': {
        const block = blocks[blockIndex(event.index)];
        const delta = record(event.delta);
        if (!block || !delta || typeof delta.type !== 'string') throw new Error('Invalid completion event');
        if (delta.type === 'text_delta') {
          if (block.type !== 'text' || typeof delta.text !== 'string') throw new Error('Invalid completion event');
          block.text += delta.text;
          rawContent[event.index as number] = { ...rawContent[event.index as number]!, text: block.text };
          await appendText(delta.text);
        } else if (delta.type === 'input_json_delta') {
          if (block.type !== 'tool_use' || block.complete || typeof delta.partial_json !== 'string') {
            throw new Error('Invalid completion event');
          }
          block.json += delta.partial_json;
          if (block.json.length > maximumArguments) throw new Error('Tool call too large');
        } else if (delta.type === 'thinking_delta') {
          if (block.type !== 'thinking' || typeof delta.thinking !== 'string') throw new Error('Invalid completion event');
          block.thinking += delta.thinking;
          rawContent[event.index as number] = {
            ...rawContent[event.index as number]!,
            thinking: block.thinking,
          };
          if (delta.thinking) await hooks.thinking?.(delta.thinking);
        } else if (delta.type === 'signature_delta') {
          if (block.type !== 'thinking' || typeof delta.signature !== 'string') throw new Error('Invalid completion event');
          block.signature += delta.signature;
          rawContent[event.index as number] = {
            ...rawContent[event.index as number]!,
            signature: block.signature,
          };
        } else if (delta.type === 'citations_delta') {
          if (block.type !== 'text') throw new Error('Invalid completion event');
          const raw = rawContent[event.index as number]!;
          const citations = Array.isArray(raw.citations) ? raw.citations : [];
          rawContent[event.index as number] = { ...raw, citations: [...citations, delta.citation] };
        } else {
          throw new Error('Unsupported completion delta');
        }
        return false;
      }
      case 'content_block_stop': {
        const block = blocks[blockIndex(event.index)];
        if (!block) throw new Error('Invalid completion event');
        if (block.type === 'tool_use') {
          if (block.complete) throw new Error('Invalid completion event');
          block.complete = true;
          const input = block.json.trim() ? toolArguments(block.json) : block.initial;
          rawContent[event.index as number] = { ...rawContent[event.index as number]!, input };
          if (calls.length >= maximumToolCalls) throw new Error('Too many tool calls');
          calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(input) } });
        }
        return false;
      }
      case 'message_delta': {
        const delta = record(event.delta);
        if (typeof delta?.stop_reason === 'string') stopReason = delta.stop_reason;
        const rawUsage = record(event.usage);
        const previous = usage ?? {};
        const output = tokenCount(rawUsage?.output_tokens);
        usage = anthropicUsage(
          rawUsage?.input_tokens ?? previous.prompt_tokens,
          output ?? previous.completion_tokens,
          rawUsage?.cache_creation_input_tokens ?? previous.cache_creation_input_tokens,
          rawUsage?.cache_read_input_tokens ?? previous.cache_read_input_tokens,
        );
        if (stopReason === 'max_tokens') truncated = true;
        return false;
      }
      case 'message_stop':
        finished = true;
        return true;
      case 'error': {
        const failure = record(event.error);
        throw new Error(typeof failure?.message === 'string' ? failure.message : 'Provider stream failed');
      }
      default:
        return false;
    }
  }, undefined, hooks.onActivity);

  if (!finished) throw new Error('Incomplete completion stream');
  if (truncated) return { id, model, truncated: true, ...(content ? { content } : {}), ...(usage ? { usage } : {}) };
  if (!stopReason) throw new Error('Incomplete completion stream');
  if (blocks.some(block => block?.type === 'tool_use' && !block.complete)) throw new Error('Incomplete tool call');
  const providerContent = rawContent.filter((block): block is AnthropicBlock => block !== undefined);
  if (stopReason === 'tool_use') {
    if (!hooks.allowTools || !calls.length) throw new Error('Incomplete tool call');
    if (new Set(calls.map(call => call.id)).size !== calls.length) throw new Error('Incomplete tool calls');
    return {
      id,
      model,
      toolCalls: calls,
      providerTurn: { protocol: 'anthropic', content: providerContent as unknown[] },
      ...(usage ? { usage } : {}),
    };
  }
  if (calls.length) throw new Error('Incomplete tool call');
  if (stopReason === 'end_turn' || stopReason === 'stop_sequence' || stopReason === 'refusal') {
    return {
      id,
      model,
      content,
      providerTurn: { protocol: 'anthropic', content: providerContent as unknown[] },
      ...(usage ? { usage } : {}),
    };
  }
  throw new Error('Unusable completion');
}

export async function requestAnthropicCompletion(
  endpoint: string,
  body: string,
  apiKey: string | undefined,
  clientRequestId: string,
  hooks: ProviderHooks,
  externalSignal?: AbortSignal,
): Promise<AnthropicResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new LlmTransportError('provider_configuration', '教学模型请求格式无效。');
  }
  const requestBody = anthropicRequestBody(parsed);
  const headers = new Headers({
    'content-type': 'application/json',
    accept: 'text/event-stream, application/json',
    'anthropic-version': anthropicVersion,
    'x-client-request-id': clientRequestId,
  });
  if (apiKey) headers.set('x-api-key', apiKey);
  if (record(parsed)?.cache_ttl === '1h') headers.set('anthropic-beta', 'extended-cache-ttl-2025-04-11');
  return postWatchedCompletion(
    endpoint,
    headers,
    JSON.stringify(requestBody),
    hooks,
    externalSignal,
    readAnthropicCompletion,
    'invalid anthropic response',
  );
}
