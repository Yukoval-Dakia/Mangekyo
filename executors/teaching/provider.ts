import { readBoundedText } from './bounded-response.ts';
import { readProviderCompletion } from './provider-stream.ts';
import { requestAnthropicCompletion } from './anthropic-provider.ts';
import type { ModelCapabilities } from './model-discovery.ts';
import {
  classifyFatalProviderError,
  createStreamWatchdog,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_MS,
  retryBackoffMs,
  runWithWatchdog,
  sleepWithAbort,
} from './stream-watchdog.ts';

export const teachingProfile = { model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'high' } as const;
// These members of the Magpie route report provider-specific deployment names.
const teachingModelAliases = new Set(['lobster/deepseek-flash', 'loomy/deepseek-v4-flash-1017', 'raccoon/sn-deepseek-v4-1-flash-1017']);
const teachingModelPattern = /(?:^|\/)(?:auto-)?deepseek-v4[.-]1-flash(?:-\d{4}-?\d{2}-?\d{2})?$/i;
const reasoningEffortPattern = /^[a-z][a-z0-9._-]{0,31}$/i;

export type TeachingProvider = {
  baseUrl: string;
  apiKey?: string;
  /** Wire protocol. The default remains OpenAI-compatible chat completions. */
  protocol?: 'openai' | 'anthropic';
  /** A custom route's own model. The default is the fixed DeepSeek profile. */
  model?: string;
  /** Reasoning level passed through to the selected route; 'default' omits it. */
  reasoningEffort?: string;
  /** Model capabilities (context window, max output, vision/reasoning/tools) from discovery or catalog. */
  capabilities?: ModelCapabilities;
};

export type TeachingProfile = { model: string; reasoningEffort: string };

export type TeachingErrorCode =
  | 'provider_configuration'
  | 'provider_unavailable'
  | 'provider_timeout'
  | 'provider_response'
  | 'provider_incomplete'
  | 'invalid_input'
  | 'invalid_decision'
  | 'evidence_scope'
  | 'evidence_limit';

export class TeachingError extends Error {
  readonly code: TeachingErrorCode;

  constructor(code: TeachingErrorCode, message: string) {
    super(message);
    this.name = 'TeachingError';
    this.code = code;
  }
}

export function providerIdentifier(value: unknown, apiKey: string | undefined): string | undefined {
  if (typeof value === 'string' && /^[a-zA-Z0-9._:/@+~-]{1,256}$/.test(value) && (!apiKey || !value.includes(apiKey))) {
    return value;
  }
  return undefined;
}

export function providerProtocol(provider: TeachingProvider): 'openai' | 'anthropic' {
  if (provider.protocol === undefined) return 'openai';
  if (provider.protocol === 'openai' || provider.protocol === 'anthropic') return provider.protocol;
  throw new TeachingError('provider_configuration', '教学模型协议无效。');
}

/**
 * The fixed DeepSeek profile is used only while the provider keeps its default
 * model. A custom route starts at 'default' so no DeepSeek-specific reasoning
 * field leaks into an unrelated model, unless the caller asks for one.
 */
export function profileFor(provider: TeachingProvider): TeachingProfile {
  const model = provider.model ?? teachingProfile.model;
  if (!providerIdentifier(model, provider.apiKey)) {
    throw new TeachingError('provider_configuration', '教学模型名称无效。');
  }
  const rawEffort = provider.reasoningEffort ??
    (model === teachingProfile.model ? teachingProfile.reasoningEffort : 'default');
  const reasoningEffort = provider.capabilities?.supportsReasoning === false ? 'default' : rawEffort;
  if (!reasoningEffortPattern.test(reasoningEffort)) {
    throw new TeachingError('provider_configuration', '教学模型思考强度无效。');
  }
  return { model, reasoningEffort };
}

export function checkProviderOutcome(result: object): void {
  if ('rejectedHttpStatus' in result && typeof result.rejectedHttpStatus === 'number') {
    const reason = 'rejectedReason' in result && typeof result.rejectedReason === 'string' && result.rejectedReason.trim()
      ? result.rejectedReason.trim()
      : `模型服务拒绝请求（HTTP ${result.rejectedHttpStatus}），请检查端点、模型或额度。`;
    throw new TeachingError('provider_unavailable', reason);
  }
  if ('truncated' in result && result.truncated === true) {
    throw new TeachingError('provider_incomplete', '模型达到生成上限，本轮回复未完成。');
  }
}

export function providerEndpoint(provider: TeachingProvider): string {
  let url: URL;
  try {
    url = new URL(provider.baseUrl);
  } catch {
    throw new TeachingError('provider_configuration', '教学模型服务地址无效。');
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TeachingError('provider_configuration', '教学模型服务地址无效。');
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
// A provider can omit its namespace and resolve a floating alias to a snapshot.
// A pinned date and an explicitly reported vendor must match the requested route.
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
    throw new TeachingError('provider_configuration', '教学模型名称无效。');
  }
  if (!reported || (requested === undefined || isDefaultTeachingModel(requested)
    ? !isDefaultTeachingModel(reported)
    : !sameModelFamily(reported, requested))) {
    if (requested !== undefined && !isDefaultTeachingModel(requested)) {
      throw new TeachingError('provider_response', `服务返回的模型与请求的 ${requested} 不一致。`);
    }
    throw new TeachingError('provider_response', '服务返回的模型与固定的 DeepSeek 4.1 Flash 不一致。');
  }
  return reported;
}

