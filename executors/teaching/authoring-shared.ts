import { randomUUID } from 'node:crypto';
import {
  checkProviderOutcome,
  invokeWatchedCompletion,
  profileFor,
  providerEndpoint,
  providerIdentifier,
  providerProtocol,
  requestCompletion,
  resolveModelMaxOutputTokens,
  TeachingError,
  type Completion,
  type CompletionTransport,
  type ProviderHooks,
  type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import {
  AgentError,
  runStructuredSkill,
  type AgentUsage,
  type StructuredSkillSpec,
} from '@mangekyo/executor-agent-platform';

export type BackgroundLlmProvider = TeachingProvider | ProviderSettings;
export type BackgroundLlmTransport = CompletionTransport;
export type AuthoringErrorCode = 'model_unavailable' | 'model_failed' | 'invalid_input';

export class AuthoringError extends Error {
  readonly status: 400 | 502 | 503;

  constructor(readonly code: AuthoringErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AuthoringError';
    this.status = code === 'invalid_input' ? 400 : code === 'model_unavailable' ? 503 : 502;
  }
}

export function mapTeachingErrorToAuthoringError(error: unknown): AuthoringError {
  if (error instanceof AuthoringError) return error;
  if (error instanceof AgentError) {
    const code: AuthoringErrorCode = error.code === 'model_unavailable' ? 'model_unavailable' : error.code === 'invalid_input' ? 'invalid_input' : 'model_failed';
    return new AuthoringError(code, error.message, { cause: error });
  }
  if (error instanceof TeachingError && error.code === 'invalid_input') {
    return new AuthoringError('invalid_input', error.message, { cause: error });
  }
  const unavailable = error instanceof TeachingError &&
    (error.code === 'provider_unavailable' || error.code === 'provider_configuration');
  const message = error instanceof Error ? error.message : '后台模型生成失败。';
  return new AuthoringError(unavailable ? 'model_unavailable' : 'model_failed', message, { cause: error });
}

export function mapAgentErrorToTeachingError(error: unknown): Error {
  if (error instanceof TeachingError) return error;
  if (error instanceof AgentError) {
    const code = error.code === 'invalid_input' ? 'invalid_input'
      : error.code === 'model_unavailable' ? 'provider_unavailable'
      : error.code === 'timeout' || error.code === 'aborted' ? 'provider_timeout'
      : error.code === 'budget_exceeded' ? 'evidence_limit'
      : 'provider_response';
    return new TeachingError(code, error.message);
  }
  return error instanceof Error ? error : new TeachingError('provider_response', '模型请求失败。');
}

export type AuthoringUsage = {
  readonly model: string;
  readonly reportedModel?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** Prompt tokens served from provider cache (absent when the provider does not report it — never coerced to zero). */
  readonly cacheReadTokens?: number;
  /** Prompt tokens written into provider cache (Anthropic cache_creation_input_tokens). */
  readonly cacheCreationTokens?: number;
  /**
   * Cross-vendor normalized total input: Anthropic input_tokens excludes cached
   * tokens so we add cache read/creation back; OpenAI/DeepSeek prompt_tokens
   * already include them. Undefined when the provider omits usage entirely.
   */
  readonly normalizedTotalInputTokens?: number;
  /** cacheReadTokens / normalizedTotalInputTokens, in [0,1]; undefined when unmeasurable. */
  readonly cacheHitRate?: number;
  readonly durationMs: number;
};

export function cacheUsageMetrics(
  usage: Pick<AgentUsage, 'inputTokens' | 'cacheReadTokens' | 'cacheCreationTokens' | 'normalizedTotalInputTokens' | 'cacheHitRate'>,
) {
  const cacheReadTokens = usage.cacheReadTokens;
  const cacheCreationTokens = usage.cacheCreationTokens;
  // cache_total_input_tokens is normalized at the wire parsers (Anthropic adds
  // cache tokens back, OpenAI/DeepSeek prompt_tokens already include them), so
  // re-adding here would double-count OpenAI traffic.
  if (usage.normalizedTotalInputTokens === undefined) {
    return {
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    };
  }
  return {
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
    normalizedTotalInputTokens: usage.normalizedTotalInputTokens,
    ...(usage.cacheHitRate !== undefined ? { cacheHitRate: usage.cacheHitRate } : {}),
  };
}

export const usageFromAgentUsage = (usage: AgentUsage): AuthoringUsage => ({
  model: usage.model,
  ...(usage.reportedModel ? { reportedModel: usage.reportedModel } : {}),
  ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
  ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
  ...cacheUsageMetrics(usage),
  durationMs: usage.durationMs,
});

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1', 'host.docker.internal']);

export function isLocalZeroCostProvider(provider: Pick<TeachingProvider, 'baseUrl' | 'apiKey'>): boolean {
  if (provider.apiKey?.trim()) return false;
  try {
    return loopbackHosts.has(new URL(provider.baseUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function resolveBackgroundProvider(raw: BackgroundLlmProvider | null | undefined) {
  if (!raw || typeof raw.baseUrl !== 'string' || !raw.baseUrl.trim()) {
    throw new TeachingError('provider_unavailable', '尚未配置可用的后台 AI 模型。');
  }
  const provider: TeachingProvider = {
    baseUrl: raw.baseUrl.trim(),
    ...(raw.apiKey ? { apiKey: raw.apiKey } : {}),
    protocol: providerProtocol(raw),
    ...(raw.model ? { model: raw.model } : {}),
    ...(raw.reasoningEffort ? { reasoningEffort: raw.reasoningEffort } : {}),
  };
  const endpoint = providerEndpoint(provider);
  const profile = profileFor(provider);
  // Lane-specific effort control lives in StructuredSkillSpec.mode (MAN-30);
  // the shared resolver passes the configured effort through unchanged.
  const reasoningEffort = profile.reasoningEffort;
  return { provider, endpoint, profile, reasoningEffort };
}

export type BackgroundSkillOptions = {
  readonly provider?: BackgroundLlmProvider | null;
  readonly requestId?: string;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
  readonly transport?: BackgroundLlmTransport;
  readonly signal?: AbortSignal;
};

export async function runBackgroundSkill<TInput, TOutput>(
  skill: StructuredSkillSpec<TInput, TOutput>,
  input: TInput,
  options: BackgroundSkillOptions = {},
): Promise<{ readonly output: TOutput; readonly usage: AuthoringUsage }> {
  const { provider } = resolveBackgroundProvider(options.provider);
  const configured = options.maxTokens === undefined ? Number.NaN : Math.trunc(options.maxTokens);
  const maxTokens = Number.isSafeInteger(configured) && configured > 0 ? Math.min(8_192, configured) : (skill.maxTokens ?? 4_096);
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs : undefined;
  const result = await runStructuredSkill(skill, input, {
    provider,
    maxTokens,
    ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.now ? { now: () => options.now!().getTime() } : {}),
  });
  return { output: result.output, usage: usageFromAgentUsage(result.usage) };
}

export async function invokeBackgroundCompletion(
  rawProvider: BackgroundLlmProvider | null | undefined,
  messages: readonly { readonly role: 'system' | 'user'; readonly content: string }[],
  options: {
    readonly requestId?: string;
    readonly requestPrefix: string;
    readonly maxTokens?: number;
    readonly timeoutMs?: number;
    readonly transport?: BackgroundLlmTransport;
    readonly signal?: AbortSignal;
  },
) {
  const { provider, endpoint, profile, reasoningEffort } = resolveBackgroundProvider(rawProvider);
  const configured = options.maxTokens === undefined ? Number.NaN : Math.trunc(options.maxTokens);
  const explicitCap = Number.isSafeInteger(configured) && configured > 0 ? configured : undefined;
  const maxTokens = resolveModelMaxOutputTokens(provider, {
    ...(explicitCap !== undefined ? { explicitCap } : {}),
    messages,
  });
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs : undefined;
  const clientRequestId = options.requestId?.replace(/[^\x21-\x7e]/g, '').slice(0, 512) || `${options.requestPrefix}-${randomUUID()}`;
  const body = JSON.stringify({
    model: profile.model, max_tokens: maxTokens, stream: true, stream_options: { include_usage: true },
    ...(reasoningEffort !== 'default' ? { reasoning_effort: reasoningEffort } : {}),
    messages,
  });
  const hooks: ProviderHooks = { ...(timeoutMs !== undefined ? { ttftMs: timeoutMs, idleMs: timeoutMs } : {}) };
  const result = options.transport
    ? await invokeWatchedCompletion(endpoint, body, provider, clientRequestId, hooks, options.transport, options.signal, '后台模型')
    : await requestCompletion(endpoint, body, provider.apiKey, clientRequestId, hooks, provider, options.signal);
  checkProviderOutcome(result);
  const completion = result as Completion;
  const content = 'content' in completion && typeof completion.content === 'string' ? completion.content.trim() : '';
  if (!content) throw new TeachingError('provider_response', '后台模型未返回有效文本内容。');
  const reportedModel = providerIdentifier(completion.model, provider.apiKey);
  return {
    content, model: profile.model,
    ...(reportedModel ? { reportedModel } : {}),
    ...(completion.usage?.prompt_tokens !== undefined ? { inputTokens: completion.usage.prompt_tokens } : {}),
    ...(completion.usage?.completion_tokens !== undefined ? { outputTokens: completion.usage.completion_tokens } : {}),
    ...(completion.usage?.cache_read_input_tokens !== undefined ? { cacheReadTokens: completion.usage.cache_read_input_tokens } : {}),
    ...(completion.usage?.cache_creation_input_tokens !== undefined ? { cacheCreationTokens: completion.usage.cache_creation_input_tokens } : {}),
  };
}

export type SettingsUnderstandingTransportOptions<TRecipient = never> = {
  readonly route?: string; readonly timeoutMs?: number; readonly maxTokens?: number;
  readonly maySend?: TRecipient; readonly transport?: BackgroundLlmTransport;
};
export type SettingsUnderstandingTransport<TRecipient = never> = {
  readonly route: string; readonly cost: 0; readonly maySend?: TRecipient;
  sample(request: { instructions: string; input: string; providerEffectId: string }): Promise<string>;
};

export function createSettingsUnderstandingTransport<TRecipient = never>(
  loadProvider: () => Promise<BackgroundLlmProvider | null | undefined> | BackgroundLlmProvider | null | undefined,
  options: SettingsUnderstandingTransportOptions<TRecipient> = {},
): SettingsUnderstandingTransport<TRecipient> {
  return {
    route: options.route?.trim() || 'settings:active',
    cost: 0 as const,
    ...(options.maySend !== undefined ? { maySend: options.maySend } : {}),
    async sample({ instructions, input, providerEffectId }) {
      const { provider: resolved } = resolveBackgroundProvider(await loadProvider());
      if (!isLocalZeroCostProvider(resolved)) {
        throw new TeachingError('provider_unavailable', '学习理解通道只接受本机无密钥回环端点。');
      }
      const res = await invokeBackgroundCompletion(resolved, [{ role: 'system', content: instructions }, { role: 'user', content: input }], {
        requestId: providerEffectId, requestPrefix: 'understanding',
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.transport ? { transport: options.transport } : {}),
      });
      return res.content;
    },
  };
}
