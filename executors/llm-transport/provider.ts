import { createHash } from 'node:crypto';
import { readBoundedText } from '@mangekyo/executor-connectors/http';
import { isRecord } from '@mangekyo/kernel';
import { requestAnthropicCompletion } from './anthropic-provider.ts';
import type { ModelCapabilities } from './model-discovery.ts';
import {
  ProviderPayloadError, ProviderProtocolError, readProviderCompletion,
  type Completion, type ProviderHooks, type ReasoningDroppedReason,
} from './provider-stream.ts';
import { checkCompletionRequest } from './routing-policy.ts';
import {
  classifyFatalProviderErrorKind, classifyTransientStreamNetworkError, createStreamWatchdog, DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_MS, formatFatalProviderError, isStructuredReasoningParamError, isStructuredRetryableProviderError,
  parseStructuredProviderError, retryBackoffMs, runWithWatchdog, sleepWithAbort,
  type FatalProviderErrorKind, type StreamWatchdog, type StructuredProviderError,
} from './stream-watchdog.ts';

const reasoningEffortPattern = /^[a-z][a-z0-9._-]{0,31}$/i;
const versionSuffix = /^(?:[-@:.](?:latest|\d{4}-?\d{2}-?\d{2}|\d{8}|v\d+(?:\.\d+)*))$/i;
const isNonRetryableClientStatus = (status: number) =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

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

export type TeachingProfile = { model: string; reasoningEffort: string; reasoningDroppedReason?: ReasoningDroppedReason };
export type ModelAliasMap = ReadonlyMap<string, ReadonlySet<string>>;

export type ProviderRejection = {
  rejectedHttpStatus: number;
  rejectedReason?: string;
  fatalKind?: FatalProviderErrorKind;
  providerError?: StructuredProviderError;
};

export type CompletionTransport = ((
  endpoint: string, body: string, apiKey: string | undefined, clientRequestId: string,
  hooks: ProviderHooks, provider: TeachingProvider, signal?: AbortSignal,
) => Promise<Completion | ProviderRejection>) & { readonly ownsWatchdog?: boolean };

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
  constructor(
    code: 'provider_unavailable' | 'provider_timeout',
    message: string,
    readonly httpStatus?: number,
    readonly fatalKind?: FatalProviderErrorKind,
    readonly providerError?: StructuredProviderError,
  ) {
    super(code, message);
  }
}

export class RouteCapabilityError extends LlmTransportError {
  constructor(message: string) { super('provider_configuration', message); }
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

export function resolveModelAliases(raw: string | undefined = process.env.MANGEKYO_MODEL_ALIASES): ModelAliasMap {
  const map = new Map<string, Set<string>>();
  const add = (canonical: string, alias: string) => {
    const c = canonical.trim(), a = alias.trim();
    if (!c || !a) return;
    const set = map.get(c) ?? new Set<string>();
    set.add(a);
    map.set(c, set);
  };
  const trimmed = raw?.trim();
  if (!trimmed) return map;
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string') add(v, k);
          else if (Array.isArray(v)) v.forEach(e => typeof e === 'string' && add(k, e));
        }
      }
    } catch { /* ignore malformed alias map */ }
    return map;
  }
  for (const seg of trimmed.split(';')) {
    const eq = seg.indexOf('=');
    if (eq > 0) seg.slice(eq + 1).split(',').forEach(alias => add(seg.slice(0, eq), alias));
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
  const caps = provider.capabilities;
  const authoritative = caps !== undefined && caps.source !== 'catalog';
  let reasoningEffort = rawEffort;
  let reasoningDroppedReason: ReasoningDroppedReason | undefined;
  if (rawEffort !== 'default' && authoritative) {
    const levels = caps.reasoningLevels;
    if (caps.supportsReasoning === false || (levels !== undefined && !levels.includes(rawEffort))) {
      reasoningEffort = 'default';
      reasoningDroppedReason = 'unsupported_by_endpoint';
    }
  }
  return reasoningDroppedReason ? { model, reasoningEffort, reasoningDroppedReason } : { model, reasoningEffort };
}

