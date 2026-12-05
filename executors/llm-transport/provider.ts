import { readBoundedText } from './bounded-response.ts';
import { readProviderCompletion, type Completion, type ProviderHooks } from './provider-stream.ts';
import { requestAnthropicCompletion } from './anthropic-provider.ts';
import type { ModelCapabilities } from './model-discovery.ts';
import {
  classifyFatalProviderError,
  createStreamWatchdog,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_MS,
  normalizeWatchdogMs,
  DEFAULT_TTFT_MS,
  DEFAULT_IDLE_MS,
  retryBackoffMs,
  runWithWatchdog,
  sleepWithAbort,
} from './stream-watchdog.ts';

export const teachingProfile = { model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'high' } as const;
const teachingModelAliases = new Set([
  'lobster/deepseek-flash',
  'loomy/deepseek-v4-flash-1017',
  'raccoon/sn-deepseek-v4-1-flash-1017',
]);
const teachingModelPattern = /(?:^|\/)(?:auto-)?deepseek-v4[.-]1-flash(?:-\d{4}-?\d{2}-?\d{2})?$/i;
const reasoningEffortPattern = /^[a-z][a-z0-9._-]{0,31}$/i;

export type ChatContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string; readonly detail?: 'low' | 'high' | 'auto' } };

export type ChatMessageContent = string | readonly ChatContentPart[] | null;

export type TeachingProvider = {
  baseUrl: string;
  apiKey?: string | undefined;
  /** Wire protocol. The default remains OpenAI-compatible chat completions. */
  protocol?: 'openai' | 'anthropic' | undefined;
  /** A custom route's own model. The default is the fixed DeepSeek profile. */
  model?: string | undefined;
  /** Reasoning level passed through to the selected route; 'default' omits it. */
  reasoningEffort?: string | undefined;
  /** Model capabilities (context window, max output, vision/reasoning/tools) from discovery or catalog. */
  capabilities?: ModelCapabilities | undefined;
};

export type LlmProvider = TeachingProvider;
export type TeachingProfile = { model: string; reasoningEffort: string };
export type LlmProfile = TeachingProfile;

export type CompletionTransport = (
  endpoint: string,
  body: string,
  apiKey: string | undefined,
  clientRequestId: string,
  hooks: ProviderHooks,
  provider: TeachingProvider,
  signal?: AbortSignal,
) => Promise<Completion | { rejectedHttpStatus: number; rejectedReason?: string }>;

export type LlmTransportErrorCode =
  | 'provider_configuration'
  | 'provider_unavailable'
  | 'provider_timeout'
  | 'provider_response'
  | 'provider_incomplete'
  | 'invalid_input'
  | 'invalid_decision'
  | 'evidence_scope'
  | 'evidence_limit';

export type TeachingErrorCode = LlmTransportErrorCode;

export class LlmTransportError extends Error {
  readonly code: LlmTransportErrorCode;

  constructor(code: LlmTransportErrorCode, message: string) {
    super(message);
    this.name = 'LlmTransportError';
    this.code = code;
  }
}

export { LlmTransportError as TeachingError };

export function providerIdentifier(value: unknown, apiKey: string | undefined): string | undefined {
  if (typeof value === 'string' && /^[a-zA-Z0-9._:/@+~-]{1,256}$/.test(value) && (!apiKey || !value.includes(apiKey))) {
    return value;
  }
  return undefined;
}

export function providerProtocol(provider: TeachingProvider): 'openai' | 'anthropic' {
  if (provider.protocol === undefined) return 'openai';
  if (provider.protocol === 'openai' || provider.protocol === 'anthropic') return provider.protocol;
  throw new LlmTransportError('provider_configuration', '教学模型协议无效。');
}

/**
 * Resolve model and gate `reasoningEffort` against capabilities (`supportsReasoning`
 * and remote/catalog `reasoningLevels`). `'default'` omits `reasoning_effort`.
 */
