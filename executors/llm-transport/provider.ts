import { createHash } from 'node:crypto';
import { readBoundedText } from '@mangekyo/executor-connectors/http';
import { isRecord } from '@mangekyo/kernel';
import { requestAnthropicCompletion } from './anthropic-provider.ts';
import type { ModelCapabilities } from './model-discovery.ts';
import { readProviderCompletion, type Completion, type ProviderHooks } from './provider-stream.ts';
import { checkCompletionRequest } from './routing-policy.ts';
import {
  classifyFatalProviderError, createStreamWatchdog, DEFAULT_IDLE_MS, DEFAULT_MAX_RETRIES, DEFAULT_RETRY_BASE_MS,
  DEFAULT_TTFT_MS, normalizeWatchdogMs, retryBackoffMs, runWithWatchdog, sleepWithAbort, type StreamWatchdog,
} from './stream-watchdog.ts';

const reasoningEffortPattern = /^[a-z][a-z0-9._-]{0,31}$/i;
const versionSuffix = /^(?:[-@:.](?:latest|\d{4}-?\d{2}-?\d{2}|\d{8}|v\d+(?:\.\d+)*))$/i;
const nonRetryableClientStatuses = new Set([400, 404, 405, 413, 415, 422]);
const nonRetryableProtocolError =
  /Unexpected completion channel|Completion (content|event|line|stream) too large|Tool call too large|Invalid (completion usage|tool call|tool argument|tool input|content block)|Tool call after completion|Content after completion|Unusable completion/i;

export type ChatContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string; readonly detail?: 'low' | 'high' | 'auto' } };

export type TeachingProvider = {
  baseUrl: string;
  apiKey?: string | undefined;
  protocol?: 'openai' | 'anthropic' | undefined;
  model?: string | undefined;
  reasoningEffort?: string | undefined;
  capabilities?: ModelCapabilities | undefined;
  visualMode?: 'auto' | 'rich' | 'simple' | undefined;
};

export type TeachingProfile = { model: string; reasoningEffort: string };
export type ModelAliasMap = ReadonlyMap<string, ReadonlySet<string>>;

export type CompletionTransport = (
  endpoint: string, body: string, apiKey: string | undefined, clientRequestId: string,
  hooks: ProviderHooks, provider: TeachingProvider, signal?: AbortSignal,
) => Promise<Completion | { rejectedHttpStatus: number; rejectedReason?: string }>;

export type LlmTransportErrorCode =
  | 'provider_configuration' | 'provider_unavailable' | 'provider_timeout' | 'provider_response' | 'provider_incomplete'
  | 'invalid_input' | 'invalid_decision' | 'evidence_scope' | 'evidence_limit';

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

export class ProviderTransportFailure extends LlmTransportError {
  constructor(code: 'provider_unavailable' | 'provider_timeout', message: string, readonly httpStatus?: number) {
    super(code, message);
  }
}

export class RouteCapabilityError extends LlmTransportError {
  constructor(message: string) {
    super('provider_configuration', message);
  }
}

export function providerIdentifier(value: unknown, apiKey: string | undefined): string | undefined {
  if (typeof value === 'string' && /^[a-zA-Z0-9._:/@+~-]{1,256}$/.test(value) && (!apiKey || !value.includes(apiKey))) {
    return value;
  }
  return undefined;
}

export function resolveDefaultTeachingProfile(env: NodeJS.ProcessEnv = process.env): TeachingProfile {
  const configuredModel = env.MANGEKYO_DEFAULT_MODEL?.trim();
  const configuredEffort = env.MANGEKYO_DEFAULT_REASONING_EFFORT?.trim();
  return {
    model: configuredModel && providerIdentifier(configuredModel, undefined) ? configuredModel : 'default',
    reasoningEffort: configuredEffort && reasoningEffortPattern.test(configuredEffort) ? configuredEffort : 'high',
  };
}

export const teachingProfile: Readonly<TeachingProfile> = resolveDefaultTeachingProfile();

/**
 * Parse configurable model alias map from `MANGEKYO_MODEL_ALIASES`:
 * - JSON object: `{"canonical":["alias1","alias2"]}` or `{"alias":"canonical"}`
 * - Semicolon list: `canonical=alias1,alias2;other=alias3`
 */
