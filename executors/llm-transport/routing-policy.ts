import { isRecord } from '@mangekyo/kernel';
import { hasCatalogModel, inferModelCapabilities } from './model-discovery.ts';
import type { ModelTask } from './model-routes.ts';
import type { ProviderProfile, StoredSettings } from './provider-settings.ts';
import {
  LlmTransportError, profileFor, ProviderTransportFailure, RouteCapabilityError,
  teachingProfile, verifyTeachingModel, type TeachingProvider,
} from './provider.ts';
import type { ReasoningDroppedReason } from './provider-stream.ts';

export type RouteRequirement = { readonly vision?: boolean; readonly tools?: boolean };

type TaskRoutingPolicy = {
  readonly defaultEffort?: 'low' | 'medium' | 'high';
  readonly effortCeiling: 'low' | 'medium' | 'high' | 'max';
  readonly requires: RouteRequirement;
};

export const taskRoutingPolicies: Readonly<Record<ModelTask, TaskRoutingPolicy>> = {
  companion: { defaultEffort: 'low', effortCeiling: 'max', requires: { tools: true } },
  preparation: { effortCeiling: 'max', requires: { tools: true } },
  onboarding: { defaultEffort: 'low', effortCeiling: 'high', requires: {} },
  diagnostic: { effortCeiling: 'high', requires: {} },
  assessment: { effortCeiling: 'high', requires: {} },
  authoring: { effortCeiling: 'high', requires: {} },
  vision: { effortCeiling: 'medium', requires: { vision: true } },
  background: { defaultEffort: 'low', effortCeiling: 'low', requires: {} },
  tts: { defaultEffort: 'low', effortCeiling: 'low', requires: {} },
};

const effortOrder = ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

function effortRank(effort: string): number {
  const index = (effortOrder as readonly string[]).indexOf(effort);
  return index < 0 ? effortOrder.length : index;
}

/** Clamp a configured reasoning effort to the policy ceiling; 'default' stays omitted. */
export function capEffortToCeiling(effort: string, ceiling: TaskRoutingPolicy['effortCeiling']): string {
  if (effort === 'default') return effort;
  return effortRank(effort) > effortRank(ceiling) ? ceiling : effort;
}

/** Apply a task policy to a resolved effort string (default tier when unoverridden; ceiling on explicit overrides). */
export function effortForTask(task: ModelTask, configuredEffort: string, explicitOverride = true): string {
  const policy = taskRoutingPolicies[task];
  return capEffortToCeiling(configuredEffort, explicitOverride ? policy.effortCeiling : (policy.defaultEffort ?? policy.effortCeiling));
}

const strongCompactVisionModelPattern = /(^|[/:_.-])(gemini-?(?:2\.[5-9]|[3-9])(?:[.-]\d+)?-?flash|gpt-(?:4\.1|5)[\w.-]*mini|qwen(?:2\.5|3)-?vl|paddleocr-?vl|glm-?ocr|mineru)/i;
const weakVisionModelPattern = /(^|[/:_.-])(flash|mini|nano|lite|haiku|small|tiny|fast|quick|cheap|turbo|instant)(?=$|[/:_.-])/i;

export function isWeakVisionRouteModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  if (!normalized || normalized === 'default') return true;
  return !strongCompactVisionModelPattern.test(model) && weakVisionModelPattern.test(model);
}

type ModelRoute = Pick<TeachingProvider, 'protocol' | 'capabilities'> & { readonly model: string };

export type CapabilityGateResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Judge explicit and known catalog capabilities. A custom OCR alias may have no catalog record. */
export function checkRouteCapability(profile: ModelRoute, requirement: RouteRequirement): CapabilityGateResult {
  const caps = profile.capabilities ?? inferModelCapabilities(profile.model, profile.protocol);
  if (requirement.vision && !caps.supportsVision && (profile.capabilities || hasCatalogModel(profile.model))) {
    return { ok: false, reason: '该模型不支持图像输入。请换用支持视觉的模型，或使用本地识别／手动录入。' };
  }
  if (requirement.tools && !caps.supportsTools) {
    return { ok: false, reason: '该模型不支持工具调用。请在设置中选择支持工具调用的模型。' };
  }
  return { ok: true };
}

type CompletionInput = {
  readonly messages?: readonly unknown[] | undefined;
  readonly tools?: unknown;
  readonly system?: unknown;
  readonly instructions?: unknown;
  readonly responseFormat?: unknown;
};

