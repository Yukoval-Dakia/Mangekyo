import { readBoundedText } from '@mangekyo/executor-connectors/http';
import { isRecord } from '@mangekyo/kernel';
import { LlmTransportError, postWatchedCompletion, type ProviderRejection } from './provider.ts';
import {
  type Completion,
  type CompletionUsage,
  type FunctionCall,
  maximumStream,
  ProviderPayloadError,
  ProviderProtocolError,
  type ProviderHooks,
  readSseData,
} from './provider-stream.ts';
import { extractStructuredProviderError } from './stream-watchdog.ts';

const maximumContent = 64_000;
const maximumArguments = 64_000;
const maximumToolCalls = 16;
const maximumBlocks = 32;
const effortLevels = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const replayableBlocks = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use']);
const dataImageRe = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i;
const callIdRe = /^[A-Za-z0-9_.:-]{1,200}$/;
const toolNameRe = /^[A-Za-z0-9_-]{1,80}$/;

type AnthropicResult = Completion | ProviderRejection;
type AnthropicBlock = Record<string, unknown>;
type MessageBlock = { role: 'user' | 'assistant'; content: AnthropicBlock[] };
type StreamBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'tool_use'; id: string; name: string; initial: Record<string, unknown>; json: string; complete: boolean }
  | { type: 'raw'; block: AnthropicBlock };

const asRecord = (value: unknown): Record<string, unknown> | undefined => (isRecord(value) ? value : undefined);
const cfgError = (message: string) => new LlmTransportError('provider_configuration', message);

function toolArguments(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') {
    throw new ProviderProtocolError('invalid_tool_argument', 'Invalid tool arguments', false);
  }
  if (!value.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (isRecord(parsed)) return parsed;
  } catch { /* throw below */ }
  throw new ProviderProtocolError('invalid_tool_argument', 'Invalid tool arguments', false);
}

function userImageBlock(part: Record<string, unknown>): AnthropicBlock {
  const rawUrl = typeof asRecord(part.image_url)?.url === 'string' ? (asRecord(part.image_url)!.url as string).trim() : '';
  if (!rawUrl) throw cfgError('教学模型图片地址无效。');
  const dataMatch = dataImageRe.exec(rawUrl);
  if (dataMatch) {
    const rawMedia = dataMatch[1]!.toLowerCase();
    const data = dataMatch[2]!.replace(/\s+/g, '');
    if (!data) throw cfgError('教学模型图片数据为空。');
    return { type: 'image', source: { type: 'base64', media_type: rawMedia === 'image/jpg' ? 'image/jpeg' : rawMedia, data } };
  }
  if (rawUrl.toLowerCase().startsWith('data:')) throw cfgError('教学模型图片数据格式不支持或无效。');
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { throw cfgError('教学模型图片链接无效。'); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw cfgError('Anthropic 协议仅支持 base64 data URL 或 HTTPS 图片链接。');
  }
  return { type: 'image', source: { type: 'url', url: parsed.href } };
}

function userMessageBlocks(content: unknown): AnthropicBlock[] {
  if (typeof content === 'string') {
    if (!content.length) throw cfgError('教学模型消息内容无效。');
    return [{ type: 'text', text: content }];
  }
  if (!Array.isArray(content)) throw cfgError('教学模型消息内容无效。');
  const blocks: AnthropicBlock[] = [];
  for (const item of content) {
    const part = asRecord(item);
    if (!part || typeof part.type !== 'string') throw cfgError('教学模型多模态消息格式无效。');
    if (part.type === 'text') {
      if (typeof part.text !== 'string') throw cfgError('教学模型文本分片格式无效。');
      if (part.text.length > 0) blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      blocks.push(userImageBlock(part));
    } else {
      throw cfgError(`教学模型不支持的内容分片类型：${part.type}`);
    }
  }
  return blocks;
}

/**
 * Translate OpenAI-shaped chat completion requests (including multimodal `user`
 * `image_url` blocks, tool use, and prompt-cache breakpoints) into Anthropic Messages API.
 */
