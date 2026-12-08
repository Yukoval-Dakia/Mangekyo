import { randomUUID } from 'node:crypto';
import { isLocalServiceHost } from '@mangekyo/executor-connectors/http';
import {
  checkProviderOutcome, invokeWatchedCompletion, profileFor, providerEndpoint, providerIdentifier,
  providerProtocol, requestCompletion, resolveModelMaxOutputTokens, TeachingError,
  type Completion, type CompletionTransport, type CompletionUsage, type ProviderHooks, type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { AgentError, cleanText, runStructuredSkill, safeSlice, type AgentUsage, type EffectLedgerPort, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import type { TeachingDependencies } from './index.ts';

export type BackgroundLlmProvider = TeachingProvider | ProviderSettings;
export type BackgroundLlmTransport = CompletionTransport;
export type AuthoringErrorCode = 'model_unavailable' | 'model_failed' | 'invalid_input';
export type AuthoringUsage = AgentUsage;

export class AuthoringError extends Error {
  readonly status: 400 | 502 | 503;
  constructor(readonly code: AuthoringErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AuthoringError';
    this.status = code === 'invalid_input' ? 400 : code === 'model_unavailable' ? 503 : 502;
  }
}

export function clipText(value: unknown, maxLen: number, reserveEllipsis = true): string {
  const clean = cleanText(value, maxLen + 1);
  return clean.length <= maxLen ? clean : `${safeSlice(clean, reserveEllipsis ? maxLen - 1 : maxLen).trimEnd()}…`;
}

export function createSimpleEffectLedger(
  runEffect: TeachingDependencies['runEffect'],
  onUsage: (usage: CompletionUsage) => void,
): EffectLedgerPort {
  return {
    async runEffect(req, invoke) {
      const raw = await runEffect({ index: req.index, provider: req.provider, model: req.model, requestDigest: req.requestDigest }, invoke);
      try {
        const parsed = JSON.parse(raw) as { usage?: CompletionUsage };
        if (parsed.usage) onUsage(parsed.usage);
      } catch { /* ignore */ }
      return raw;
    },
  };
}

export function forwardProgress(onProgress?: TeachingDependencies['onProgress']) {
  return onProgress
    ? { onProgress: (p: { phase: 'thinking' | 'reading' | 'checking' | 'replying'; message?: string }) => onProgress(p.phase === 'replying' ? { phase: 'replying', message: p.message ?? '' } : { phase: p.phase }) }
    : undefined;
}

export function mapTeachingErrorToAuthoringError(error: unknown): AuthoringError {
  if (error instanceof AuthoringError) return error;
  if (error instanceof AgentError) {
    const code: AuthoringErrorCode = error.code === 'model_unavailable' ? 'model_unavailable'
      : error.code === 'invalid_input' ? 'invalid_input' : 'model_failed';
    return new AuthoringError(code, error.message, { cause: error });
  }
  if (error instanceof TeachingError && error.code === 'invalid_input') return new AuthoringError('invalid_input', error.message, { cause: error });
  const unavailable = error instanceof TeachingError && (error.code === 'provider_unavailable' || error.code === 'provider_configuration');
  return new AuthoringError(unavailable ? 'model_unavailable' : 'model_failed', error instanceof Error ? error.message : '后台模型生成失败。', { cause: error });
}

export function mapAgentErrorToTeachingError(error: unknown): Error {
  if (error instanceof TeachingError) return error;
  if (error instanceof AgentError) {
    const code = error.code === 'invalid_input' ? 'invalid_input'
      : error.code === 'model_unavailable' ? 'provider_unavailable'
        : error.code === 'timeout' || error.code === 'aborted' ? 'provider_timeout'
          : error.code === 'budget_exceeded' ? 'evidence_limit' : 'provider_response';
    return new TeachingError(code, error.message);
  }
  return error instanceof Error ? error : new TeachingError('provider_response', '模型请求失败。');
}

export function isLocalZeroCostProvider(provider: Pick<TeachingProvider, 'baseUrl' | 'apiKey'>): boolean {
  if (provider.apiKey?.trim()) return false;
  try { return isLocalServiceHost(new URL(provider.baseUrl).hostname); } catch { return false; }
}

export function resolveBackgroundProvider(raw: BackgroundLlmProvider | null | undefined) {
  if (!raw || typeof raw.baseUrl !== 'string' || !raw.baseUrl.trim()) throw new TeachingError('provider_unavailable', '尚未配置可用的后台 AI 模型。');
  const provider: TeachingProvider = {
    baseUrl: raw.baseUrl.trim(), protocol: providerProtocol(raw),
    ...(raw.apiKey ? { apiKey: raw.apiKey } : {}), ...(raw.model ? { model: raw.model } : {}),
    ...(raw.reasoningEffort ? { reasoningEffort: raw.reasoningEffort } : {}),
    ...(raw.capabilities ? { capabilities: raw.capabilities } : {}),
  };
  const endpoint = providerEndpoint(provider), profile = profileFor(provider);
  return { provider, endpoint, profile, reasoningEffort: profile.reasoningEffort };
}

export type BackgroundSkillOptions = {
  readonly provider?: BackgroundLlmProvider | null; readonly requestId?: string; readonly maxTokens?: number;
  readonly timeoutMs?: number; readonly now?: () => Date; readonly transport?: BackgroundLlmTransport; readonly signal?: AbortSignal;
};

const positiveFinite = (n: number | undefined) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined);
const positiveInt = (n: number | undefined) => (n !== undefined && Number.isSafeInteger(Math.trunc(n)) && Math.trunc(n) > 0 ? Math.trunc(n) : undefined);

export async function runBackgroundSkill<TInput, TOutput>(
  skill: StructuredSkillSpec<TInput, TOutput>, input: TInput, options: BackgroundSkillOptions = {},
): Promise<{ readonly output: TOutput; readonly usage: AuthoringUsage }> {
  const { provider } = resolveBackgroundProvider(options.provider);
  const configured = positiveInt(options.maxTokens);
  const timeoutMs = positiveFinite(options.timeoutMs);
  const result = await runStructuredSkill(skill, input, {
    provider,
    ...(configured !== undefined ? { maxTokens: configured } : {}),
    ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.now ? { now: () => options.now!().getTime() } : {}),
  });
  return { output: result.output, usage: result.usage };
}