function estimateWireInputTokens({ messages = [], tools, system, instructions, responseFormat }: CompletionInput): number {
  let imageTokens = 0;
  const sanitized = messages.map(raw => {
    if (!isRecord(raw) || !Array.isArray(raw.content)) return raw;
    return {
      ...raw,
      content: raw.content.map(part => {
        if (!isRecord(part) || (part.type !== 'image_url' && part.type !== 'input_image')) return part;
        const detail = isRecord(part.image_url) ? part.image_url.detail : part.detail;
        imageTokens += detail === 'low' ? 256 : 1_024;
        return { type: part.type };
      }),
    };
  });
  const prompt = [sanitized, tools];
  if (system !== undefined) prompt.push(system);
  if (instructions !== undefined) prompt.push(instructions);
  if (responseFormat !== undefined) prompt.push(responseFormat);
  const text = JSON.stringify(prompt);
  const nonAscii = text.replace(/[\x00-\x7f]/g, '').length;
  return Math.ceil(nonAscii * 1.45 + (text.length - nonAscii) / 3.6) + imageTokens;
}

const minimumCompletionOutputTokens = 256;

/**
 * Derive outbound `max_tokens` from the active model's capabilities (`maxOutputTokens`
 * and `contextWindow` headroom). An explicit ceiling keeps its requested budget for the route check.
 */
export function resolveModelMaxOutputTokens(
  provider: TeachingProvider,
  opts?: CompletionInput & { readonly explicitCap?: number | undefined },
): number {
  const model = provider.model ?? teachingProfile.model;
  const protocol = provider.protocol ?? 'openai';
  const caps = provider.capabilities ?? inferModelCapabilities(model, protocol);
  const authoritative = Boolean(provider.capabilities || hasCatalogModel(model));
  if (opts?.explicitCap !== undefined && Number.isFinite(opts.explicitCap) && opts.explicitCap > 0) {
    const requested = Math.floor(opts.explicitCap);
    return Math.max(minimumCompletionOutputTokens, authoritative ? Math.min(caps.maxOutputTokens, requested) : requested);
  }

  const windowIsOutputLimit = caps.contextWindow > 0 && caps.maxOutputTokens >= caps.contextWindow;
  const defaultLimit = windowIsOutputLimit
    ? Math.max(1, Math.min(65_536, Math.floor(caps.contextWindow / 4)))
    : Math.floor(caps.maxOutputTokens);
  const minimumOutput = windowIsOutputLimit
    ? Math.min(minimumCompletionOutputTokens, defaultLimit)
    : minimumCompletionOutputTokens;
  if (opts && caps.contextWindow > 0) {
    const estimatedInput = estimateWireInputTokens(opts);
    const safetyMargin = windowIsOutputLimit ? Math.ceil(estimatedInput * 0.1) : 0;
    const headroom = caps.contextWindow - estimatedInput - safetyMargin;
    return Math.max(minimumOutput, Math.floor(Math.min(defaultLimit, headroom)));
  }
  return Math.max(minimumOutput, defaultLimit);
}

/** Check the actual outbound prompt after the caller has compacted eligible history.
 *  Keep model-specific tokenization approximate and count images independently of base64 length.
 */
export function checkCompletionRequest(provider: TeachingProvider, body: string): void {
  let wire: unknown;
  try { wire = JSON.parse(body); } catch { return; }
  if (!isRecord(wire)) return;
  const requestInput = wire.messages ?? wire.input;
  const messages = typeof requestInput === 'string' ? [requestInput] : requestInput;
  if (!Array.isArray(messages)) return;
  const model = provider.model ?? teachingProfile.model;
  const profile = { ...provider, model, protocol: provider.protocol ?? 'openai' };
  const caps = provider.capabilities ?? inferModelCapabilities(model, profile.protocol);
  const hasImages = messages.some(message =>
    isRecord(message) && Array.isArray(message.content) && message.content.some(part =>
      isRecord(part) && (part.type === 'image_url' || part.type === 'input_image'),
    ),
  );
  const gate = checkRouteCapability(profile, { vision: hasImages, tools: Array.isArray(wire.tools) && wire.tools.length > 0 });
  if (!gate.ok) throw new RouteCapabilityError(`模型「${model}」。${gate.reason}`);

  const input = estimateWireInputTokens({
    messages,
    tools: wire.tools,
    system: wire.system,
    instructions: wire.instructions,
    responseFormat: wire.response_format ?? (isRecord(wire.text) ? wire.text.format : undefined),
  });
  const requestedOutput = wire.max_completion_tokens ?? wire.max_tokens ?? wire.max_output_tokens;
  // A gateway can advertise the whole window as its output ceiling. Reserve room for both input and output.
  const defaultOutput = caps.maxOutputTokens < caps.contextWindow
    ? caps.maxOutputTokens
    : Math.min(minimumCompletionOutputTokens, Math.ceil(caps.contextWindow / 4));
  const output = typeof requestedOutput === 'number' && requestedOutput > 0 ? requestedOutput : defaultOutput;
  if (input + output > caps.contextWindow) {
    throw new RouteCapabilityError(
      `模型「${model}」的上下文窗口为 ${caps.contextWindow} token，本次输入估算 ${input} token，另需预留 ${output} token 输出。` +
      '请缩短可压缩的对话历史或附件内容，或授权窗口更大的备选模型。',
    );
  }
}

