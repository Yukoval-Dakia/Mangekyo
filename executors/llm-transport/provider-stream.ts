import { readBoundedText } from '@mangekyo/executor-connectors/http';
import { isRecord, readSseFrames, SseParseError } from '@mangekyo/kernel';
import {
  extractStructuredProviderError, isStructuredTruncationError, type StructuredProviderError,
} from './stream-watchdog.ts';

export { readSseFrames, SseParseError };

export class ProviderProtocolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ProviderProtocolError';
  }
}

export class ProviderPayloadError extends Error {
  constructor(
    readonly structured: StructuredProviderError | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'ProviderPayloadError';
  }
}

export type FunctionCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
export type CompletionUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  /** Cross-vendor normalized total input tokens (MAN-30); absent when provider omits usage. */
  cache_total_input_tokens?: number;
};
/** Raw assistant turn replayed on next native-protocol call to preserve signed thinking blocks. */
export type ProviderTurn = { protocol: 'anthropic'; content: unknown[] };
export type ReasoningDroppedReason = 'unsupported_by_endpoint' | 'fallback_after_400';
export type Completion = {
  id?: unknown; model?: unknown; providerTurn?: ProviderTurn; usage?: CompletionUsage; reasoningContent?: string;
  reasoningDroppedReason?: ReasoningDroppedReason;
} & ({ truncated: true; content?: string } | { content?: string; toolCalls?: FunctionCall[] });
export type ProviderHooks = {
  /** The caller owns recovery. Require an explicit terminal frame and never infer truncation from error prose. */
  strictCompletion?: boolean;
  /** Transport overrides: host-mediated dispatch and an injected HTTP sender. */
  dispatchRequest?: <T>(send: () => Promise<T>) => Promise<T>; fetch?: typeof fetch;
  allowTools?: boolean;
  model?: (model: unknown) => void;
  content?: (text: string) => Promise<void>;
  thinking?: (delta: string) => void | Promise<void>;
  toolCallsStart?: (call?: { id: string; name: string }) => void | Promise<void>;
  toolCallDelta?: (info: { id: string; name: string; arguments: string }) => void | Promise<void>;
  onActivity?: () => void;
  ttftMs?: number;
  idleMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  onRetry?: (info: { attempt: number; maxRetries: number; delayMs: number; reason: string }) => void | Promise<void>;
  /** Fired once when an optimistic reasoning parameter is stripped after HTTP 400 and retried. */
  onReasoningFallback?: (reason: 'fallback_after_400') => void;
};

const maximumFrame = 512_000;
const maximumContent = 64_000;
// 16 MB bounds runaway streams while allowing long reasoning + tool-call turns.
export const maximumStream = 16 * 1024 * 1024;

const sseErrors: Partial<Record<SseParseError['code'], readonly [string, boolean]>> = {
  missing_body: ['Missing completion stream', true],
  stream_too_large: ['Completion stream too large', false],
  frame_too_large: ['Completion event too large', false],
  line_too_large: ['Completion line too large', false],
  incomplete_event: ['Incomplete completion event', true],
};

export async function readSseData(
  response: Response,
  onData: (payload: string) => boolean | void | Promise<boolean | void>,
  maximum = maximumFrame,
  onActivity?: () => void,
): Promise<void> {
  try {
    await readSseFrames(response, frame => onData(frame.data), {
      maxFrameBytes: maximum,
      maxLineBytes: maximum,
      maxStreamBytes: maximumStream,
      strictEof: true,
      ...(onActivity ? { onActivity } : {}),
    });
  } catch (error) {
    if (error instanceof SseParseError && sseErrors[error.code]) {
      const [message, retryable] = sseErrors[error.code]!;
      throw new ProviderProtocolError(error.code, message, retryable);
    }
    throw error;
  }
}

const maximumToolCalls = 16;
const maximumToolArguments = 64_000;

