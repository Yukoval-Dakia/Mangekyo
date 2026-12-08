import { readBoundedText } from '@mangekyo/executor-connectors/http';
import { isRecord, readSseFrames, SseParseError } from '@mangekyo/kernel';

export { readSseFrames, SseParseError };

export type FunctionCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
export type CompletionUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  /**
   * Cross-vendor normalized total input tokens (MAN-30): Anthropic input_tokens
   * excludes cached bytes so the parsers add cache creation/read back; OpenAI
   * and DeepSeek prompt_tokens already include them. Absent when the provider
   * omits usage entirely — never coerced from partial data.
   */
  cache_total_input_tokens?: number;
};
/**
 * A raw assistant turn that must be replayed on the next native-protocol call.
 * Tool-use thinking blocks carry signatures that cannot be reconstructed from
 * function calls alone.
 */
export type ProviderTurn = { protocol: 'anthropic'; content: unknown[] };
export type ReasoningDroppedReason = 'unsupported_by_endpoint' | 'fallback_after_400';
export type Completion = {
  id?: unknown; model?: unknown; providerTurn?: ProviderTurn; usage?: CompletionUsage; reasoningContent?: string;
  reasoningDroppedReason?: ReasoningDroppedReason;
} & ({ truncated: true; content?: string } | { content?: string; toolCalls?: FunctionCall[] });
export type ProviderHooks = {
  /** Starts each HTTP attempt, including transport retries, through the caller's send authorization. */
  dispatchRequest?: <T>(send: () => Promise<T>) => Promise<T>;
  allowTools?: boolean;
  model?: (model: unknown) => void;
  content?: (text: string) => Promise<void>;
  thinking?: (delta: string) => void | Promise<void>;
  toolCallsStart?: (call?: { id: string; name: string }) => void | Promise<void>;
  toolCallDelta?: (info: { id: string; name: string; arguments: string }) => void | Promise<void>;
  /** Fired on every incoming response chunk / stream activity to reset the idle watchdog. */
  onActivity?: () => void;
  /** Optional single-round TTFT override (ms). Defaults to DEFAULT_TTFT_MS. */
  ttftMs?: number;
  /** Optional mid-stream inactivity watchdog override (ms). Defaults to DEFAULT_IDLE_MS. */
  idleMs?: number;
  /** Max automatic retries on transient interruptions (default 5). */
  maxRetries?: number;
  /** Base backoff delay in ms for retries (default 1000). */
  retryBaseDelayMs?: number;
  /** Called right before sleeping for an automatic retry. */
  onRetry?: (info: { attempt: number; maxRetries: number; delayMs: number; reason: string }) => void | Promise<void>;
  /** Fired once when an optimistic reasoning parameter is stripped after HTTP 400 and retried. */
  onReasoningFallback?: (reason: 'fallback_after_400') => void;
};

const maximumFrame = 512_000;
const maximumContent = 64_000;
// High-reasoning streaming turns emit ~300 bytes of JSON SSE framing per token
// (e.g. 8k–16k tokens ≈ 2.5–5 MB on the wire); 16 MB allows long reasoning +
// tool-call turns while still bounding runaway streams.
export const maximumStream = 16 * 1024 * 1024;

/**
 * Read the data payload of each server-sent event. Empty comment and non-data
 * fields are ignored; a payload is delivered only when its event is terminated.
 */
const sseErrorMessages: Partial<Record<SseParseError['code'], string>> = {
  missing_body: 'Missing completion stream',
  stream_too_large: 'Completion stream too large',
  frame_too_large: 'Completion event too large',
  line_too_large: 'Completion line too large',
  incomplete_event: 'Incomplete completion event',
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
    if (error instanceof SseParseError && sseErrorMessages[error.code]) {
      throw new Error(sseErrorMessages[error.code]);
    }
    throw error;
  }
}

const maximumToolCalls = 16;
const maximumToolArguments = 64_000;

