import { LlmTransportError, type Completion } from '@mangekyo/executor-llm-transport';

export type AgentErrorCode =
  | 'model_unavailable'
  | 'timeout'
  | 'model_failed'
  | 'invalid_input'
  | 'budget_exceeded'
  | 'aborted';

export class AgentError extends Error {
  readonly code: AgentErrorCode;

  constructor(code: AgentErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AgentError';
    this.code = code;
  }
}

export class EmptyStructuredResponseError extends AgentError {
  constructor(skillId: string) {
    super('model_failed', `模型（${skillId}）返回了空响应。`);
  }
}

export function mapTransportErrorToAgentError(error: unknown, fallbackMessage = '模型执行失败。'): AgentError {
  if (error instanceof AgentError) return error;
  if (error instanceof LlmTransportError) {
    if (error.code === 'provider_timeout') return new AgentError('timeout', error.message, { cause: error });
    if (error.code === 'provider_configuration' || error.code === 'provider_unavailable') {
      return new AgentError('model_unavailable', error.message, { cause: error });
    }
    if (error.code === 'invalid_input') return new AgentError('invalid_input', error.message, { cause: error });
    if (error.code === 'evidence_limit') return new AgentError('budget_exceeded', error.message, { cause: error });
    return new AgentError('model_failed', error.message, { cause: error });
  }
  return new AgentError('model_failed', error instanceof Error ? error.message : fallbackMessage, { cause: error });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Surrogate-pair safe string slicing so UTF-16 characters are never torn at boundary. */
export function safeSlice(text: string, maxLength: number): string {
  if (maxLength <= 0 || !text) return '';
  if (text.length <= maxLength) return text;
  let end = maxLength;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

export function cleanText(value: unknown, maxLength = 4_000): string {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\p{Cc}|\p{Cf}/gu, ' ').replace(/\s+/g, ' ').trim();
  return safeSlice(collapsed, maxLength).trimEnd();
}

export function cleanBody(value: unknown, maxLength = 4_000): string {
  if (typeof value !== 'string') return '';
  const body = value.replace(/\r\n?/g, '\n')
    .replace(/[\p{Cc}\p{Cf}]/gu, c => c === '\n' || c === '\t' ? c : ' ')
    .replace(/^(?:[^\S\n]*\n)+/, '');
  return safeSlice(body, maxLength).trimEnd();
}

export function whitelistedIds(values: unknown, allowed: ReadonlySet<string>, limit = 64): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  for (const item of values) {
    if (seen.size >= limit) break;
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (id && allowed.has(id)) seen.add(id);
  }
  return [...seen];
}