export function resolveModelAliases(raw: string | undefined = process.env.MANGEKYO_MODEL_ALIASES): ModelAliasMap {
  const map = new Map<string, Set<string>>();
  const add = (canonical: string, alias: string) => {
    const c = canonical.trim();
    const a = alias.trim();
    if (!c || !a) return;
    let set = map.get(c);
    if (!set) {
      set = new Set();
      map.set(c, set);
    }
    set.add(a);
  };
  const trimmed = raw?.trim();
  if (!trimmed) return map;
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === 'string') add(value, key);
          else if (Array.isArray(value)) {
            for (const entry of value) {
              if (typeof entry === 'string') add(key, entry);
            }
          }
        }
      }
    } catch { /* ignore malformed alias map */ }
    return map;
  }
  for (const segment of trimmed.split(';')) {
    const eq = segment.indexOf('=');
    if (eq <= 0) continue;
    const canonical = segment.slice(0, eq).trim();
    for (const alias of segment.slice(eq + 1).split(',')) add(canonical, alias);
  }
  return map;
}

export function providerProtocol(provider: TeachingProvider): 'openai' | 'anthropic' {
  if (provider.protocol === undefined) return 'openai';
  if (provider.protocol === 'openai' || provider.protocol === 'anthropic') return provider.protocol;
  throw new LlmTransportError('provider_configuration', '教学模型协议无效。');
}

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
    throw new ProviderTransportFailure('provider_unavailable', reason, result.rejectedHttpStatus);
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
  const protocol = providerProtocol(provider);
  const suffix = protocol === 'anthropic' ? '/messages' : '/chat/completions';
  const path = url.pathname.replace(/\/+$/, '');
  const base = path || (protocol === 'anthropic' ? '/v1' : '');
  url.pathname = path.endsWith(suffix) ? path : `${base}${suffix}`;
  return url.href;
}

function sameModelFamily(reported: string, requested: string): boolean {
  if (reported === requested) return true;
  const requestedNs = requested.slice(0, requested.lastIndexOf('/') + 1);
  const reportedNs = reported.slice(0, reported.lastIndexOf('/') + 1);
  if (requestedNs && reportedNs && reportedNs !== requestedNs) return false;
  const name = reported.slice(reportedNs.length);
  const alias = requested.slice(requestedNs.length);
  if (name === alias) return true;
  const family = alias.replace(/-latest$/i, '');
  return !/-\d{4}-?\d{2}-?\d{2}$/i.test(alias) && name.startsWith(family) && versionSuffix.test(name.slice(family.length));
}

export function verifyTeachingModel(
  model: unknown,
  apiKey: string | undefined,
  requestedModel?: string,
  aliases: ModelAliasMap = resolveModelAliases(),
): string {
  const reported = providerIdentifier(model, apiKey);
  const requested = providerIdentifier(requestedModel ?? teachingProfile.model, apiKey);
  if (!requested) {
    throw new LlmTransportError('provider_configuration', '教学模型名称无效。');
  }
  if (!reported || (!sameModelFamily(reported, requested) && aliases.get(requested)?.has(reported) !== true)) {
    throw new LlmTransportError('provider_response', `服务返回的模型与请求的 ${requested} 不一致。`);
  }
  return reported;
}

class ProviderHookFailure {
  constructor(readonly error: unknown) {}
}

function guardHook<Args extends unknown[], Result>(hook: (...args: Args) => Result) {
  return (...args: Args) => {
    try {
      const result = hook(...args);
      if (result instanceof Promise) return result.catch(error => { throw new ProviderHookFailure(error); });
      return result;
    } catch (error) {
      throw new ProviderHookFailure(error);
    }
  };
}

function buildTrackedHooks(hooks: ProviderHooks, watchdog: StreamWatchdog, guarded: boolean): ProviderHooks {
  if (guarded) {
    return {
      ...hooks,
      onActivity: guardHook(() => {
        watchdog.touch();
        hooks.onActivity?.();
      }),
      ...(hooks.model ? { model: guardHook(hooks.model) } : {}),
      ...(hooks.content ? { content: guardHook(hooks.content) } : {}),
      ...(hooks.thinking ? { thinking: guardHook(hooks.thinking) } : {}),
      ...(hooks.toolCallsStart ? { toolCallsStart: guardHook(hooks.toolCallsStart) } : {}),
      ...(hooks.toolCallDelta ? { toolCallDelta: guardHook(hooks.toolCallDelta) } : {}),
    };
  }
  return {
    ...hooks,
    onActivity() { watchdog.touch(); hooks.onActivity?.(); },
    model(value) { watchdog.touch(); hooks.model?.(value); },
    async thinking(delta) { watchdog.touch(); await hooks.thinking?.(delta); },
    async toolCallsStart(call) { watchdog.touch(); await hooks.toolCallsStart?.(call); },
    ...(hooks.toolCallDelta
      ? { async toolCallDelta(info) { watchdog.touch(); await hooks.toolCallDelta?.(info); } }
      : {}),
    async content(text) { watchdog.touch(); await hooks.content?.(text); },
  };
}