export function anthropicRequestBody(value: unknown): Record<string, unknown> {
  const body = asRecord(value);
  if (!body) throw cfgError('教学模型请求格式无效。');
  const cacheTtl = body.cache_ttl === '1h' ? '1h' : body.cache_ttl === '5m' ? '5m' : undefined;
  const cacheControl = () => (cacheTtl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' });
  const model = body.model;
  if (typeof model !== 'string' || !model) throw cfgError('教学模型请求缺少模型名称。');
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (!Number.isInteger(maxTokens) || (maxTokens as number) <= 0 || (maxTokens as number) > 1_000_000) {
    throw cfgError('教学模型请求缺少有效的生成上限。');
  }
  if (!Array.isArray(body.messages)) throw cfgError('教学模型请求缺少消息。');

  const staticSystem: string[] = [];
  const dynamicSystem: string[] = [];
  const messages: MessageBlock[] = [];
  const push = (role: MessageBlock['role'], blocks: AnthropicBlock[]) => {
    if (!blocks.length) throw cfgError('教学模型消息内容为空。');
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...blocks);
    else messages.push({ role, content: [...blocks] });
  };

  for (const item of body.messages) {
    const message = asRecord(item);
    if (!message) throw cfgError('教学模型消息格式无效。');
    if (message.role === 'system') {
      if (typeof message.content !== 'string') throw cfgError('教学模型系统消息格式无效。');
      (message.cache === 'dynamic' ? dynamicSystem : staticSystem).push(message.content);
      continue;
    }
    if (message.role === 'user') {
      push('user', userMessageBlocks(message.content));
      continue;
    }
    if (message.role === 'assistant') {
      const providerTurn = asRecord(message.providerTurn);
      if (providerTurn) {
        if (providerTurn.protocol !== 'anthropic' || !Array.isArray(providerTurn.content) ||
            providerTurn.content.length === 0 || providerTurn.content.length > maximumBlocks) {
          throw cfgError('教学模型助手原始内容无效。');
        }
        const raw = providerTurn.content.map(asRecord);
        const rawCalls = raw.filter((block): block is Record<string, unknown> => block?.type === 'tool_use');
        const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
        if (raw.some(block => !block || typeof block.type !== 'string' || !replayableBlocks.has(block.type)) ||
            rawCalls.length !== calls.length ||
            rawCalls.some((block, position) => block.id !== asRecord(calls[position])?.id)) {
          throw cfgError('教学模型原始内容与工具调用不一致。');
        }
        push('assistant', raw as AnthropicBlock[]);
        continue;
      }
      const blocks: AnthropicBlock[] = [];
      if (typeof message.content === 'string' && message.content.length) blocks.push({ type: 'text', text: message.content });
      else if (message.content !== undefined && message.content !== null && typeof message.content !== 'string') {
        throw cfgError('教学模型助手消息格式无效。');
      }
      if (Array.isArray(message.tool_calls)) {
        for (const callItem of message.tool_calls) {
          const call = asRecord(callItem);
          const fn = asRecord(call?.function);
          if (typeof call?.id !== 'string' || !callIdRe.test(call.id) || typeof fn?.name !== 'string' || !toolNameRe.test(fn.name)) {
            throw cfgError('教学模型工具调用格式无效。');
          }
          let input: Record<string, unknown>;
          try {
            input = toolArguments(fn.arguments);
          } catch {
            throw cfgError('工具调用参数必须是 JSON 对象。');
          }
          blocks.push({ type: 'tool_use', id: call.id, name: fn.name, input });
        }
      }
      push('assistant', blocks);
      continue;
    }
    if (message.role === 'tool') {
      const id = message.tool_call_id;
      if (typeof id !== 'string' || !callIdRe.test(id)) throw cfgError('教学模型工具结果缺少调用标识。');
      const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
      const image = asRecord(message.image);
      const content = image?.mediaType === 'image/png' && typeof image.data === 'string'
        ? [{ type: 'text', text }, { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } }]
        : text;
      push('user', [{ type: 'tool_result', tool_use_id: id, content, ...(message.is_error === true ? { is_error: true } : {}) }]);
      continue;
    }
    throw cfgError('教学模型消息角色无效。');
  }

  const request: Record<string, unknown> = { model, max_tokens: maxTokens, messages, stream: body.stream !== false };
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
    const anchor = messages[userPositions[userPositions.length - 2]!]!.content.at(-1);
    if (anchor && !anchor.cache_control) anchor.cache_control = cacheControl();
  }
  if (Array.isArray(body.tools) && body.tools.length) {
    const lastToolIdx = body.tools.length - 1;
    request.tools = body.tools.map((toolItem, idx) => {
      const fn = asRecord(asRecord(toolItem)?.function);
      if (!fn || typeof fn.name !== 'string' || !toolNameRe.test(fn.name)) throw cfgError('教学模型工具定义无效。');
      return {
        name: fn.name,
        ...(typeof fn.description === 'string' && fn.description ? { description: fn.description } : {}),
        input_schema: asRecord(fn.parameters) ?? { type: 'object', properties: {} },
        ...(cacheTtl !== undefined && idx === lastToolIdx ? { cache_control: cacheControl() } : {}),
      };
    });
    const tc = body.tool_choice;
    if (tc === 'auto') request.tool_choice = { type: 'auto' };
    else if (tc === 'required') request.tool_choice = { type: 'any' };
    else if (tc === 'none') request.tool_choice = { type: 'none' };
    else if (isRecord(tc) && tc.type === 'function' && isRecord(tc.function) && typeof tc.function.name === 'string') {
      request.tool_choice = { type: 'tool', name: tc.function.name };
    }
  }
  const effort = body.reasoning_effort;
  if (effort !== undefined && effort !== 'default') {
    if (typeof effort !== 'string' || !effortLevels.has(effort)) throw cfgError('该教学模型不支持所选思考强度。');
    request.output_config = { effort };
  }
  return request;
}