function collectCalls(calls: FunctionCall[], chunks: unknown, streamed: boolean) {
  if (!Array.isArray(chunks) || chunks.length > maximumToolCalls) {
    throw new ProviderProtocolError('invalid_tool_calls', 'Invalid tool calls', false);
  }
  chunks.forEach((chunk, position) => {
    const index = streamed ? chunk?.index : position;
    if (!Number.isInteger(index) || index < 0 || index >= maximumToolCalls || (chunk.type && chunk.type !== 'function')) {
      throw new ProviderProtocolError('invalid_tool_call', 'Invalid tool call', false);
    }
    const call = (calls[index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
    for (const part of [chunk.id, chunk.function?.name, chunk.function?.arguments]) {
      if (part !== undefined && typeof part !== 'string') {
        throw new ProviderProtocolError('invalid_tool_argument', 'Invalid tool argument', false);
      }
    }
    call.id += chunk.id ?? '';
    call.function.name += chunk.function?.name ?? '';
    call.function.arguments += chunk.function?.arguments ?? '';
    if (call.id.length > 200 || call.function.name.length > 80 || call.function.arguments.length > maximumToolArguments) {
      throw new ProviderProtocolError('tool_call_too_large', 'Tool call too large', false);
    }
  });
}

function completedCalls(calls: FunctionCall[]): FunctionCall[] {
  if (!calls.length || new Set(calls.map(call => call?.id)).size !== calls.length) {
    throw new ProviderProtocolError('incomplete_tool_calls', 'Incomplete tool calls', true);
  }
  for (const call of calls) {
    if (!call || !/^[\w.:/-]+$/.test(call.id) || !/^[A-Za-z0-9_-]{1,80}$/.test(call.function.name)) {
      throw new ProviderProtocolError('incomplete_tool_call', 'Incomplete tool call', true);
    }
  }
  return calls;
}

type ProviderChunk = {
  id?: unknown;
  model?: unknown;
  error?: unknown;
  usage?: unknown;
  choices?: {
    index?: number;
    finish_reason?: string | null;
    delta?: {
      refusal?: unknown;
      role?: string;
      content?: unknown;
      reasoning_content?: unknown;
      reasoning?: unknown;
      tool_calls?: unknown;
      function_call?: unknown;
    };
  }[];
};

const usageFields = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'] as const;

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && Number.isFinite(v) && v >= 0;

export function completionUsage(value: unknown): CompletionUsage | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new ProviderProtocolError('invalid_usage', 'Invalid completion usage', false);
  const usage: CompletionUsage = {};
  for (const field of usageFields) {
    const amount = value[field];
    if (amount === undefined) continue;
    if (!isNonNegInt(amount)) throw new ProviderProtocolError('invalid_usage', 'Invalid completion usage', false);
    usage[field] = amount;
  }
  if (usage.cache_read_input_tokens === undefined) {
    const cached = (isRecord(value.prompt_tokens_details) ? value.prompt_tokens_details.cached_tokens : undefined) ?? value.prompt_cache_hit_tokens;
    if (isNonNegInt(cached)) usage.cache_read_input_tokens = cached;
  }
  if (usage.prompt_tokens !== undefined &&
      (usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined)) {
    usage.cache_total_input_tokens = usage.prompt_tokens;
  }
  return Object.keys(usage).length ? usage : undefined;
}

function classifyProviderError(error: unknown, prefix: string, fallback: string): 'truncated' | ProviderPayloadError {
  const structured = extractStructuredProviderError(error);
  if (isStructuredTruncationError(structured)) return 'truncated';
  const detail = typeof error === 'string'
    ? error.trim().slice(0, 400)
    : isRecord(error)
      ? [...new Set([(isRecord(error.error) ? error.error : error)].flatMap(n =>
          [n.message, n.detail, n.code, n.type].filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim()),
        ))].join(' · ').slice(0, 400)
      : '';
  return new ProviderPayloadError(structured, detail ? `${prefix}: ${detail}` : fallback);
}

const extractReasoning = (src?: { reasoning_content?: unknown; reasoning?: unknown }): string =>
  typeof src?.reasoning_content === 'string' ? src.reasoning_content : typeof src?.reasoning === 'string' ? src.reasoning : '';