export async function postWatchedCompletion<T>(
  endpoint: string, headers: Headers, body: string, hooks: ProviderHooks,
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
    const trackedHooks = buildTrackedHooks(hooks, watchdog, true);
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
      const { response } = await (hooks.dispatchRequest ? hooks.dispatchRequest(send) : send());
      if (!response) {
        if (externalSignal?.aborted) throw new ProviderTransportFailure('provider_timeout', watchdog.message('教学模型'));
        const err = watchdog.signal.aborted
          ? new ProviderTransportFailure('provider_timeout', watchdog.message('教学模型'))
          : new ProviderTransportFailure('provider_unavailable', '暂时无法连接教学模型。');
        retryReason = err.message;
        finalOutcome = { kind: 'throw', error: err };
      } else if (!response.ok) {
        const snippet = await readBoundedText(response, 4096).catch(() => '');
        const fatal = classifyFatalProviderError(response.status, snippet);
        if (fatal) return { rejectedHttpStatus: response.status, rejectedReason: fatal };
        if (nonRetryableClientStatuses.has(response.status)) return { rejectedHttpStatus: response.status };
        retryAfter = response.headers.get('retry-after');
        retryReason = `HTTP ${response.status}`;
        finalOutcome = response.status === 429
          ? { kind: 'reject', status: 429 }
          : {
              kind: 'throw',
              error: new ProviderTransportFailure('provider_unavailable', `教学模型服务返回 HTTP ${response.status}。`, response.status),
            };
      } else {
        try {
          const readPromise = read(response, trackedHooks);
          return externalSignal?.aborted
            ? await readPromise
            : await runWithWatchdog(readPromise, watchdog, (_, msg) => new ProviderTransportFailure('provider_timeout', msg), '教学模型');
        } catch (error) {
          if (error instanceof ProviderHookFailure) throw error.error;
          if (externalSignal?.aborted) throw new ProviderTransportFailure('provider_timeout', watchdog.message('教学模型'));
          if (error instanceof LlmTransportError && error.code !== 'provider_timeout' && error.code !== 'provider_unavailable') {
            throw error;
          }
          const rawMsg = error instanceof Error ? error.message : String(error);
          const fatal = classifyFatalProviderError(undefined, rawMsg);
          if (fatal) throw new ProviderTransportFailure('provider_unavailable', fatal);
          if (nonRetryableProtocolError.test(rawMsg)) {
            console.error(`[llm-transport] ${logTag}:`, rawMsg);
            throw new LlmTransportError('provider_response', '教学模型的响应未完整收到或格式无效。');
          }
          const err = error instanceof LlmTransportError
            ? error
            : watchdog.signal.aborted
              ? new ProviderTransportFailure('provider_timeout', watchdog.message('教学模型'))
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
        throw new ProviderTransportFailure('provider_timeout', '教学模型请求已取消。');
      }
      continue;
    }
    if (finalOutcome?.kind === 'reject') return { rejectedHttpStatus: finalOutcome.status };
    throw finalOutcome?.error ?? new ProviderTransportFailure('provider_unavailable', '暂时无法连接教学模型。');
  }
}