export function profileFor(provider: TeachingProvider): TeachingProfile {
  const model = provider.model ?? teachingProfile.model;
  if (!providerIdentifier(model, provider.apiKey)) {
    throw new LlmTransportError('provider_configuration', '教学模型名称无效。');
  }
  const rawEffort = provider.reasoningEffort ??
    (model === teachingProfile.model ? teachingProfile.reasoningEffort : 'default');
  if (!reasoningEffortPattern.test(rawEffort)) {
    throw new LlmTransportError('provider_configuration', '教学模型思考强度无效。');
  }
  let reasoningEffort = provider.capabilities?.supportsReasoning === false ? 'default' : rawEffort;
  const levels = provider.capabilities?.reasoningLevels;
  if (reasoningEffort !== 'default' && levels !== undefined && !levels.includes(reasoningEffort)) {
    reasoningEffort = 'default';
  }
  return { model, reasoningEffort };
}

export function checkProviderOutcome(result: object): void {
  if ('rejectedHttpStatus' in result && typeof result.rejectedHttpStatus === 'number') {
    const reason = 'rejectedReason' in result && typeof result.rejectedReason === 'string' && result.rejectedReason.trim()
      ? result.rejectedReason.trim()
      : `模型服务拒绝请求（HTTP ${result.rejectedHttpStatus}），请检查端点、模型或额度。`;
    throw new LlmTransportError('provider_unavailable', reason);
  }
  if ('truncated' in result && result.truncated === true) {
    throw new LlmTransportError('provider_incomplete', '模型达到生成上限，本轮回复未完成。');
  }
}

export function providerEndpoint(provider: TeachingProvider): string {
  let url: URL;
  try {
    url = new URL(provider.baseUrl);
  } catch {
    throw new LlmTransportError('provider_configuration', '教学模型服务地址无效。');
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new LlmTransportError('provider_configuration', '教学模型服务地址无效。');
  }
  const suffix = providerProtocol(provider) === 'anthropic' ? '/messages' : '/chat/completions';
  const path = url.pathname.replace(/\/+$/, '');
  const base = path || (providerProtocol(provider) === 'anthropic' ? '/v1' : '');
  url.pathname = path.endsWith(suffix) ? path : `${base}${suffix}`;
  return url.href;
}

function isDefaultTeachingModel(model: string): boolean {
  return teachingModelAliases.has(model) || teachingModelPattern.test(model);
}

const versionSuffix = /^(?:[-@:.](?:latest|\d{4}-?\d{2}-?\d{2}|\d{8}|v\d+(?:\.\d+)*))$/i;

function sameModelFamily(reported: string, requested: string): boolean {
  if (reported === requested) return true;
  const requestedNamespace = requested.slice(0, requested.lastIndexOf('/') + 1);
  const reportedNamespace = reported.slice(0, reported.lastIndexOf('/') + 1);
  if (requestedNamespace && reportedNamespace && reportedNamespace !== requestedNamespace) return false;
  const name = reported.slice(reportedNamespace.length);
  const alias = requested.slice(requestedNamespace.length);
  if (name === alias) return true;
  const family = alias.replace(/-latest$/i, '');
  return !/-\d{4}-?\d{2}-?\d{2}$/i.test(alias) && name.startsWith(family) && versionSuffix.test(name.slice(family.length));
}

export function verifyTeachingModel(model: unknown, apiKey: string | undefined, requestedModel?: string): string {
  const reported = providerIdentifier(model, apiKey);
  const requested = requestedModel === undefined ? undefined : providerIdentifier(requestedModel, apiKey);
  if (requestedModel !== undefined && !requested) {
    throw new LlmTransportError('provider_configuration', '教学模型名称无效。');
  }
  if (!reported || (requested === undefined || isDefaultTeachingModel(requested)
    ? !isDefaultTeachingModel(reported)
    : !sameModelFamily(reported, requested))) {
    if (requested !== undefined && !isDefaultTeachingModel(requested)) {
      throw new LlmTransportError('provider_response', `服务返回的模型与请求的 ${requested} 不一致。`);
    }
    throw new LlmTransportError('provider_response', '服务返回的模型与固定的 DeepSeek 4.1 Flash 不一致。');
  }
  return reported;
}