export async function runAuthoringSkill<TInput, TOutput>(
  skill: StructuredSkillSpec<TInput, TOutput>, input: TInput, options: BackgroundSkillOptions = {},
): Promise<{ readonly output: TOutput; readonly usage: AuthoringUsage }> {
  try { return await runBackgroundSkill(skill, input, options); }
  catch (error) { throw mapTeachingErrorToAuthoringError(error); }
}

export async function invokeBackgroundCompletion(
  rawProvider: BackgroundLlmProvider | null | undefined,
  messages: readonly { readonly role: 'system' | 'user'; readonly content: string }[],
  options: { readonly requestId?: string; readonly requestPrefix: string; readonly maxTokens?: number; readonly timeoutMs?: number; readonly transport?: BackgroundLlmTransport; readonly signal?: AbortSignal },
) {
  const { provider, endpoint, profile, reasoningEffort } = resolveBackgroundProvider(rawProvider);
  const explicitCap = positiveInt(options.maxTokens);
  const maxTokens = resolveModelMaxOutputTokens(provider, { ...(explicitCap !== undefined ? { explicitCap } : {}), messages });
  const timeoutMs = positiveFinite(options.timeoutMs);
  const clientRequestId = options.requestId?.replace(/[^\x21-\x7e]/g, '').slice(0, 512) || `${options.requestPrefix}-${randomUUID()}`;
  const body = JSON.stringify({
    model: profile.model, max_tokens: maxTokens, stream: true, stream_options: { include_usage: true },
    ...(reasoningEffort !== 'default' ? { reasoning_effort: reasoningEffort } : {}), messages,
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
  const u = completion.usage;
  return {
    content, model: profile.model,
    ...(reportedModel ? { reportedModel } : {}),
    ...(u?.prompt_tokens !== undefined ? { inputTokens: u.prompt_tokens } : {}),
    ...(u?.completion_tokens !== undefined ? { outputTokens: u.completion_tokens } : {}),
    ...(u?.cache_read_input_tokens !== undefined ? { cacheReadTokens: u.cache_read_input_tokens } : {}),
    ...(u?.cache_creation_input_tokens !== undefined ? { cacheCreationTokens: u.cache_creation_input_tokens } : {}),
  };
}

export type SettingsUnderstandingTransportOptions<TRecipient = never> = {
  readonly route?: string; readonly timeoutMs?: number; readonly maxTokens?: number; readonly maySend?: TRecipient; readonly transport?: BackgroundLlmTransport;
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
    route: options.route?.trim() || 'settings:active', cost: 0 as const,
    ...(options.maySend !== undefined ? { maySend: options.maySend } : {}),
    async sample({ instructions, input, providerEffectId }) {
      const { provider: resolved } = resolveBackgroundProvider(await loadProvider());
      if (!isLocalZeroCostProvider(resolved)) throw new TeachingError('provider_unavailable', '学习理解通道只接受本机无密钥回环端点。');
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