export type FallbackReason = 'timeout' | 'rate_limit' | 'upstream_5xx' | 'capability_mismatch' | 'provider_unavailable' | 'provider_not_authorized';

export type ServedModelAudit = {
  readonly requestedRouteId: string;
  readonly servedRouteId: string;
  readonly requestedModel: string;
  readonly servedModel: string | null;
  readonly reasoningEffort: string;
  readonly reasoningDroppedReason?: ReasoningDroppedReason;
  readonly fallbackHop: number;
  readonly fallbackReason?: FallbackReason;
  readonly skippedUnauthorizedRoutes?: readonly string[];
  readonly deterministicFallback?: string;
};

/** Only typed failures from the capability and transport boundaries can switch routes. */
export function classifyFallbackError(error: unknown): FallbackReason | undefined {
  if (error instanceof RouteCapabilityError) return 'capability_mismatch';
  if (!(error instanceof ProviderTransportFailure)) return undefined;
  if (error.code === 'provider_timeout') return 'timeout';
  const status = error.httpStatus;
  if (status === 429) return 'rate_limit';
  if (status !== undefined && status >= 500 && status < 600) return 'upstream_5xx';
  if (status === undefined || status === 401 || status === 402 || status === 403) return 'provider_unavailable';
  return undefined;
}

export type FallbackCandidate = {
  readonly routeId: string;
  readonly profile: ProviderProfile;
  readonly hop: number;
};

/**
 * Resolve the ordered candidate chain for a task: primary route first, then the
 * learner-authorized `fallbackRoutes[task]` in configuration order (max 2 hops).
 * Candidates failing the capability pre-gate are skipped. Without explicit
 * `fallbackRoutes` the chain contains exactly the primary route, so the caller's
 * failure surfaces unchanged (never a silent switch).
 */
export function resolveRouteChain(
  stored: StoredSettings,
  task: ModelTask,
  requirement?: RouteRequirement,
): { readonly candidates: readonly FallbackCandidate[]; readonly capabilityRejected: readonly { readonly routeId: string; readonly reason: string }[] } {
  const base = taskRoutingPolicies[task].requires;
  const merged = { vision: Boolean(base.vision || requirement?.vision), tools: Boolean(base.tools || requirement?.tools) };
  const primaryId = stored.routes?.[task] ?? stored.activeProviderId;
  const authorized = (stored.fallbackRoutes?.[task] ?? []).filter(id => id !== primaryId).slice(0, 2);
  const orderedIds = [primaryId, ...authorized];
  const candidates: FallbackCandidate[] = [];
  const capabilityRejected: { routeId: string; reason: string }[] = [];
  for (const [hop, routeId] of orderedIds.entries()) {
    const profile = stored.providers.find(p => p.id === routeId);
    if (!profile || !profile.credentialRevision) {
      capabilityRejected.push({ routeId, reason: '模型配置不存在或凭据已失效。请在设置中重新配置或选择已授权模型。' });
      continue;
    }
    const gate = checkRouteCapability(profile, merged);
    if (!gate.ok) {
      capabilityRejected.push({ routeId, reason: gate.reason });
      continue;
    }
    candidates.push({ routeId, profile, hop });
  }
  return { candidates, capabilityRejected };
}

/** Validate a served model against the active profile of the hop that produced it. */
export function auditServedModel(reported: unknown, profile: ProviderProfile): string {
  return verifyTeachingModel(reported, profile.apiKey || undefined, profile.model);
}

export type RouteProviderInvocation<T> = (active: {
  readonly routeId: string;
  readonly profile: ProviderProfile;
  readonly hop: number;
  readonly audit: (reportedModel: string | undefined, dropped?: ReasoningDroppedReason) => ServedModelAudit;
}) => Promise<{ readonly result: T; readonly servedModel?: string }>;

export type RouteFallbackOutcome<T> = {
  readonly result: T;
  readonly audit: ServedModelAudit;
};