export async function readProviderCompletion(response: Response, hooks: ProviderHooks): Promise<Completion> {
  if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream') {
    const raw = await readBoundedText(response, maximumStream);
    hooks.onActivity?.();
    let value: unknown;
    try { value = JSON.parse(raw); } catch {
      throw new ProviderProtocolError('invalid_completion', 'Invalid completion', true);
    }
    const completion = isRecord(value) ? (value as {
      id?: unknown; model?: unknown; error?: unknown; usage?: unknown;
      choices?: {
        finish_reason?: string;
        message?: {
          role?: string; content?: unknown; refusal?: unknown; reasoning_content?: unknown;
          reasoning?: unknown; tool_calls?: unknown; function_call?: unknown;
        };
      }[];
    }) : null;
    const usage = completionUsage(completion?.usage);
    const choice = Array.isArray(completion?.choices) ? completion.choices[0] : undefined;
    if (hooks.strictCompletion && (completion?.error || !choice?.finish_reason || choice.message?.refusal ||
        (choice.finish_reason === 'stop' && !isRecord(choice.message)))) {
      throw new ProviderProtocolError('unusable_completion', 'Unusable completion', false);
    }
    if (completion?.error) {
      const outcome = classifyProviderError(completion.error, 'Provider response error', 'Invalid completion');
      if (outcome === 'truncated') return { id: completion.id, model: completion.model, truncated: true, ...(usage ? { usage } : {}) };
      throw outcome;
    }
    if (!completion || !choice) throw new ProviderProtocolError('invalid_completion', 'Invalid completion', true);
    const model = completion.model;
    if (model !== undefined && model !== null) hooks.model?.(model);
    const message = choice.message;
    const rawReasoning = extractReasoning(message);
    const reasoningContent = rawReasoning ? rawReasoning.slice(0, maximumContent) : undefined;
    const base = {
      id: completion.id, model, ...(reasoningContent ? { reasoningContent } : {}), ...(usage ? { usage } : {}),
    };
    if (choice.finish_reason === 'length') {
      const text = message?.content;
      const partial = typeof text === 'string' && text && text.length <= maximumContent ? text : undefined;
      return { ...base, truncated: true, ...(partial ? { content: partial } : {}) };
    }
    if (hooks.allowTools && choice.finish_reason === 'tool_calls' && message?.role === 'assistant') {
      const calls: FunctionCall[] = [];
      collectCalls(calls, message.tool_calls, false);
      return { ...base, toolCalls: completedCalls(calls) };
    }
    if (choice.finish_reason && choice.finish_reason !== 'stop') {
      throw new ProviderProtocolError('unusable_completion', 'Unusable completion', false);
    }
    if (message?.tool_calls || message?.function_call || (message?.role && message.role !== 'assistant')) {
      throw new ProviderProtocolError('unexpected_channel', 'Unexpected completion channel', false);
    }
    const text = message?.content;
    if (typeof text === 'string' && text.length > maximumContent) {
      throw new ProviderProtocolError('content_too_large', 'Completion content too large', false);
    }
    return { ...base, ...(typeof text === 'string' ? { content: text } : {}) };
  }

  let output = '';
  let reasoningOutput = '';
  let model: unknown;
  let id: unknown;
  let stopped = false;
  let truncated = false;
  let usage: CompletionUsage | undefined;
  const calls: FunctionCall[] = [];
  let endedWithTools = false;
  let notifiedToolCalls = false;
  const notifiedCalls = new Set<number>();

  await readSseData(response, async (payload): Promise<boolean | void> => {
    if (payload === '[DONE]') return true;
    const chunk: ProviderChunk | null = JSON.parse(payload);
    if (!chunk || typeof chunk !== 'object') {
      throw new ProviderProtocolError('invalid_event', 'Invalid completion event', true);
    }
    if (chunk.error) {
      if (hooks.strictCompletion) throw new ProviderProtocolError('unusable_completion', 'Unusable completion', false);
      const outcome = classifyProviderError(chunk.error, 'Provider stream error', 'Invalid completion event');
      if (outcome === 'truncated') { truncated = true; return true; }
      throw outcome;
    }
    if (chunk.model !== undefined && chunk.model !== null) {
      hooks.model?.(chunk.model);
      model = chunk.model;
    }
    id ??= chunk.id;
    if (chunk.usage !== undefined) {
      const nextUsage = completionUsage(chunk.usage);
      if (nextUsage) usage = nextUsage;
    }
    if (!Array.isArray(chunk.choices)) return;
    const choice = chunk.choices.find((item) => item && (item.index === undefined || item.index === 0));
    if (!choice) return;
    if (hooks.strictCompletion && choice.delta?.refusal) {
      throw new ProviderProtocolError('unusable_completion', 'Unusable completion', false);
    }
    if (choice.finish_reason === 'length') {
      if (typeof choice.delta?.content === 'string' && choice.delta.content.length && output.length + choice.delta.content.length <= maximumContent) {
        output += choice.delta.content;
      }
      truncated = true;
      return;
    }
    if (truncated) return;
    const toolEnd = hooks.allowTools && choice.finish_reason === 'tool_calls';
    if (choice.finish_reason && choice.finish_reason !== 'stop' && !toolEnd) {
      throw new ProviderProtocolError('unusable_completion', 'Unusable completion', false);
    }
    const delta = choice.delta;
    if ((!hooks.allowTools && delta?.tool_calls) || delta?.function_call || (delta?.role && delta.role !== 'assistant')) {
      throw new ProviderProtocolError('unexpected_channel', 'Unexpected completion channel', false);
    }
    const reasoning = extractReasoning(delta);
    if (reasoning) {
      if (reasoningOutput.length < maximumContent) reasoningOutput += reasoning.slice(0, maximumContent - reasoningOutput.length);
      await hooks.thinking?.(reasoning);
    }
    if (delta?.tool_calls) {
      if (stopped) throw new ProviderProtocolError('tool_after_completion', 'Tool call after completion', false);
      collectCalls(calls, delta.tool_calls, true);
      let fired = false;
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i];
        if (call && call.id && call.function.name && !notifiedCalls.has(i)) {
          notifiedCalls.add(i);
          notifiedToolCalls = true;
          fired = true;
          await hooks.toolCallsStart?.({ id: call.id, name: call.function.name });
        }
      }
      if (!notifiedToolCalls && !fired) {
        notifiedToolCalls = true;
        await hooks.toolCallsStart?.();
      }
      if (hooks.toolCallDelta && Array.isArray(delta.tool_calls)) {
        const updated = new Set<number>();
        for (const item of delta.tool_calls as Array<{ index?: number; function?: { arguments?: string } }>) {
          if (typeof item?.index === 'number' && typeof item.function?.arguments === 'string' && item.function.arguments.length > 0) {
            updated.add(item.index);
          }
        }
        for (const idx of updated) {
          const call = calls[idx];
          if (call?.id && call.function.name) {
            await hooks.toolCallDelta({ id: call.id, name: call.function.name, arguments: call.function.arguments });
          }
        }
      }
    }
    if (typeof delta?.content === 'string' && delta.content.length) {
      if (stopped) throw new ProviderProtocolError('content_after_completion', 'Content after completion', false);
      output += delta.content;
      if (output.length > maximumContent) {
        throw new ProviderProtocolError('content_too_large', 'Completion content too large', false);
      }
    }
    if (toolEnd) endedWithTools = true;
    if (toolEnd || choice.finish_reason === 'stop') stopped = true;
    if (!calls.length && typeof delta?.content === 'string') await hooks.content?.(output);
  }, maximumFrame, hooks.onActivity);

  const withReasoning = reasoningOutput ? { reasoningContent: reasoningOutput } : {};
  if (truncated) return { id, model, truncated: true, ...(output ? { content: output } : {}), ...withReasoning, ...(usage ? { usage } : {}) };
  if (!stopped) throw new ProviderProtocolError('incomplete_stream', 'Incomplete completion stream', true);
  if (endedWithTools) return { id, model, toolCalls: completedCalls(calls), ...withReasoning, ...(usage ? { usage } : {}) };
  if (calls.length) throw new ProviderProtocolError('incomplete_tool_call', 'Incomplete tool call', true);
  return { id, model, ...withReasoning, ...(usage ? { usage } : {}), content: output };
}

