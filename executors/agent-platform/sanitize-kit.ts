import { LlmTransportError, type Completion } from '@mangekyo/executor-llm-transport';
import { isRecord } from '@mangekyo/kernel';

export { isRecord };

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!, y = b[i]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : 0;
}

export type AgentErrorCode = 'model_unavailable' | 'timeout' | 'model_failed' | 'invalid_input' | 'budget_exceeded' | 'aborted';

export class AgentError extends Error {
  readonly code: AgentErrorCode;
  constructor(code: AgentErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AgentError';
    this.code = code;
  }
}

export class EmptyStructuredResponseError extends AgentError {
  constructor(skillId: string) { super('model_failed', `模型（${skillId}）返回了空响应。`); }
}

export function mapTransportErrorToAgentError(error: unknown, fallbackMessage = '模型执行失败。'): AgentError {
  if (error instanceof AgentError) return error;
  if (error instanceof LlmTransportError) {
    const code: AgentErrorCode = error.code === 'provider_timeout' ? 'timeout'
      : error.code === 'provider_configuration' || error.code === 'provider_unavailable' ? 'model_unavailable'
      : error.code === 'invalid_input' ? 'invalid_input'
      : error.code === 'evidence_limit' ? 'budget_exceeded'
      : 'model_failed';
    return new AgentError(code, error.message, { cause: error });
  }
  return new AgentError('model_failed', error instanceof Error ? error.message : fallbackMessage, { cause: error });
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
  return safeSlice(value.replace(/\p{Cc}|\p{Cf}/gu, ' ').replace(/\s+/g, ' ').trim(), maxLength).trimEnd();
}

export function cleanBody(value: unknown, maxLength = 4_000): string {
  if (typeof value !== 'string') return '';
  const body = value.replace(/\r\n?/g, '\n')
    .replace(/[\p{Cc}\p{Cf}]/gu, c => (c === '\n' || c === '\t' ? c : ' '))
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

export type AgentUsage = {
  readonly model: string; readonly reportedModel?: string;
  readonly inputTokens?: number; readonly outputTokens?: number;
  readonly cacheReadTokens?: number; readonly cacheCreationTokens?: number;
  readonly normalizedTotalInputTokens?: number; readonly cacheHitRate?: number;
  readonly durationMs: number;
};

type UsageCounterKey = 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheCreationTokens' | 'normalizedTotalInputTokens';
const COUNTER_KEYS: readonly UsageCounterKey[] = [
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens', 'normalizedTotalInputTokens',
];

export class UsageAggregator {
  private readonly model: string;
  private readonly startedAtMs: number;
  private readonly totals: Partial<Record<UsageCounterKey, number>> = {};
  private reportedModel: string | undefined;

  constructor(model: string, startedAtMs: number = Date.now()) {
    this.model = model;
    this.startedAtMs = startedAtMs;
  }

  add(completion: Pick<Completion, 'model' | 'usage'>): void {
    const u = completion.usage;
    this.addRaw({
      ...(typeof completion.model === 'string' && completion.model ? { reportedModel: completion.model } : {}),
      ...(u?.prompt_tokens !== undefined ? { inputTokens: u.prompt_tokens } : {}),
      ...(u?.completion_tokens !== undefined ? { outputTokens: u.completion_tokens } : {}),
      ...(u?.cache_read_input_tokens !== undefined ? { cacheReadTokens: u.cache_read_input_tokens } : {}),
      ...(u?.cache_creation_input_tokens !== undefined ? { cacheCreationTokens: u.cache_creation_input_tokens } : {}),
      ...(u?.cache_total_input_tokens !== undefined ? { normalizedTotalInputTokens: u.cache_total_input_tokens } : {}),
    });
  }

  addRaw(usage: Partial<AgentUsage>): void {
    if (usage.reportedModel) this.reportedModel = usage.reportedModel;
    for (const key of COUNTER_KEYS) {
      const next = usage[key];
      if (next !== undefined) this.totals[key] = (this.totals[key] ?? 0) + next;
    }
  }

  finish(nowMs: number = Date.now()): AgentUsage {
    const { normalizedTotalInputTokens: totalIn, cacheReadTokens: cacheRead } = this.totals;
    return {
      model: this.model,
      ...(this.reportedModel ? { reportedModel: this.reportedModel } : {}),
      ...this.totals,
      ...(totalIn && totalIn > 0 && cacheRead !== undefined ? { cacheHitRate: cacheRead / totalIn } : {}),
      durationMs: Math.max(0, nowMs - this.startedAtMs),
    };
  }
}
