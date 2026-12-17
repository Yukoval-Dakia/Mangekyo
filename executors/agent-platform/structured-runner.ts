import type { ResponseFormatSpec } from '@mangekyo/contracts/agent-harness';
import {
  capEffortToCeiling, checkProviderOutcome, profileFor, providerEndpoint, providerProtocol,
  publicAssistantContent, resolveModelMaxOutputTokens, type CompletionTransport, type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
import type { AgentTurnMessage, EffectLedgerPort } from './agent-runner.ts';
import { assembleCompletionRequest, runTextCompletion } from './completion-request.ts';
import { extractJsonObject } from './json-repair.ts';
import {
  AgentError, definedProps, EmptyStructuredResponseError, mapTransportErrorToAgentError,
  normalizeRequestId, safeSlice, sha256Hex, UsageAggregator, type AgentUsage,
} from './sanitize-kit.ts';

export type StructuredJsonSchema = Readonly<{ name: string; description?: string; schema: Record<string, unknown>; strict?: boolean }>;

export type StructuredSkillSpec<TInput, TOutput> = {
  readonly id: string;
  readonly mode?: 'foreground' | 'background' | 'background_light' | 'background_deep';
  readonly cacheTtl?: '5m' | '1h';
  readonly maxTokens?: number; readonly maxRetryTokens?: number; readonly temperature?: number;
  readonly retryOnEmpty?: number; readonly retryOnTruncated?: boolean; readonly autoRepairRounds?: number;
  readonly minRetryBudgetMs?: number;
  readonly jsonSchema?: StructuredJsonSchema;
  readonly responseFormat?: ResponseFormatSpec;
  readonly buildPrompt: (input: TInput) => readonly AgentTurnMessage[];
  readonly extractObject?: (rawText: string, input: TInput) => Record<string, unknown> | undefined;
  readonly parse: (extracted: Record<string, unknown>, rawText: string, input: TInput, phase?: 'initial' | 'repair') => TOutput;
  readonly repairPrompt?: (rawText: string, reason: string, input: TInput) => string;
  readonly salvageTruncated?: (rawText: string, input: TInput) => Record<string, unknown> | null;
};

export type StructuredReceipt = {
  readonly phase: 'initial' | 'empty' | 'truncated' | 'repair';
  readonly usage: AgentUsage;
};

export type StructuredRunOptions = {
  readonly provider: TeachingProvider; readonly requestId?: string; readonly timeoutMs?: number;
  readonly ttftMs?: number; readonly idleMs?: number; readonly maxTokens?: number; readonly temperature?: number;
  readonly transport?: CompletionTransport; readonly fetch?: typeof fetch; readonly maxRetries?: number; readonly effectLedger?: EffectLedgerPort;
  readonly signal?: AbortSignal; readonly stream?: boolean; readonly now?: () => number;
  /** Shared by stages of one action. A new stage does not reset its retry allowance. */
  readonly claimRecovery?: () => boolean;
  /** Successful model responses only, including responses rejected by a later parser. */
  readonly onReceipt?: (receipt: StructuredReceipt) => void;
};

export type StructuredRunResult<TOutput> = {
  readonly output: TOutput; readonly rawText: string; readonly truncated: boolean; readonly salvaged: boolean; readonly usage: AgentUsage;
};

export function defaultRepairPrompt(rawText: string, reason: string): string {
  const snippet = safeSlice(rawText, 12_000);
  return [
    `Previous JSON failed validation (${reason}).`,
    'Return one valid, complete JSON object without Markdown fences or commentary.',
    snippet.trim() ? `Previous output:\n${snippet}` : 'The previous output was empty. Generate a complete JSON object.',
  ].join('\n\n');
}

export type StructuredOutput<I, O> = Pick<StructuredSkillSpec<I, O>, 'id' | 'extractObject' | 'parse' | 'repairPrompt'>;

export function parseStructuredOutput<I, O>(
  skill: StructuredOutput<I, O>, text: string, input: I, phase: 'initial' | 'repair',
): O {
  const obj = skill.extractObject?.(text, input) ?? extractJsonObject(text);
  if (!obj) throw new AgentError('model_failed', `Invalid JSON object for ${skill.id}.`);
  return skill.parse(obj, text, input, phase);
}

export async function runStructuredSkill<TInput, TOutput>(
  skill: StructuredSkillSpec<TInput, TOutput>, input: TInput, options: StructuredRunOptions,
): Promise<StructuredRunResult<TOutput>> {
  const now = options.now ?? (() => Date.now()), startedAtMs = now();
  const profile = profileFor(options.provider), protocol = providerProtocol(options.provider), endpoint = providerEndpoint(options.provider);
  const lane = skill.mode === 'background' || skill.mode === 'background_light' ? 'background_light' : skill.mode;
  const reasoningEffort = lane === 'background_light' ? capEffortToCeiling(profile.reasoningEffort, 'low')
    : lane === 'background_deep' ? capEffortToCeiling(profile.reasoningEffort, 'high') : profile.reasoningEffort;

  const baseRequestId = normalizeRequestId(options.requestId, skill.id);
  const explicitMax = options.maxTokens ?? skill.maxTokens;
  const initialMaxTokens = resolveModelMaxOutputTokens(options.provider, explicitMax !== undefined ? { explicitCap: explicitMax } : undefined);
  const maxRetryTokens = resolveModelMaxOutputTokens(
    options.provider,
    skill.maxRetryTokens !== undefined ? { explicitCap: skill.maxRetryTokens } : explicitMax !== undefined ? { explicitCap: initialMaxTokens * 2 } : undefined,
  );
  const minRetryBudgetMs = skill.minRetryBudgetMs ?? 20_000, autoRepairRounds = skill.autoRepairRounds ?? 1;
  const retryEmpty = (skill.retryOnEmpty ?? 0) > 0, stream = options.stream ?? true, temperature = options.temperature ?? skill.temperature;
  const usage = new UsageAggregator(profile.model, startedAtMs), initialMessages = skill.buildPrompt(input);
  let recovered = false;
  const claimRecovery = () => {
    if (recovered || options.claimRecovery?.() === false) return false;
    recovered = true;
    return true;
  };
  let nativeSchemaActive = Boolean(skill.jsonSchema || skill.responseFormat), stepCounter = 0;

  const invokeOnce = async (
    messages: readonly AgentTurnMessage[], maxTokens: number | undefined, suffix: string, remainingBudgetMs?: number,
  ) => {
    const wire = messages.map(m => (m.role === 'system' ? { role: 'system', content: m.content, ...(m.cache ? { cache: m.cache } : {}) } : m));
    const useAnthropicTool = nativeSchemaActive && protocol === 'anthropic' && Boolean(skill.jsonSchema);
    const openAiFormat: ResponseFormatSpec | undefined = nativeSchemaActive && protocol === 'openai'
      ? skill.responseFormat ?? (skill.jsonSchema ? {
          type: 'json_schema',
          json_schema: {
            name: skill.jsonSchema.name, schema: skill.jsonSchema.schema, strict: skill.jsonSchema.strict ?? true,
            ...definedProps({ description: skill.jsonSchema.description }),
          },
        } : undefined)
      : undefined;

    const sendPayload = async (withSchema: boolean, tag: string) => {
      const idx = stepCounter++, anthropicForced = withSchema && useAnthropicTool && skill.jsonSchema;
      const body = assembleCompletionRequest({
        provider: options.provider, stream, messages: wire,
        ...(maxTokens !== undefined ? { explicitMaxTokens: maxTokens } : {}),
        ...(temperature !== undefined ? { temperature } : {}), reasoningEffort,
        ...(skill.cacheTtl ? { cacheTtl: skill.cacheTtl } : {}),
        ...(withSchema && openAiFormat ? { responseFormat: openAiFormat } : {}),
        ...(anthropicForced ? {
          tools: [{ type: 'function', function: {
            name: anthropicForced.name, description: anthropicForced.description ?? `Return structured ${anthropicForced.name} JSON`,
            parameters: anthropicForced.schema,
          } }],
          toolChoice: { type: 'function', function: { name: anthropicForced.name } },
        } : {}),
      });
      const ttftMs = options.ttftMs ?? (remainingBudgetMs ?? options.timeoutMs);
      const idleMs = options.idleMs ?? (remainingBudgetMs ?? options.timeoutMs);
      return runTextCompletion({
        provider: options.provider, body, requestId: `${baseRequestId}-${tag}`,
        hooks: {
          allowTools: Boolean(anthropicForced),
          ...definedProps({ ttftMs, idleMs, fetch: options.fetch, maxRetries: options.maxRetries }),
        },
        ...(options.transport ? { transport: options.transport } : {}),
        ...(options.signal ? { signal: options.signal } : {}), subject: skill.id,
        ...(options.effectLedger ? {
          effect: {
            ledger: options.effectLedger, index: idx,
            requestDigest: sha256Hex(JSON.stringify({ endpoint, body })),
          },
        } : {}),
      });
    };

    try {
      const sentAt = options.onReceipt ? now() : undefined;
      let parsed = await sendPayload(nativeSchemaActive, suffix);
      if (parsed.rejectedHttpStatus === 400 && nativeSchemaActive) {
        nativeSchemaActive = false;
        parsed = await sendPayload(false, `${suffix}-noschema`);
      }
      if (parsed.rejectedHttpStatus !== undefined) checkProviderOutcome(parsed);
      usage.add({ model: parsed.model, ...(parsed.usage ? { usage: parsed.usage } : {}) });
      if (options.onReceipt) {
        const one = new UsageAggregator(profile.model, sentAt);
        one.add({ model: parsed.model, ...(parsed.usage ? { usage: parsed.usage } : {}) });
        const phase = suffix === 'init' ? 'initial' : suffix === 'repair' ? 'repair' : suffix === 'trunc-retry' ? 'truncated' : 'empty';
        options.onReceipt({ phase, usage: one.finish(now()) });
      }
      const text = parsed.toolArguments ?? (parsed.content ? publicAssistantContent(parsed.content) : '');
      return { text, truncated: parsed.truncated };
    } catch (error) {
      throw mapTransportErrorToAgentError(error);
    }
  };

  let currentMaxTokens = explicitMax === undefined ? undefined : initialMaxTokens;
  const remainingMs = () => (options.timeoutMs !== undefined ? options.timeoutMs - (now() - startedAtMs) : Infinity);

  let attempt = await invokeOnce(initialMessages, currentMaxTokens, 'init', options.timeoutMs);
  if (!attempt.text.trim() && retryEmpty && remainingMs() >= minRetryBudgetMs && claimRecovery()) {
    const retryBase = currentMaxTokens ?? initialMaxTokens;
    if (attempt.truncated && skill.retryOnTruncated && retryBase < maxRetryTokens) {
      currentMaxTokens = Math.min(maxRetryTokens, retryBase * 2);
    }
    attempt = await invokeOnce(initialMessages, currentMaxTokens, 'empty-1', remainingMs());
  }
  if (!attempt.text.trim()) {
    if (!attempt.truncated) throw new EmptyStructuredResponseError(skill.id);
    throw new AgentError('model_failed', `Empty model response for ${skill.id}.`);
  }

  const trySalvage = (primaryText: string, fallbackText?: string): StructuredRunResult<TOutput> | null => {
    const salvagedObj = skill.salvageTruncated?.(primaryText, input) ?? (fallbackText ? skill.salvageTruncated?.(fallbackText, input) : null);
    return salvagedObj ? { output: skill.parse(salvagedObj, primaryText, input), rawText: primaryText, truncated: true, salvaged: true, usage: usage.finish(now()) } : null;
  };
  const finishOk = (text: string, truncated: boolean, phase: 'initial' | 'repair' = 'initial'): StructuredRunResult<TOutput> => ({
    output: parseStructuredOutput(skill, text, input, phase), rawText: text, truncated, salvaged: false, usage: usage.finish(now()),
  });

  const orSalvage = (err: unknown, primaryText: string, fallbackText?: string): StructuredRunResult<TOutput> => {
    const salvaged = trySalvage(primaryText, fallbackText);
    if (salvaged) return salvaged;
    throw err;
  };
  const retryBase = currentMaxTokens ?? initialMaxTokens;
  if (attempt.truncated && skill.retryOnTruncated && retryBase < maxRetryTokens &&
      remainingMs() >= minRetryBudgetMs && claimRecovery()) {
    try {
      const retryAttempt = await invokeOnce(initialMessages, Math.min(maxRetryTokens, retryBase * 2), 'trunc-retry', remainingMs());
      if (retryAttempt.text.trim()) {
        try { return finishOk(retryAttempt.text, retryAttempt.truncated); } catch (retryErr) {
          return orSalvage(retryErr, retryAttempt.text, attempt.text);
        }
      }
    } catch (error) {
      return orSalvage(error, attempt.text);
    }
  }

  try {
    return finishOk(attempt.text, attempt.truncated);
  } catch (parseErr) {
    if (attempt.truncated) return orSalvage(parseErr, attempt.text);
    if (autoRepairRounds <= 0 || !claimRecovery()) throw parseErr;
    const reason = parseErr instanceof Error ? parseErr.message : 'Invalid JSON';
    const repairMsg = skill.repairPrompt ? skill.repairPrompt(attempt.text, reason, input) : defaultRepairPrompt(attempt.text, reason);
    const repaired = await invokeOnce(
      [...initialMessages, { role: 'assistant', content: safeSlice(attempt.text, 12_000) }, { role: 'user', content: repairMsg }],
      currentMaxTokens, 'repair', remainingMs(),
    );
    if (repaired.truncated || !repaired.text.trim()) throw parseErr;
    return finishOk(repaired.text, false, 'repair');
  }
}

/** Run two isolated stages without passing answers or history between them. Keep partial evidence on failure. */
export async function runDualBlindSolve<T>(solve: (slot: 0 | 1) => Promise<T>): Promise<T[]> {
  const results = await Promise.allSettled([solve(0), solve(1)]);
  return results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
}