function validateToolUseHeader(block: Record<string, unknown>, allowTools: boolean | undefined, allowUndefinedInput: boolean) {
  if (!allowTools) throw new ProviderProtocolError('unexpected_channel', 'Unexpected completion channel', false);
  const input = allowUndefinedInput && block.input === undefined ? {} : asRecord(block.input);
  if (!input || JSON.stringify(input).length > maximumArguments) {
    throw new ProviderProtocolError('invalid_tool_input', 'Invalid tool input', false);
  }
  if (typeof block.id !== 'string' || !callIdRe.test(block.id) || typeof block.name !== 'string' || !toolNameRe.test(block.name)) {
    throw new ProviderProtocolError('incomplete_tool_call', 'Incomplete tool call', true);
  }
  return { id: block.id, name: block.name, input };
}

function finalizeAnthropicCompletion(params: {
  readonly id: unknown;
  readonly model: unknown;
  readonly stopReason: unknown;
  readonly content: string;
  readonly calls: FunctionCall[];
  readonly providerContent: unknown[];
  readonly usage: CompletionUsage | undefined;
  readonly allowTools: boolean | undefined;
}): Completion {
  const { id, model, stopReason, content, calls, providerContent, usage, allowTools } = params;
  const providerTurn = { protocol: 'anthropic' as const, content: providerContent };
  if (stopReason === 'tool_use') {
    if (!allowTools || !calls.length) {
      throw new ProviderProtocolError('incomplete_tool_call', 'Incomplete tool call', true);
    }
    if (new Set(calls.map(call => call.id)).size !== calls.length) {
      throw new ProviderProtocolError('incomplete_tool_calls', 'Incomplete tool calls', true);
    }
    return { id, model, toolCalls: calls, providerTurn, ...(usage ? { usage } : {}) };
  }
  if (calls.length) throw new ProviderProtocolError('incomplete_tool_call', 'Incomplete tool call', true);
  if (stopReason === 'end_turn' || stopReason === 'stop_sequence' || stopReason === 'refusal') {
    return { id, model, content, providerTurn, ...(usage ? { usage } : {}) };
  }
  throw new ProviderProtocolError('unusable_completion', 'Unusable completion', false);
}