const nonRetryableClientStatuses = new Set([400, 404, 405, 413, 415, 422]);
const nonRetryableProtocolError = /Unexpected completion channel|Completion (content|event|line|stream) too large|Tool call too large|Invalid (completion usage|tool call|tool argument|tool input|content block)|Tool call after completion|Content after completion|Unusable completion/i;

export async function postWatchedCompletion<T>(
  endpoint: string,
  headers: Headers,
  body: string,
  hooks: Parameters<typeof readProviderCompletion>[1],
  externalSignal: AbortSignal | undefined,
  read: (response: Response, trackedHooks: Parameters<typeof readProviderCompletion>[1]) => Promise<T>,
  logTag = 'invalid response',
): Promise<T | { rejectedHttpStatus: number; rejectedReason?: string }> {
  const maxRetries = typeof hooks.maxRetries === 'number' && Number.isFinite(hooks.maxRetries)
    ? Math.max(0, Math.min(10, Math.trunc(hooks.maxRetries))) : DEFAULT_MAX_RETRIES;
  const baseDelay = typeof hooks.retryBaseDelayMs === 'number' && Number.isFinite(hooks.retryBaseDelayMs)
    ? Math.max(0, Math.min(30_000, Math.trunc(hooks.retryBaseDelayMs))) : DEFAULT_RETRY_BASE_MS;

  for (let attempt = 0; ; attempt++) {
    const watchdog = createStreamWatchdog({ ttftMs: hooks.ttftMs, idleMs: hooks.idleMs, signal: externalSignal });
    const trackedHooks = { ...hooks, onActivity() { watchdog.touch(); hooks.onActivity?.(); } };
    let retryReason: string | undefined;
    let retryAfter: string | null = null;
    let finalOutcome: { kind: 'throw'; error: TeachingError } | { kind: 'reject'; status: number } | undefined;

    try {
      let response: Response | undefined;
      try {
        response = await fetch(endpoint, { method: 'POST', headers, body, signal: watchdog.signal, redirect: 'error' });
      } catch {
        if (externalSignal?.aborted) throw new TeachingError('provider_timeout', watchdog.message('教学模型'));
        const err = watchdog.signal.aborted
          ? new TeachingError('provider_timeout', watchdog.message('教学模型'))
          : new TeachingError('provider_unavailable', '暂时无法连接教学模型。');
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
          : { kind: 'throw', error: new TeachingError('provider_unavailable', `教学模型服务返回 HTTP ${response.status}。`) };
      } else if (response) {
        try {
          const readPromise = read(response, trackedHooks);
          return externalSignal?.aborted
            ? await readPromise
            : await runWithWatchdog(readPromise, watchdog, (_, msg) => new TeachingError('provider_timeout', msg), '教学模型');
        } catch (error) {
          if (externalSignal?.aborted) throw new TeachingError('provider_timeout', watchdog.message('教学模型'));
          if (error instanceof TeachingError && error.code !== 'provider_timeout' && error.code !== 'provider_unavailable') throw error;
          const rawMsg = error instanceof Error ? error.message : String(error);
          const fatal = classifyFatalProviderError(undefined, rawMsg);
          if (fatal) throw new TeachingError('provider_unavailable', fatal);
          if (nonRetryableProtocolError.test(rawMsg)) {
            console.error(`[teaching-provider] ${logTag}:`, rawMsg);
            throw new TeachingError('provider_response', '教学模型的响应未完整收到或格式无效。');
          }
          const err = error instanceof TeachingError ? error
            : watchdog.signal.aborted ? new TeachingError('provider_timeout', watchdog.message('教学模型'))
            : (console.error(`[teaching-provider] ${logTag}:`, rawMsg), new TeachingError('provider_response', '教学模型的响应未完整收到或格式无效。'));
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
      try { await sleepWithAbort(delayMs, externalSignal); } catch { throw new TeachingError('provider_timeout', '教学模型请求已取消。'); }
      continue;
    }
    if (finalOutcome?.kind === 'reject') return { rejectedHttpStatus: finalOutcome.status };
    throw finalOutcome?.error ?? new TeachingError('provider_unavailable', '暂时无法连接教学模型。');
  }
}

export async function requestCompletion(
  endpoint: string,
  body: string,
  apiKey: string | undefined,
  clientRequestId: string,
  hooks: Parameters<typeof readProviderCompletion>[1] = {},
  provider?: TeachingProvider,
  externalSignal?: AbortSignal,
) {
  if (typeof clientRequestId !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(clientRequestId)) {
    throw new TeachingError('provider_configuration', '教学模型请求缺少有效的跟踪 ID。');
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