export function stringList(values: unknown, limit = 64, maxItemLength = 500): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const item of values) {
    if (out.length >= limit) break;
    const cleaned = cleanText(item, maxItemLength);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

export function assertShape<T>(
  value: unknown,
  validate: (v: unknown) => v is T,
  message = '输出结构校验失败。',
): T {
  if (!validate(value)) throw new AgentError('model_failed', message);
  return value;
}

export type AgentUsage = {
  readonly model: string;
  readonly reportedModel?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheCreationTokens?: number;
  /** Cross-vendor normalized total input (OpenAI prompt_tokens include cached bytes; Anthropic input_tokens excludes them and cache tokens are added back). Absent when unreported. */
  readonly normalizedTotalInputTokens?: number;
  /** cacheReadTokens / normalizedTotalInputTokens; undefined when either is unreported (never coerced). */
  readonly cacheHitRate?: number;
  readonly durationMs: number;
};

function addOpt(current: number | undefined, next: number | undefined): number | undefined {
  if (next === undefined) return current;
  return (current ?? 0) + next;
}

export function usageFromCompletion(
  completion: Completion,
  model: string,
  startedAtMs: number,
  nowMs: number = Date.now(),
): AgentUsage {
  const reportedModel = typeof completion.model === 'string' && completion.model ? completion.model : undefined;
  return {
    model,
    ...(reportedModel ? { reportedModel } : {}),
    ...(completion.usage?.prompt_tokens !== undefined ? { inputTokens: completion.usage.prompt_tokens } : {}),
    ...(completion.usage?.completion_tokens !== undefined ? { outputTokens: completion.usage.completion_tokens } : {}),
    ...(completion.usage?.cache_read_input_tokens !== undefined
      ? { cacheReadTokens: completion.usage.cache_read_input_tokens }
      : {}),
    ...(completion.usage?.cache_creation_input_tokens !== undefined
      ? { cacheCreationTokens: completion.usage.cache_creation_input_tokens }
      : {}),
    ...(completion.usage?.cache_total_input_tokens !== undefined
      ? { normalizedTotalInputTokens: completion.usage.cache_total_input_tokens }
      : {}),
    ...(completion.usage?.cache_total_input_tokens !== undefined && completion.usage.cache_total_input_tokens > 0 &&
        completion.usage?.cache_read_input_tokens !== undefined
      ? { cacheHitRate: completion.usage.cache_read_input_tokens / completion.usage.cache_total_input_tokens }
      : {}),
    durationMs: Math.max(0, nowMs - startedAtMs),
  };
}

export class UsageAggregator {
  private inputTokens: number | undefined;
  private outputTokens: number | undefined;
  private cacheReadTokens: number | undefined;
  private cacheCreationTokens: number | undefined;
  private normalizedTotalInputTokens: number | undefined;
  private reportedModel: string | undefined;
  private readonly startedAtMs: number;
  private readonly model: string;

  constructor(model: string, startedAtMs: number = Date.now()) {
    this.model = model;
    this.startedAtMs = startedAtMs;
  }

  add(completion: Pick<Completion, 'model' | 'usage'>): void {
    if (typeof completion.model === 'string' && completion.model) this.reportedModel = completion.model;
    this.inputTokens = addOpt(this.inputTokens, completion.usage?.prompt_tokens);
    this.outputTokens = addOpt(this.outputTokens, completion.usage?.completion_tokens);
    this.cacheReadTokens = addOpt(this.cacheReadTokens, completion.usage?.cache_read_input_tokens);
    this.cacheCreationTokens = addOpt(this.cacheCreationTokens, completion.usage?.cache_creation_input_tokens);
    this.normalizedTotalInputTokens = addOpt(this.normalizedTotalInputTokens, completion.usage?.cache_total_input_tokens);
  }

  addRaw(usage: Partial<AgentUsage>): void {
    if (usage.reportedModel) this.reportedModel = usage.reportedModel;
    this.inputTokens = addOpt(this.inputTokens, usage.inputTokens);
    this.outputTokens = addOpt(this.outputTokens, usage.outputTokens);
    this.cacheReadTokens = addOpt(this.cacheReadTokens, usage.cacheReadTokens);
    this.cacheCreationTokens = addOpt(this.cacheCreationTokens, usage.cacheCreationTokens);
    this.normalizedTotalInputTokens = addOpt(this.normalizedTotalInputTokens, usage.normalizedTotalInputTokens);
  }

  finish(nowMs: number = Date.now()): AgentUsage {
    const totalInput = this.normalizedTotalInputTokens;
    const cacheRead = this.cacheReadTokens;
    return {
      model: this.model,
      ...(this.reportedModel ? { reportedModel: this.reportedModel } : {}),
      ...(this.inputTokens !== undefined ? { inputTokens: this.inputTokens } : {}),
      ...(this.outputTokens !== undefined ? { outputTokens: this.outputTokens } : {}),
      ...(this.cacheReadTokens !== undefined ? { cacheReadTokens: this.cacheReadTokens } : {}),
      ...(this.cacheCreationTokens !== undefined ? { cacheCreationTokens: this.cacheCreationTokens } : {}),
      ...(totalInput !== undefined ? { normalizedTotalInputTokens: totalInput } : {}),
      ...(totalInput !== undefined && totalInput > 0 && cacheRead !== undefined ? { cacheHitRate: cacheRead / totalInput } : {}),
      durationMs: Math.max(0, nowMs - this.startedAtMs),
    };
  }
}
