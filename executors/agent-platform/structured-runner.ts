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

export type StructuredRunOptions = {
  readonly provider: TeachingProvider; readonly requestId?: string; readonly timeoutMs?: number;
  readonly ttftMs?: number; readonly idleMs?: number; readonly maxTokens?: number; readonly temperature?: number;
  readonly transport?: CompletionTransport; readonly fetch?: typeof fetch; readonly maxRetries?: number; readonly effectLedger?: EffectLedgerPort;
  readonly signal?: AbortSignal; readonly stream?: boolean; readonly now?: () => number;
};

export type StructuredRunResult<TOutput> = {
  readonly output: TOutput; readonly rawText: string; readonly truncated: boolean; readonly salvaged: boolean; readonly usage: AgentUsage;
};

function defaultRepairPrompt(rawText: string, reason: string): string {
  const snippet = safeSlice(rawText, 12_000);
  return [
    `Previous JSON failed validation (${reason}).`,
    'Return one valid, complete JSON object without Markdown fences or commentary.',
    snippet.trim() ? `Previous output:\n${snippet}` : 'The previous output was empty. Generate a complete JSON object.',
  ].join('\n\n');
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
  const maxEmptyRetries = skill.retryOnEmpty ?? 0, stream = options.stream ?? true, temperature = options.temperature ?? skill.temperature;
  const usage = new UsageAggregator(profile.model, startedAtMs), initialMessages = skill.buildPrompt(input);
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
      let parsed = await sendPayload(nativeSchemaActive, suffix);
      if (parsed.rejectedHttpStatus === 400 && nativeSchemaActive) {
        nativeSchemaActive = false;
        parsed = await sendPayload(false, `${suffix}-noschema`);
      }
      if (parsed.rejectedHttpStatus !== undefined) checkProviderOutcome(parsed);
      usage.add({ model: parsed.model, ...(parsed.usage ? { usage: parsed.usage } : {}) });
      const text = parsed.toolArguments ?? (parsed.content ? publicAssistantContent(parsed.content) : '');
      return { text, truncated: parsed.truncated };
    } catch (error) {
      throw mapTransportErrorToAgentError(error);
    }
  };

  let emptyRetries = 0, currentMaxTokens = explicitMax === undefined ? undefined : initialMaxTokens;
  const remainingMs = () => (options.timeoutMs !== undefined ? options.timeoutMs - (now() - startedAtMs) : Infinity);

  let attempt = await invokeOnce(initialMessages, currentMaxTokens, 'init', options.timeoutMs);
  while (!attempt.text.trim() && emptyRetries < maxEmptyRetries && remainingMs() >= minRetryBudgetMs) {
    emptyRetries += 1;
    const retryBase = currentMaxTokens ?? initialMaxTokens;
    if (attempt.truncated && skill.retryOnTruncated && retryBase < maxRetryTokens) {
      currentMaxTokens = Math.min(maxRetryTokens, retryBase * 2);
    }
    attempt = await invokeOnce(initialMessages, currentMaxTokens, `empty-${emptyRetries}`, remainingMs());
  }
  if (!attempt.text.trim()) {
    if (!attempt.truncated) throw new EmptyStructuredResponseError(skill.id);
    throw new AgentError('model_failed', `Empty model response for ${skill.id}.`);
  }

  const tryExtractAndParse = (text: string, phase: 'initial' | 'repair'): TOutput => {
    const obj = skill.extractObject?.(text, input) ?? extractJsonObject(text);
    if (!obj) throw new AgentError('model_failed', `Invalid JSON object for ${skill.id}.`);
    return skill.parse(obj, text, input, phase);
  };
  const trySalvage = (primaryText: string, fallbackText?: string): StructuredRunResult<TOutput> | null => {
    const salvagedObj = skill.salvageTruncated?.(primaryText, input) ?? (fallbackText ? skill.salvageTruncated?.(fallbackText, input) : null);
    return salvagedObj ? { output: skill.parse(salvagedObj, primaryText, input), rawText: primaryText, truncated: true, salvaged: true, usage: usage.finish(now()) } : null;
  };
  const finishOk = (text: string, truncated: boolean, phase: 'initial' | 'repair' = 'initial'): StructuredRunResult<TOutput> => ({
    output: tryExtractAndParse(text, phase), rawText: text, truncated, salvaged: false, usage: usage.finish(now()),
  });

  const orSalvage = (err: unknown, primaryText: string, fallbackText?: string): StructuredRunResult<TOutput> => {
    const salvaged = trySalvage(primaryText, fallbackText);
    if (salvaged) return salvaged;
    throw err;
  };
  const retryBase = currentMaxTokens ?? initialMaxTokens;
  if (attempt.truncated && skill.retryOnTruncated && retryBase < maxRetryTokens && remainingMs() >= minRetryBudgetMs) {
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
    if (autoRepairRounds <= 0) throw parseErr;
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

export type DualBlindSolveInput<TDraft, TAnswer> = {
  readonly draft: TDraft;
  readonly solvers: readonly [StructuredSkillSpec<TDraft, TAnswer>, StructuredSkillSpec<TDraft, TAnswer>];
  readonly equivalent: (left: TAnswer, right: TAnswer) => boolean;
  readonly allowUnavailableSolver?: boolean;
};
export type DualBlindSolveResult<TAnswer> = { readonly solverAnswers: readonly TAnswer[]; readonly agreed: boolean; readonly usage: AgentUsage };

export async function runDualBlindSolve<TDraft, TAnswer>(
  input: DualBlindSolveInput<TDraft, TAnswer>, options: StructuredRunOptions,
): Promise<DualBlindSolveResult<TAnswer>> {
  const now = options.now ?? (() => Date.now()), usage = new UsageAggregator(profileFor(options.provider).model, now());
  const settled = await Promise.allSettled(
    input.solvers.map((solver, idx) =>
      runStructuredSkill(solver, input.draft, { ...options, requestId: options.requestId ? `${options.requestId}-solve-${idx + 1}` : `${solver.id}-${idx + 1}` }),
    ),
  );
  const solverAnswers: TAnswer[] = [];
  for (const item of settled) {
    if (item.status === 'rejected') {
      if (!input.allowUnavailableSolver && item.reason instanceof AgentError && item.reason.code === 'model_unavailable') {
        throw item.reason;
      }
      continue;
    }
    solverAnswers.push(item.value.output);
    usage.addRaw(item.value.usage);
  }
  return { solverAnswers, agreed: solverAnswers.length === 2 && input.equivalent(solverAnswers[0]!, solverAnswers[1]!), usage: usage.finish(now()) };
}