/** Invoke the primary and its explicit alternatives in configuration order. */
export async function runWithRouteFallback<T>(
  stored: StoredSettings,
  task: ModelTask,
  invoke: RouteProviderInvocation<T>,
  options?: {
    readonly requirement?: RouteRequirement;
    readonly reasoningEffort?: string;
    readonly signal?: AbortSignal;
    readonly unwrapError?: (error: unknown) => unknown;
    readonly isUnauthorized?: (error: unknown) => error is Error;
  },
): Promise<RouteFallbackOutcome<T>> {
  const chain = resolveRouteChain(stored, task, options?.requirement);
  const primaryId = stored.routes?.[task] ?? stored.activeProviderId;
  const primaryProfile = stored.providers.find(p => p.id === primaryId);
  const requestedModel = primaryProfile ? primaryProfile.model : 'unknown';

  options?.signal?.throwIfAborted();
  if (!chain.candidates.length) {
    const rejected = chain.capabilityRejected[0];
    throw new LlmTransportError(
      'provider_unavailable',
      rejected
        ? `任务「${task}」选用「${primaryProfile?.model ?? primaryId}」。${rejected.reason}`
        : `任务「${task}」缺少模型配置。请在设置中配置模型。`,
    );
  }

  let lastError: unknown;
  let firstDenial: Error | undefined;
  const skippedUnauthorizedRoutes: string[] = [];
  let lastReason: FallbackReason = chain.candidates[0]?.hop === 0 ? 'provider_unavailable' : 'capability_mismatch';
  for (const candidate of chain.candidates) {
    options?.signal?.throwIfAborted();
    const explicitEffort = options?.reasoningEffort ?? stored.routeEfforts?.[task];
    const effort = effortForTask(task, explicitEffort ?? candidate.profile.reasoningEffort, explicitEffort !== undefined);
    const resolvedProfile = profileFor({ ...candidate.profile, reasoningEffort: effort });
    const audit = (reported: string | undefined, dropped?: ReasoningDroppedReason): ServedModelAudit => ({
      requestedRouteId: primaryId,
      servedRouteId: candidate.routeId,
      requestedModel,
      servedModel: reported === undefined ? null : auditServedModel(reported, candidate.profile),
      reasoningEffort: resolvedProfile.reasoningEffort,
      ...(dropped ?? resolvedProfile.reasoningDroppedReason
        ? { reasoningDroppedReason: dropped ?? resolvedProfile.reasoningDroppedReason }
        : {}),
      fallbackHop: candidate.hop,
      ...(candidate.hop ? { fallbackReason: lastReason } : {}),
      ...(skippedUnauthorizedRoutes.length ? { skippedUnauthorizedRoutes: [...skippedUnauthorizedRoutes] } : {}),
    });
    try {
      const { result, servedModel } = await invoke({ ...candidate, audit });
      return { result, audit: audit(servedModel) };
    } catch (error) {
      options?.signal?.throwIfAborted();
      const failure = options?.unwrapError ? options.unwrapError(error) : error;
      if (options?.isUnauthorized?.(failure)) {
        firstDenial ??= failure;
        skippedUnauthorizedRoutes.push(candidate.routeId);
        if (candidate.hop === 0) lastReason = 'provider_not_authorized';
        continue;
      }
      const reason = classifyFallbackError(failure);
      if (reason === undefined) throw error;
      lastError = error;
      lastReason = reason;
    }
  }
  throw lastError ?? firstDenial ?? new LlmTransportError('provider_unavailable', '模型服务暂不可用。');
}

/** Rehydrate an audit from persisted metadata; returns undefined on shape mismatch. */
export function auditFromLedgerMeta(value: unknown): ServedModelAudit | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.requestedRouteId !== 'string' || typeof value.servedRouteId !== 'string' ||
      typeof value.requestedModel !== 'string' || (value.servedModel !== null && typeof value.servedModel !== 'string') ||
      typeof value.fallbackHop !== 'number' || !Number.isSafeInteger(value.fallbackHop)) {
    return undefined;
  }
  return {
    requestedRouteId: value.requestedRouteId,
    servedRouteId: value.servedRouteId,
    requestedModel: value.requestedModel,
    servedModel: value.servedModel,
    reasoningEffort: typeof value.reasoningEffort === 'string' ? value.reasoningEffort : 'default',
    fallbackHop: value.fallbackHop,
    ...(typeof value.fallbackReason === 'string' ? { fallbackReason: value.fallbackReason as FallbackReason } : {}),
    ...(Array.isArray(value.skippedUnauthorizedRoutes) && value.skippedUnauthorizedRoutes.every(id => typeof id === 'string')
      ? { skippedUnauthorizedRoutes: value.skippedUnauthorizedRoutes as string[] } : {}),
    ...(typeof value.deterministicFallback === 'string' ? { deterministicFallback: value.deterministicFallback } : {}),
  };
}