const privateTags = new Set([
  'think', 'analysis', 'reasoning', 'tool_call', 'tool_calls',
  'function_call', 'function_calls', 'invoke', 'parameter',
]);
const pipeDsmlRe = /^[｜|]+\s*DSML\s*[｜|]+\s*([a-z0-9_-]*)(?=[\s/>｜|]|$)/i;
const pipeToolRe = /^[｜|]\s*tool[\u2581_\s]?calls?(?:[\u2581_\s]?section)?[\u2581_\s]?(begin|end)(?:\s*[｜|])?(?=[\s/>｜|]|$)/i;
const pipeCallRe = /^[｜|]\s*(\/?)\s*(tool_call|tool_calls)\s*[｜|](?=[\s/>]|$)/i;
const protocolStartRe = /<(\/?)(?:[｜|][^>\n]*|(?:[a-z_]+:)?[a-z_]+)(?=[\s/>]|$)/gi;
const tailPrefixRe = /<\/?([｜|][^>\n]*|(?:[a-z_]+:)?[a-z_]*)$/i;

function classifyProtocolTag(slash: string, body: string): { key: string; closing: boolean } | null {
  if (body[0] === '｜' || body[0] === '|') {
    const dsml = pipeDsmlRe.exec(body);
    if (dsml) return { key: `dsml:${dsml[1]!.toLowerCase() || 'block'}`, closing: Boolean(slash) };
    const tool = pipeToolRe.exec(body);
    if (tool) return { key: 'pipe_tool_section', closing: Boolean(slash) || tool[1]!.toLowerCase() === 'end' };
    const call = pipeCallRe.exec(body);
    return call ? { key: `pipe_${call[2]!.toLowerCase()}`, closing: Boolean(slash || call[1]) } : null;
  }
  const colon = body.indexOf(':');
  const local = (colon >= 0 ? body.slice(colon + 1) : body).toLowerCase();
  return privateTags.has(local) ? { key: local, closing: Boolean(slash) } : null;
}