export async function requestCompletion(
  endpoint: string, body: string, apiKey: string | undefined, clientRequestId: string,
  hooks: ProviderHooks = {}, provider?: TeachingProvider, externalSignal?: AbortSignal,
) {
  if (typeof clientRequestId !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(clientRequestId)) {
    throw new LlmTransportError('provider_configuration', '教学模型请求缺少有效的跟踪 ID。');
  }
  if (provider) checkCompletionRequest(provider, body);
  if (provider && providerProtocol(provider) === 'anthropic') {
    return requestAnthropicCompletion(endpoint, body, apiKey, clientRequestId, hooks, externalSignal);
  }
  body = prepareOpenAiCacheTopology(body, provider);
  const headers = new Headers({
    'content-type': 'application/json',
    accept: 'text/event-stream, application/json',
    'x-client-request-id': clientRequestId,
  });
  if (apiKey) headers.set('authorization', `Bearer ${apiKey}`);
  return postWatchedCompletion(endpoint, headers, body, hooks, externalSignal, readProviderCompletion);
}

/**
 * OpenAI-compatible prefix-cache topology (MAN-30): keep static system bytes at head,
 * fold dynamic system content into the newest user turn, strip internal `cache` marker,
 * and attach deterministic `prompt_cache_key` when caching is not explicitly denied.
 */
export function prepareOpenAiCacheTopology(body: string, provider?: TeachingProvider): string {
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(body);
    if (!isRecord(value)) return body;
    parsed = value;
  } catch {
    return body;
  }
  if (!Array.isArray(parsed.messages)) return body;
  const messages = parsed.messages.filter(isRecord);
  if (messages.length !== parsed.messages.length) return body;

  const staticSystems: Record<string, unknown>[] = [];
  const dynamicSystems: Record<string, unknown>[] = [];
  const conversation: Record<string, unknown>[] = [];
  for (const message of messages) {
    const dynamic = message.role === 'system' && message.cache === 'dynamic';
    const { cache: _cache, ...wire } = message;
    if (wire.role !== 'system') conversation.push(wire);
    else if (dynamic) dynamicSystems.push(wire);
    else staticSystems.push(wire);
  }
  const dynamicTexts = dynamicSystems
    .map(m => m.content)
    .filter((c): c is string => typeof c === 'string' && c.trim().length > 0);
  const ordered: Record<string, unknown>[] = [...staticSystems, ...conversation];
  if (dynamicTexts.length) {
    const dynamicText = dynamicTexts.join('\n\n');
    const lastUser = conversation.findLast(message => message.role === 'user');
    if (!lastUser) {
      ordered.splice(staticSystems.length, 0, ...dynamicSystems);
    } else if (conversation.at(-1)?.role === 'tool') {
      lastUser.content = typeof lastUser.content === 'string'
        ? `${lastUser.content}\n\n${dynamicText}`
        : Array.isArray(lastUser.content)
          ? [...lastUser.content, { type: 'text', text: dynamicText }]
          : dynamicText;
    } else {
      ordered.push({ role: 'user', content: dynamicText });
    }
  }
  const staticPrefix = staticSystems
    .map(message => message.content)
    .filter((c): c is string => typeof c === 'string')
    .join('\n\n');
  const out: Record<string, unknown> = { ...parsed, messages: ordered };
  delete out.cache_ttl;
  if (out.prompt_cache_key === undefined && staticPrefix.length >= 256 && provider?.capabilities?.supportsPromptCaching !== false) {
    const digest = createHash('sha256').update(JSON.stringify([parsed.model, parsed.tools, staticPrefix])).digest('hex').slice(0, 24);
    out.prompt_cache_key = `mgy:${digest}`;
  }
  return JSON.stringify(out);
}

export async function invokeWatchedCompletion(
  endpoint: string, body: string, provider: TeachingProvider, clientRequestId: string,
  hooks: ProviderHooks = {}, transport?: CompletionTransport, externalSignal?: AbortSignal, subject = '模型',
): Promise<Completion | { rejectedHttpStatus: number; rejectedReason?: string }> {
  if (!transport) {
    return requestCompletion(endpoint, body, provider.apiKey, clientRequestId, hooks, provider, externalSignal);
  }
  checkCompletionRequest(provider, body);
  const watchdog = createStreamWatchdog({
    ttftMs: normalizeWatchdogMs(hooks.ttftMs, DEFAULT_TTFT_MS),
    idleMs: normalizeWatchdogMs(hooks.idleMs, DEFAULT_IDLE_MS),
    signal: externalSignal,
  });
  return runWithWatchdog(
    transport(endpoint, body, provider.apiKey, clientRequestId, buildTrackedHooks(hooks, watchdog, false), provider, watchdog.signal),
    watchdog,
    (_, message) => new ProviderTransportFailure('provider_timeout', message),
    subject,
  );
}