const nonRetryableClientStatuses = new Set([400, 404, 405, 413, 415, 422]);
const nonRetryableProtocolError =
  /Unexpected completion channel|Completion (content|event|line|stream) too large|Tool call too large|Invalid (completion usage|tool call|tool argument|tool input|content block)|Tool call after completion|Content after completion|Unusable completion/i;

export async function postWatchedCompletion<T>(
  endpoint: string,
  headers: Headers,
  body: string,
  hooks: ProviderHooks,
  externalSignal: AbortSignal | undefined,
  read: (response: Response, trackedHooks: ProviderHooks) => Promise<T>,
  logTag = 'invalid response',
): Promise<T | { rejectedHttpStatus: number; rejectedReason?: string }> {
  const maxRetries = typeof hooks.maxRetries === 'number' && Number.isFinite(hooks.maxRetries)
    ? Math.max(0, Math.min(10, Math.trunc(hooks.maxRetries)))
    : DEFAULT_MAX_RETRIES;
  const baseDelay = typeof hooks.retryBaseDelayMs === 'number' && Number.isFinite(hooks.retryBaseDelayMs)
    ? Math.max(0, Math.min(30_000, Math.trunc(hooks.retryBaseDelayMs)))
    : DEFAULT_RETRY_BASE_MS;

  for (let attempt = 0; ; attempt++) {
    const watchdog = createStreamWatchdog({ ttftMs: hooks.ttftMs, idleMs: hooks.idleMs, signal: externalSignal });
    const trackedHooks: ProviderHooks = { ...hooks, onActivity() { watchdog.touch(); hooks.onActivity?.(); } };
    let retryReason: string | undefined;
    let retryAfter: string | null = null;
    let finalOutcome: { kind: 'throw'; error: LlmTransportError } | { kind: 'reject'; status: number } | undefined;

    try {
      const send = async () => {
        try {
          watchdog.signal.throwIfAborted();
          return { response: await fetch(endpoint, { method: 'POST', headers, body, signal: watchdog.signal, redirect: 'error' }) };
        } catch {
          return {};
        }
      };
      // A dispatch rejection is an authorization failure, separate from retryable network failures.
      const { response } = await (hooks.dispatchRequest ? hooks.dispatchRequest(send) : send());
      if (!response) {
        if (externalSignal?.aborted) throw new LlmTransportError('provider_timeout', watchdog.message('教学模型'));
        const err = watchdog.signal.aborted
          ? new LlmTransportError('provider_timeout', watchdog.message('教学模型'))
          : new LlmTransportError('provider_unavailable', '暂时无法连接教学模型。');
        retryReason = err.message;
        finalOutcome = { kind: 'throw', error: err };
      }

      if (response && !response.ok) {
        const snippet = await readBoundedText(response, 4096).catch(() => '');
        const fatal = classifyFatalProviderError(response.status, snippet);
        if (fatal) return { rejectedHttpStatus: response.status, rejectedReason: fatal };
        if (nonRetryableClientStatuses.has(response.status)) return { rejectedHttpStatus: response.status };
        retryAfter = response.headers.get('retry-after');
        retryReason = `HTTP ${response.status}`;
        finalOutcome = response.status === 429
          ? { kind: 'reject', status: 429 }
          : { kind: 'throw', error: new LlmTransportError('provider_unavailable', `教学模型服务返回 HTTP ${response.status}。`) };
      } else if (response) {
        try {
          const readPromise = read(response, trackedHooks);
          return externalSignal?.aborted
            ? await readPromise
            : await runWithWatchdog(readPromise, watchdog, (_, msg) => new LlmTransportError('provider_timeout', msg), '教学模型');
        } catch (error) {
          if (externalSignal?.aborted) throw new LlmTransportError('provider_timeout', watchdog.message('教学模型'));
          if (error instanceof LlmTransportError && error.code !== 'provider_timeout' && error.code !== 'provider_unavailable') {
            throw error;
          }
          const rawMsg = error instanceof Error ? error.message : String(error);
          const fatal = classifyFatalProviderError(undefined, rawMsg);
          if (fatal) throw new LlmTransportError('provider_unavailable', fatal);
          if (nonRetryableProtocolError.test(rawMsg)) {
            console.error(`[llm-transport] ${logTag}:`, rawMsg);
            throw new LlmTransportError('provider_response', '教学模型的响应未完整收到或格式无效。');
          }
          const err = error instanceof LlmTransportError ? error
            : watchdog.signal.aborted ? new LlmTransportError('provider_timeout', watchdog.message('教学模型'))
              : (console.error(`[llm-transport] ${logTag}:`, rawMsg), new LlmTransportError('provider_response', '教学模型的响应未完整收到或格式无效。'));
          retryReason = err.message;
          finalOutcome = { kind: 'throw', error: err };
        }
      }
    } finally {
      watchdog.dispose();
    }

    if (attempt < maxRetries && !externalSignal?.aborted) {
      const delayMs = retryBackoffMs(attempt + 1, baseDelay, retryAfter);
      await hooks.onRetry?.({ attempt: attempt + 1, maxRetries, delayMs, reason: retryReason ?? '连接中断' });
      try {
        await sleepWithAbort(delayMs, externalSignal);
      } catch {
        throw new LlmTransportError('provider_timeout', '教学模型请求已取消。');
      }
      continue;
    }
    if (finalOutcome?.kind === 'reject') return { rejectedHttpStatus: finalOutcome.status };
    throw finalOutcome?.error ?? new LlmTransportError('provider_unavailable', '暂时无法连接教学模型。');
  }
}