function readAnthropicMessage(value: unknown, hooks: ProviderHooks): Completion {
  const message = asRecord(value);
  if (!message || (message.type !== undefined && message.type !== 'message')) {
    const failure = asRecord(message?.error);
    if (failure) {
      throw new ProviderPayloadError(
        extractStructuredProviderError(message),
        typeof failure.message === 'string' ? failure.message : 'Provider response failed',
      );
    }
    throw new ProviderProtocolError('invalid_completion', 'Invalid completion', true);
  }
  const model = message.model;
  if (model !== undefined && model !== null) hooks.model?.(model);
  if (!Array.isArray(message.content) || message.content.length > maximumBlocks) {
    throw new ProviderProtocolError('invalid_completion', 'Invalid completion', true);
  }
  const rawUsage = asRecord(message.usage);
  const usage = anthropicUsage(
    rawUsage?.input_tokens, rawUsage?.output_tokens, rawUsage?.cache_creation_input_tokens, rawUsage?.cache_read_input_tokens,
  );
  const stop = message.stop_reason;
  if (hooks.strictCompletion && stop === 'refusal') {
    throw new ProviderProtocolError('unusable_completion', 'Unusable completion', false);
  }
  if (stop === 'max_tokens') {
    let partial = '';
    for (const item of message.content) {
      const b = asRecord(item);
      if (b?.type === 'text' && typeof b.text === 'string' && partial.length + b.text.length <= maximumContent) partial += b.text;
    }
    return { id: message.id, model, truncated: true, ...(partial ? { content: partial } : {}), ...(usage ? { usage } : {}) };
  }

  let content = '';
  const calls: FunctionCall[] = [];
  for (const item of message.content) {
    const block = asRecord(item);
    if (block?.type === 'text' && typeof block.text === 'string') {
      content += block.text;
      if (content.length > maximumContent) {
        throw new ProviderProtocolError('content_too_large', 'Completion content too large', false);
      }
    } else if (block?.type === 'tool_use') {
      const { id, name, input } = validateToolUseHeader(block, hooks.allowTools, false);
      calls.push({ id, type: 'function', function: { name, arguments: JSON.stringify(input) } });
      if (calls.length > maximumToolCalls) {
        throw new ProviderProtocolError('too_many_tool_calls', 'Too many tool calls', false);
      }
    } else if (block?.type !== 'thinking' && block?.type !== 'redacted_thinking') {
      throw new ProviderProtocolError('unexpected_channel', 'Unexpected completion channel', false);
    }
  }
  return finalizeAnthropicCompletion({
    id: message.id, model, stopReason: stop, content, calls, providerContent: message.content, usage, allowTools: hooks.allowTools,
  });
}

function tokenCount(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isFinite(value) || value < 0) {
    throw new ProviderProtocolError('invalid_usage', 'Invalid completion usage', false);
  }
  return value;
}