function isProtocolTailPrefix(fragment: string): boolean {
  if (!fragment || fragment[0] === '｜' || fragment[0] === '|') return true;
  const lower = fragment.toLowerCase();
  if ('antml:'.startsWith(lower)) return true;
  const local = lower.includes(':') ? lower.slice(lower.indexOf(':') + 1) : lower;
  return !local || [...privateTags].some(name => name.startsWith(local));
}

export function sanitizeProtocolMarkup(raw: string): string {
  let visible = '', offset = 0;
  const hidden: string[] = [];
  for (const mark of raw.matchAll(protocolStartRe)) {
    if (mark.index < offset) continue;
    const tag = classifyProtocolTag(mark[1]!, mark[0].slice(1 + mark[1]!.length));
    if (!tag) continue;
    if (!hidden.length) visible += raw.slice(offset, mark.index);
    const end = tagEnd(raw, mark.index + mark[0].length);
    if (end === undefined) return visible;
    if (tag.closing) {
      const idx = hidden.lastIndexOf(tag.key);
      if (idx >= 0) hidden.length = idx;
    } else if (!/\/\s*$/.test(raw.slice(mark.index, end))) {
      hidden.push(tag.key);
    }
    offset = end + 1;
  }
  if (hidden.length) return visible;
  const tail = raw.slice(offset);
  const prefix = tailPrefixRe.exec(tail);
  return prefix && isProtocolTailPrefix(prefix[1]!) ? visible + tail.slice(0, prefix.index) : visible + tail;
}

export const publicAssistantContent = sanitizeProtocolMarkup;

function tagEnd(text: string, start: number): number | undefined {
  let quote: string | undefined;
  for (let index = start; index < text.length; index++) {
    const character = text[index];
    if (quote) {
      if (character === quote) quote = undefined;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      return index;
    }
  }
  return undefined;
}