export async function requestCompletion(
  endpoint: string,
  body: string,
  apiKey: string | undefined,
  clientRequestId: string,
  hooks: ProviderHooks = {},
  provider?: TeachingProvider,
  externalSignal?: AbortSignal,
) {
  if (typeof clientRequestId !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(clientRequestId)) {
    throw new LlmTransportError('provider_configuration', '教学模型请求缺少有效的跟踪 ID。');
  }
  if (provider && providerProtocol(provider) === 'anthropic') {
    return requestAnthropicCompletion(endpoint, body, apiKey, clientRequestId, hooks, externalSignal);
  }
  const headers = new Headers({
    'content-type': 'application/json',
    accept: 'text/event-stream, application/json',
    'x-client-request-id': clientRequestId,
  });
  if (apiKey) headers.set('authorization', `Bearer ${apiKey}`);
  return postWatchedCompletion(endpoint, headers, body, hooks, externalSignal, readProviderCompletion);
}

/** Invoke either a custom CompletionTransport under a stream watchdog or the default requestCompletion. */
export async function invokeWatchedCompletion(
  endpoint: string,
  body: string,
  provider: TeachingProvider,
  clientRequestId: string,
  hooks: ProviderHooks = {},
  transport?: CompletionTransport,
  externalSignal?: AbortSignal,
  subject = '模型',
): Promise<Completion | { rejectedHttpStatus: number; rejectedReason?: string }> {
  if (!transport) {
    return requestCompletion(endpoint, body, provider.apiKey, clientRequestId, hooks, provider, externalSignal);
  }
  const ttftMs = normalizeWatchdogMs(hooks.ttftMs, DEFAULT_TTFT_MS);
  const idleMs = normalizeWatchdogMs(hooks.idleMs, DEFAULT_IDLE_MS);
  const watchdog = createStreamWatchdog({ ttftMs, idleMs, signal: externalSignal });
  const trackedHooks: ProviderHooks = {
    ...hooks,
    onActivity() { watchdog.touch(); hooks.onActivity?.(); },
    model(v) { watchdog.touch(); hooks.model?.(v); },
    async thinking(d) { watchdog.touch(); await hooks.thinking?.(d); },
    async toolCallsStart(c) { watchdog.touch(); await hooks.toolCallsStart?.(c); },
    async content(t) { watchdog.touch(); await hooks.content?.(t); },
  };
  return runWithWatchdog(
    transport(endpoint, body, provider.apiKey, clientRequestId, trackedHooks, provider, watchdog.signal),
    watchdog,
    (_, message) => new LlmTransportError('provider_timeout', message),
    subject,
  );
}