function anthropicUsage(input: unknown, output: unknown, cacheCreation?: unknown, cacheRead?: unknown): CompletionUsage | undefined {
  const prompt_tokens = tokenCount(input);
  const completion_tokens = tokenCount(output);
  const cache_creation_input_tokens = tokenCount(cacheCreation);
  const cache_read_input_tokens = tokenCount(cacheRead);
  const inputParts = [prompt_tokens, cache_creation_input_tokens, cache_read_input_tokens];
  if (completion_tokens === undefined && inputParts.every(part => part === undefined)) return undefined;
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
    throw new ProviderProtocolError('invalid_content_block', 'Invalid content block', false);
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
      throw new ProviderProtocolError('invalid_completion', 'Invalid completion', true);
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
    if (content.length > maximumContent) {
      throw new ProviderProtocolError('content_too_large', 'Completion content too large', false);
    }
    if (!sawToolBlock) await hooks.content?.(content);
  };

  let received = 0;
  await readSseData(response, async payload => {
    received += payload.length;
    if (received > maximumStream) {
      throw new ProviderProtocolError('stream_too_large', 'Completion stream too large', false);
    }
    if (payload === '[DONE]') {
      finished = true;
      return true;
    }
    const event = asRecord(JSON.parse(payload));
    if (!event || typeof event.type !== 'string') {
      throw new ProviderProtocolError('invalid_event', 'Invalid completion event', true);
    }
    switch (event.type) {
      case 'message_start': {
        const message = asRecord(event.message);
        if (!message) throw new ProviderProtocolError('invalid_event', 'Invalid completion event', true);
        if (message.model !== undefined && message.model !== null) {
          hooks.model?.(message.model);
          model = message.model;
        }
        id ??= message.id;
        const rawUsage = asRecord(message.usage);
        usage = anthropicUsage(rawUsage?.input_tokens, undefined, rawUsage?.cache_creation_input_tokens, rawUsage?.cache_read_input_tokens) ?? usage;
        return false;
      }
      case 'content_block_start': {
        const index = blockIndex(event.index);
        const block = asRecord(event.content_block);
        if (!block || blocks[index]) {
          throw new ProviderProtocolError('invalid_content_block', 'Invalid content block', false);
        }
        if (block.type === 'text') {
          const text = typeof block.text === 'string' ? block.text : '';
          blocks[index] = { type: 'text', text };
          rawContent[index] = { ...block, text };
          await appendText(text);
        } else if (block.type === 'tool_use') {
          const { id: callId, name, input: initial } = validateToolUseHeader(block, hooks.allowTools, true);
          blocks[index] = { type: 'tool_use', id: callId, name, initial, json: '', complete: false };
          rawContent[index] = { ...block, input: initial };
          sawToolBlock = true;
          await hooks.toolCallsStart?.({ id: callId, name });
        } else if (block.type === 'thinking') {
          const thinking = typeof block.thinking === 'string' ? block.thinking : '';
          blocks[index] = { type: 'thinking', thinking, signature: typeof block.signature === 'string' ? block.signature : '' };
          rawContent[index] = { ...block, thinking };
          if (thinking) await hooks.thinking?.(thinking);
        } else if (block.type === 'redacted_thinking') {
          blocks[index] = { type: 'raw', block };
          rawContent[index] = block;
        } else {
          throw new ProviderProtocolError('unsupported_block', 'Unsupported completion block', false);
        }
        return false;
      }
      case 'content_block_delta': {
        const index = blockIndex(event.index);
        const block = blocks[index];
        const delta = asRecord(event.delta);
        if (!block || !delta || typeof delta.type !== 'string') {
          throw new ProviderProtocolError('invalid_event', 'Invalid completion event', true);
        }
        if (delta.type === 'text_delta') {
          if (block.type !== 'text' || typeof delta.text !== 'string') {
            throw new ProviderProtocolError('invalid_event', 'Invalid completion event', true);
          }
          block.text += delta.text;
          rawContent[index] = { ...rawContent[index]!, text: block.text };
          await appendText(delta.text);
        } else if (delta.type === 'input_json_delta') {
          if (block.type !== 'tool_use' || block.complete || typeof delta.partial_json !== 'string') {
            throw new ProviderProtocolError('invalid_event', 'Invalid completion event', true);
          }
          block.json += delta.partial_json;
          if (block.json.length > maximumArguments) {
            throw new ProviderProtocolError('tool_call_too_large', 'Tool call too large', false);
          }
          if (delta.partial_json.length > 0) await hooks.toolCallDelta?.({ id: block.id, name: block.name, arguments: block.json });
        } else if (delta.type === 'thinking_delta') {
          if (block.type !== 'thinking' || typeof delta.thinking !== 'string') {
            throw new ProviderProtocolError('invalid_event', 'Invalid completion event', true);
          }
          block.thinking += delta.thinking;
          rawContent[index] = { ...rawContent[index]!, thinking: block.thinking };
          if (delta.thinking) await hooks.thinking?.(delta.thinking);
        } else if (delta.type === 'signature_delta') {
          if (block.type !== 'thinking' || typeof delta.signature !== 'string') {
            throw new ProviderProtocolError('invalid_event', 'Invalid completion event', true);
          }
          block.signature += delta.signature;
          rawContent[index] = { ...rawContent[index]!, signature: block.signature };
        } else if (delta.type === 'citations_delta') {
          if (block.type !== 'text') throw new ProviderProtocolError('invalid_event', 'Invalid completion event', true);
          const raw = rawContent[index]!;
          rawContent[index] = { ...raw, citations: [...(Array.isArray(raw.citations) ? raw.citations : []), delta.citation] };
        } else {
          throw new ProviderProtocolError('unsupported_delta', 'Unsupported completion delta', false);
        }
        return false;
      }
      case 'content_block_stop': {
        const index = blockIndex(event.index);
        const block = blocks[index];
        if (!block) throw new ProviderProtocolError('invalid_event', 'Invalid completion event', true);
        if (block.type === 'tool_use') {
          if (block.complete) throw new ProviderProtocolError('invalid_event', 'Invalid completion event', true);
          block.complete = true;
          const input = block.json.trim() ? toolArguments(block.json) : block.initial;
          rawContent[index] = { ...rawContent[index]!, input };
          if (calls.length >= maximumToolCalls) {
            throw new ProviderProtocolError('too_many_tool_calls', 'Too many tool calls', false);
          }
          calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(input) } });
        }
        return false;
      }
      case 'message_delta': {
        const delta = asRecord(event.delta);
        if (typeof delta?.stop_reason === 'string') stopReason = delta.stop_reason;
        const rawUsage = asRecord(event.usage);
        const prev = usage ?? {};
        usage = anthropicUsage(
          rawUsage?.input_tokens ?? prev.prompt_tokens,
          tokenCount(rawUsage?.output_tokens) ?? prev.completion_tokens,
          rawUsage?.cache_creation_input_tokens ?? prev.cache_creation_input_tokens,
          rawUsage?.cache_read_input_tokens ?? prev.cache_read_input_tokens,
        );
        if (stopReason === 'max_tokens') truncated = true;
        return false;
      }
      case 'message_stop':
        finished = true;
        return true;
      case 'error': {
        const failure = asRecord(event.error);
        throw new ProviderPayloadError(
          extractStructuredProviderError(event),
          typeof failure?.message === 'string' ? failure.message : 'Provider stream failed',
        );
      }
      default:
        return false;
    }
  }, undefined, hooks.onActivity);

  if (!finished) throw new ProviderProtocolError('incomplete_stream', 'Incomplete completion stream', true);
  if (hooks.strictCompletion && stopReason === 'refusal') {
    throw new ProviderProtocolError('unusable_completion', 'Unusable completion', false);
  }
  if (truncated) return { id, model, truncated: true, ...(content ? { content } : {}), ...(usage ? { usage } : {}) };
  if (!stopReason) throw new ProviderProtocolError('incomplete_stream', 'Incomplete completion stream', true);
  if (blocks.some(block => block?.type === 'tool_use' && !block.complete)) {
    throw new ProviderProtocolError('incomplete_tool_call', 'Incomplete tool call', true);
  }
  return finalizeAnthropicCompletion({
    id, model, stopReason, content, calls,
    providerContent: rawContent.filter((block): block is AnthropicBlock => block !== undefined),
    usage, allowTools: hooks.allowTools,
  });
}

export async function requestAnthropicCompletion(
  endpoint: string, body: string, apiKey: string | undefined, clientRequestId: string,
  hooks: ProviderHooks, externalSignal?: AbortSignal,
): Promise<AnthropicResult> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw cfgError('教学模型请求格式无效。');
  }
  const requestBody = anthropicRequestBody(parsed);
  const headers = new Headers({
    'content-type': 'application/json',
    accept: 'text/event-stream, application/json',
    'anthropic-version': '2023-06-01',
    'x-client-request-id': clientRequestId,
  });
  if (apiKey) headers.set('x-api-key', apiKey);
  if (asRecord(parsed)?.cache_ttl === '1h') headers.set('anthropic-beta', 'extended-cache-ttl-2025-04-11');
  return postWatchedCompletion(
    endpoint, headers, JSON.stringify(requestBody), hooks, externalSignal, readAnthropicCompletion, 'invalid anthropic response',
  );
}