export function checkProviderOutcome(result: object): void {
  if ('rejectedHttpStatus' in result && typeof result.rejectedHttpStatus === 'number') {
    const reason = 'rejectedReason' in result && typeof result.rejectedReason === 'string' && result.rejectedReason.trim()
      ? result.rejectedReason.trim()
      : `模型服务拒绝请求（HTTP ${result.rejectedHttpStatus}），请检查端点、模型或额度。`;
    const fatalKind = 'fatalKind' in result && (result.fatalKind === 'quota' || result.fatalKind === 'auth')
      ? result.fatalKind : undefined;
    const providerError = 'providerError' in result && isRecord(result.providerError)
      ? (result.providerError as StructuredProviderError) : undefined;
    throw new ProviderTransportFailure(
      'provider_unavailable', reason, result.rejectedHttpStatus, fatalKind, providerError,
    );
  }
  if ('truncated' in result && result.truncated === true) {
    throw new LlmTransportError('provider_incomplete', '模型达到生成上限，本轮回复未完成。');
  }
}

export function providerEndpoint(provider: TeachingProvider): string {
  let url: URL;
  try { url = new URL(provider.baseUrl); } catch { throw new LlmTransportError('provider_configuration', '教学模型服务地址无效。'); }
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

const routedModelAlias = /^(?:auto|group|route|router)\//i;
const normalizeModelToken = (value: string) => value.toLowerCase().replace(/[._]/g, '-');

function sameModelFamily(reported: string, requested: string): boolean {
  if (reported === requested || routedModelAlias.test(requested) || /(?:^|\/)auto$/i.test(requested)) return true;
  const name = normalizeModelToken(reported.slice(reported.lastIndexOf('/') + 1));
  const match = (alias: string) => {
    if (name === alias) return true;
    const family = alias.replace(/-latest$/i, '');
    return !/-\d{4}-?\d{2}-?\d{2}$/i.test(alias) && name.startsWith(family) && versionSuffix.test(name.slice(family.length));
  };
  return match(normalizeModelToken(requested.slice(requested.lastIndexOf('/') + 1)))
    || match(normalizeModelToken(requested.replace(/\//g, '-')));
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
  const wrap = <Args extends unknown[], Result>(fn: (...args: Args) => Result) => (guarded ? guardHook(fn) : fn);
  const track = <Args extends unknown[], Result>(fn: (...args: Args) => Result) =>
    wrap((...args: Args) => { watchdog.touch(); return fn(...args); });
  return {
    ...hooks,
    onActivity: track(() => hooks.onActivity?.()),
    ...(hooks.model ? { model: track(hooks.model) } : {}),
    ...(hooks.content ? { content: track(hooks.content) } : {}),
    ...(hooks.thinking ? { thinking: track(hooks.thinking) } : {}),
    ...(hooks.toolCallsStart ? { toolCallsStart: track(hooks.toolCallsStart) } : {}),
    ...(hooks.toolCallDelta ? { toolCallDelta: track(hooks.toolCallDelta) } : {}),
  };
}

function stripReasoningFields(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed) || !('reasoning_effort' in parsed || 'reasoning' in parsed ||
        'thinking' in parsed || 'output_config' in parsed)) {
      return null;
    }
    const { reasoning_effort: _e, reasoning: _r, thinking: _t, output_config: _o, ...rest } = parsed;
    return JSON.stringify(rest);
  } catch {
    return null;
  }
}

export async function postWatchedCompletion<T>(
  endpoint: string, headers: Headers, body: string, hooks: ProviderHooks,
  externalSignal: AbortSignal | undefined,
  read: (response: Response, trackedHooks: ProviderHooks) => Promise<T>,
  logTag = 'invalid response',
): Promise<T | ProviderRejection> {
  const maxRetries = typeof hooks.maxRetries === 'number' && Number.isFinite(hooks.maxRetries)
    ? Math.max(0, Math.min(10, Math.trunc(hooks.maxRetries)))
    : DEFAULT_MAX_RETRIES;
  const baseDelay = typeof hooks.retryBaseDelayMs === 'number' && Number.isFinite(hooks.retryBaseDelayMs)
    ? Math.max(0, Math.min(30_000, Math.trunc(hooks.retryBaseDelayMs)))
    : DEFAULT_RETRY_BASE_MS;

  let activeBody = body;
  let strippedReasoning = false;
  for (let attempt = 0; ; attempt++) {
    const watchdog = createStreamWatchdog({ ttftMs: hooks.ttftMs, idleMs: hooks.idleMs, signal: externalSignal });
    const trackedHooks = buildTrackedHooks(hooks, watchdog, true);
    let retryReason: string | undefined;
    let retryAfter: string | null = null;
    let finalOutcome:
      | { kind: 'throw'; error: LlmTransportError }
      | { kind: 'reject'; rejection: ProviderRejection }
      | undefined;

    try {
      const send = async () => {
        try {
          watchdog.signal.throwIfAborted();
          return { response: await (hooks.fetch ?? fetch)(endpoint, { method: 'POST', headers, body: activeBody, signal: watchdog.signal, redirect: 'error' }) };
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
        const structured = parseStructuredProviderError(snippet);
        const fatalKind = classifyFatalProviderErrorKind(response.status, structured);
        if (fatalKind) {
          return {
            rejectedHttpStatus: response.status,
            rejectedReason: formatFatalProviderError(fatalKind, response.status),
            fatalKind,
            ...(structured ? { providerError: structured } : {}),
          };
        }
        if (response.status === 400 && !hooks.strictCompletion && !strippedReasoning &&
            isStructuredReasoningParamError(structured)) {
          const stripped = stripReasoningFields(activeBody);
          if (stripped) {
            activeBody = stripped;
            strippedReasoning = true;
            attempt -= 1;
            continue;
          }
        }
        if (isNonRetryableClientStatus(response.status)) {
          return { rejectedHttpStatus: response.status, ...(structured ? { providerError: structured } : {}) };
        }
        retryAfter = response.headers.get('retry-after');
        retryReason = `HTTP ${response.status}`;
        finalOutcome = response.status === 429
          ? {
              kind: 'reject',
              rejection: { rejectedHttpStatus: 429, ...(structured ? { providerError: structured } : {}) },
            }
          : {
              kind: 'throw',
              error: new ProviderTransportFailure(
                'provider_unavailable', `教学模型服务返回 HTTP ${response.status}。`, response.status, undefined, structured,
              ),
            };
      } else {
        try {
          const readPromise = read(response, trackedHooks);
          const result = externalSignal?.aborted
            ? await readPromise
            : await runWithWatchdog(readPromise, watchdog, (_, msg) => new ProviderTransportFailure('provider_timeout', msg), '教学模型');
          if (strippedReasoning) {
            hooks.onReasoningFallback?.('fallback_after_400');
            if (isRecord(result)) return { ...result, reasoningDroppedReason: 'fallback_after_400' } as T;
          }
          return result;
        } catch (error) {
          if (error instanceof ProviderHookFailure) throw error.error;
          if (externalSignal?.aborted) {
            throw new ProviderTransportFailure('provider_timeout', watchdog.message('教学模型'));
          }
          if (error instanceof LlmTransportError &&
              error.code !== 'provider_timeout' && error.code !== 'provider_unavailable') {
            throw error;
          }
          const rawMsg = error instanceof Error ? error.message : String(error);
          const diagnostic = hooks.strictCompletion ? 'Invalid completion' : rawMsg;
          const invalidResponse = () => {
            console.error(`[llm-transport] ${logTag}:`, diagnostic);
            return new LlmTransportError('provider_response', '教学模型的响应未完整收到或格式无效。');
          };
          if (error instanceof ProviderPayloadError) {
            const fatalKind = classifyFatalProviderErrorKind(undefined, error.structured);
            if (fatalKind) {
              throw new ProviderTransportFailure(
                'provider_unavailable',
                formatFatalProviderError(fatalKind, undefined),
                undefined,
                fatalKind,
                error.structured,
              );
            }
            if (!isStructuredRetryableProviderError(error.structured)) throw invalidResponse();
            console.error(`[llm-transport] ${logTag}:`, diagnostic);
            const err = new ProviderTransportFailure(
              'provider_unavailable',
              '教学模型服务暂时过载或限流，请稍后重试。',
              undefined,
              undefined,
              error.structured,
            );
            retryReason = error.structured?.code ?? error.structured?.type ?? err.message;
            finalOutcome = { kind: 'throw', error: err };
          } else if (error instanceof ProviderProtocolError) {
            const err = invalidResponse();
            if (!error.retryable) throw err;
            retryReason = err.message;
            finalOutcome = { kind: 'throw', error: err };
          } else if (error instanceof LlmTransportError) {
            retryReason = error.message;
            finalOutcome = { kind: 'throw', error };
          } else if (watchdog.signal.aborted) {
            const err = new ProviderTransportFailure('provider_timeout', watchdog.message('教学模型'));
            retryReason = err.message;
            finalOutcome = { kind: 'throw', error: err };
          } else {
            const netKind = classifyTransientStreamNetworkError(error);
            if (!netKind) throw invalidResponse();
            console.error(`[llm-transport] ${logTag}:`, diagnostic);
            const err = netKind === 'timeout'
              ? new ProviderTransportFailure('provider_timeout', '教学模型响应超时，请稍后重试。')
              : new ProviderTransportFailure('provider_unavailable', '教学模型响应连接中断，请稍后重试。');
            retryReason = err.message;
            finalOutcome = { kind: 'throw', error: err };
          }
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
    if (finalOutcome?.kind === 'reject') return finalOutcome.rejection;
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
    if (!isRecord(value) || !Array.isArray(value.messages)) return body;
    parsed = value;
  } catch {
    return body;
  }
  const messages = (parsed.messages as unknown[]).filter(isRecord);
  if (messages.length !== (parsed.messages as unknown[]).length) return body;
  const staticSystems: Record<string, unknown>[] = [], dynamicSystems: Record<string, unknown>[] = [], conversation: Record<string, unknown>[] = [];
  for (const message of messages) {
    const dynamic = message.role === 'system' && message.cache === 'dynamic';
    const { cache: _cache, ...wire } = message;
    (wire.role !== 'system' ? conversation : dynamic ? dynamicSystems : staticSystems).push(wire);
  }
  const joinText = (list: readonly Record<string, unknown>[]) =>
    list.map(m => m.content).filter((c): c is string => typeof c === 'string' && c.trim().length > 0).join('\n\n');
  const dynamicText = joinText(dynamicSystems);
  const ordered: Record<string, unknown>[] = [...staticSystems, ...conversation];
  if (dynamicText) {
    const lastUser = conversation.findLast(m => m.role === 'user');
    if (!lastUser) ordered.splice(staticSystems.length, 0, ...dynamicSystems);
    else if (conversation.at(-1)?.role === 'tool') {
      lastUser.content = typeof lastUser.content === 'string'
        ? `${lastUser.content}\n\n${dynamicText}`
        : Array.isArray(lastUser.content)
          ? [...lastUser.content, { type: 'text', text: dynamicText }]
          : dynamicText;
    } else ordered.push({ role: 'user', content: dynamicText });
  }
  const staticPrefix = joinText(staticSystems);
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
): Promise<Completion | ProviderRejection> {
  if (!transport) return requestCompletion(endpoint, body, provider.apiKey, clientRequestId, hooks, provider, externalSignal);
  checkCompletionRequest(provider, body);
  // Own-watchdog transports bound every attempt already; an outer idle timer would abort retry backoff.
  if (transport.ownsWatchdog) return transport(endpoint, body, provider.apiKey, clientRequestId, hooks, provider, externalSignal);
  const watchdog = createStreamWatchdog({ ttftMs: hooks.ttftMs, idleMs: hooks.idleMs, signal: externalSignal });
  return runWithWatchdog(
    transport(endpoint, body, provider.apiKey, clientRequestId, buildTrackedHooks(hooks, watchdog, false), provider, watchdog.signal),
    watchdog,
    (_, message) => new ProviderTransportFailure('provider_timeout', message),
    subject,
  );
}