function collectCalls(calls: FunctionCall[], chunks: unknown, streamed: boolean) {
  if (!Array.isArray(chunks) || chunks.length > maximumToolCalls) throw new Error('Invalid tool calls');
  chunks.forEach((chunk, position) => {
    const index = streamed ? chunk?.index : position;
    if (!Number.isInteger(index) || index < 0 || index >= maximumToolCalls || (chunk.type && chunk.type !== 'function')) {
      throw new Error('Invalid tool call');
    }
    const call = (calls[index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
    for (const part of [chunk.id, chunk.function?.name, chunk.function?.arguments]) {
      if (part !== undefined && typeof part !== 'string') throw new Error('Invalid tool argument');
    }
    call.id += chunk.id ?? '';
    call.function.name += chunk.function?.name ?? '';
    call.function.arguments += chunk.function?.arguments ?? '';
    if (call.id.length > 200 || call.function.name.length > 80 || call.function.arguments.length > maximumToolArguments) {
      throw new Error('Tool call too large');
    }
  });
}

function completedCalls(calls: FunctionCall[]): FunctionCall[] {
  if (!calls.length || new Set(calls.map(call => call?.id)).size !== calls.length) {
    throw new Error('Incomplete tool calls');
  }
  for (const call of calls) {
    if (!call || !/^[\w.:/-]+$/.test(call.id) || !/^[A-Za-z0-9_-]{1,80}$/.test(call.function.name)) {
      throw new Error('Incomplete tool call');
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

export function completionUsage(value: unknown): CompletionUsage | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error('Invalid completion usage');
  const usage: CompletionUsage = {};
  for (const field of usageFields) {
    const amount = value[field];
    if (amount === undefined) continue;
    if (typeof amount !== 'number' || !Number.isInteger(amount) || !Number.isFinite(amount) || amount < 0) {
      throw new Error('Invalid completion usage');
    }
    usage[field] = amount;
  }
  if (usage.cache_read_input_tokens === undefined) {
    const cached = (isRecord(value.prompt_tokens_details) ? value.prompt_tokens_details.cached_tokens : undefined) ?? value.prompt_cache_hit_tokens;
    if (typeof cached === 'number' && Number.isInteger(cached) && Number.isFinite(cached) && cached >= 0) {
      usage.cache_read_input_tokens = cached;
    }
  }
  if (usage.prompt_tokens !== undefined &&
      (usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined)) {
    usage.cache_total_input_tokens = usage.prompt_tokens;
  }
  return Object.keys(usage).length ? usage : undefined;
}

const reasoningLengthErrorRe = /cut at its length|spent on reasoning|output.*spent.*reason|reasoning.*max_tokens|empty reply.*length/i;

function classifyProviderError(error: unknown, prefix: string, fallback: string): 'truncated' | Error {
  const detail = typeof error === 'string'
    ? error.trim().slice(0, 400)
    : isRecord(error)
      ? [...new Set([(isRecord(error.error) ? error.error : error)].flatMap(n =>
          [n.message, n.detail, n.code, n.type].filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim()),
        ))].join(' · ').slice(0, 400)
      : '';
  if (detail && reasoningLengthErrorRe.test(detail)) return 'truncated';
  return new Error(detail ? `${prefix}: ${detail}` : fallback);
}

export async function readProviderCompletion(response: Response, hooks: ProviderHooks): Promise<Completion> {
  if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream') {
    const raw = await readBoundedText(response, maximumStream);
    hooks.onActivity?.();
    let value: unknown;
    try { value = JSON.parse(raw); } catch { throw new Error('Invalid completion'); }
    const completion = isRecord(value) ? (value as {
      id?: unknown; model?: unknown; error?: unknown; usage?: unknown;
      choices?: {
        finish_reason?: string;
        message?: { role?: string; content?: unknown; reasoning_content?: unknown; reasoning?: unknown; tool_calls?: unknown; function_call?: unknown };
      }[];
    }) : null;
    const usage = completionUsage(completion?.usage);
    const choice = Array.isArray(completion?.choices) ? completion.choices[0] : undefined;
    if (completion?.error) {
      const outcome = classifyProviderError(completion.error, 'Provider response error', 'Invalid completion');
      if (outcome === 'truncated') return { id: completion.id, model: completion.model, truncated: true, ...(usage ? { usage } : {}) };
      throw outcome;
    }
    if (!completion || !choice) throw new Error('Invalid completion');
    const model = completion.model;
    if (model !== undefined && model !== null) hooks.model?.(model);
    const message = choice.message;
    const rawReasoning = typeof message?.reasoning_content === 'string'
      ? message.reasoning_content
      : typeof message?.reasoning === 'string' ? message.reasoning : '';
    const reasoningContent = rawReasoning ? rawReasoning.slice(0, maximumContent) : undefined;
    if (choice.finish_reason === 'length') {
      const text = message?.content;
      const partial = typeof text === 'string' && text && text.length <= maximumContent ? text : undefined;
      return {
        id: completion.id, model, truncated: true,
        ...(partial ? { content: partial } : {}), ...(reasoningContent ? { reasoningContent } : {}), ...(usage ? { usage } : {}),
      };
    }
    if (hooks.allowTools && choice.finish_reason === 'tool_calls' && message?.role === 'assistant') {
      const calls: FunctionCall[] = [];
      collectCalls(calls, message.tool_calls, false);
      return {
        id: completion.id, model, toolCalls: completedCalls(calls),
        ...(reasoningContent ? { reasoningContent } : {}), ...(usage ? { usage } : {}),
      };
    }
    if (choice.finish_reason && choice.finish_reason !== 'stop') throw new Error('Unusable completion');
    if (message?.tool_calls || message?.function_call || (message?.role && message.role !== 'assistant')) {
      throw new Error('Unexpected completion channel');
    }
    const text = message?.content;
    if (typeof text === 'string' && text.length > maximumContent) throw new Error('Completion content too large');
    return {
      id: completion.id, model, ...(usage ? { usage } : {}), ...(reasoningContent ? { reasoningContent } : {}),
      ...(typeof text === 'string' ? { content: text } : {}),
    };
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
    if (!chunk || typeof chunk !== 'object') throw new Error('Invalid completion event');
    if (chunk.error) {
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
    if (choice.finish_reason === 'length') {
      if (typeof choice.delta?.content === 'string' && choice.delta.content.length && output.length + choice.delta.content.length <= maximumContent) {
        output += choice.delta.content;
      }
      truncated = true;
      return;
    }
    if (truncated) return;
    const toolEnd = hooks.allowTools && choice.finish_reason === 'tool_calls';
    if (choice.finish_reason && choice.finish_reason !== 'stop' && !toolEnd) throw new Error('Unusable completion');
    const delta = choice.delta;
    if ((!hooks.allowTools && delta?.tool_calls) || delta?.function_call || (delta?.role && delta.role !== 'assistant')) {
      throw new Error('Unexpected completion channel');
    }
    const reasoning = typeof delta?.reasoning_content === 'string'
      ? delta.reasoning_content
      : typeof delta?.reasoning === 'string' ? delta.reasoning : '';
    if (reasoning) {
      if (reasoningOutput.length < maximumContent) reasoningOutput += reasoning.slice(0, maximumContent - reasoningOutput.length);
      await hooks.thinking?.(reasoning);
    }
    if (delta?.tool_calls) {
      if (stopped) throw new Error('Tool call after completion');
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
      if (stopped) throw new Error('Content after completion');
      output += delta.content;
      if (output.length > maximumContent) throw new Error('Completion content too large');
    }
    if (toolEnd) endedWithTools = true;
    if (toolEnd || choice.finish_reason === 'stop') stopped = true;
    if (!calls.length && typeof delta?.content === 'string') await hooks.content?.(output);
  }, maximumFrame, hooks.onActivity);

  const withReasoning = reasoningOutput ? { reasoningContent: reasoningOutput } : {};
  if (truncated) return { id, model, truncated: true, ...(output ? { content: output } : {}), ...withReasoning, ...(usage ? { usage } : {}) };
  if (!stopped) throw new Error('Incomplete completion stream');
  if (endedWithTools) return { id, model, toolCalls: completedCalls(calls), ...withReasoning, ...(usage ? { usage } : {}) };
  if (calls.length) throw new Error('Incomplete tool call');
  return { id, model, ...withReasoning, ...(usage ? { usage } : {}), content: output };
}

const privateTags = new Set(['think', 'analysis', 'reasoning', 'tool_call', 'tool_calls', 'function_call']);
const tagStart = /<(\/?)([a-z_]+)(?=[\s/>]|$)/gi;

export function publicAssistantContent(raw: string): string {
  let visible = '';
  let offset = 0;
  const hidden: string[] = [];
  for (const mark of raw.matchAll(tagStart)) {
    const name = mark[2]!.toLowerCase();
    if (!privateTags.has(name) || mark.index < offset) continue;
    if (!hidden.length) visible += raw.slice(offset, mark.index);
    const end = tagEnd(raw, mark.index + mark[0].length);
    if (end === undefined) return visible;
    if (mark[1]) {
      if (hidden.at(-1) === name) hidden.pop();
    } else if (!/^\s*\/$/.test(raw.slice(mark.index + mark[0].length, end))) {
      hidden.push(name);
    }
    offset = end + 1;
  }
  if (hidden.length) return visible;
  const tail = raw.slice(offset);
  const prefix = /<\/?([a-z_]*)$/i.exec(tail);
  if (prefix && [...privateTags].some(name => name.startsWith(prefix[1]!.toLowerCase()))) {
    return visible + tail.slice(0, prefix.index);
  }
  return visible + tail;
}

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
