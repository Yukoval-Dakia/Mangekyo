import { createHash, randomUUID } from 'node:crypto';
import type { ResponseFormatSpec } from '@mangekyo/contracts/agent-harness';
import {
  checkProviderOutcome, invokeWatchedCompletion, profileFor, providerEndpoint, providerProtocol,
  publicAssistantContent, resolveModelMaxOutputTokens,
  type Completion, type CompletionTransport, type ProviderHooks, type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
import type { AgentTurnMessage, EffectLedgerPort } from './agent-runner.ts';
import { extractJsonObject } from './json-repair.ts';
import { AgentError, EmptyStructuredResponseError, mapTransportErrorToAgentError, safeSlice, UsageAggregator, type AgentUsage } from './sanitize-kit.ts';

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
  readonly parse: (extracted: Record<string, unknown>, rawText: string, input: TInput) => TOutput;
  readonly repairPrompt?: (rawText: string, reason: string, input: TInput) => string;
  readonly salvageTruncated?: (rawText: string, input: TInput) => Record<string, unknown> | null;
};

export type StructuredRunOptions = {
  readonly provider: TeachingProvider; readonly requestId?: string; readonly timeoutMs?: number;
  readonly ttftMs?: number; readonly idleMs?: number; readonly maxTokens?: number; readonly temperature?: number;
  readonly transport?: CompletionTransport; readonly effectLedger?: EffectLedgerPort;
  readonly signal?: AbortSignal; readonly stream?: boolean; readonly now?: () => number;
};

export type StructuredRunResult<TOutput> = {
  readonly output: TOutput; readonly rawText: string; readonly truncated: boolean; readonly salvaged: boolean; readonly usage: AgentUsage;
};

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const cappedBackgroundEffort = (effort: string) => (effort === 'default' || effort === 'low' ? effort : 'low');
export const capEffortToHigh = (effort: string) => (effort === 'xhigh' || effort === 'max' ? 'high' : effort);

function defaultRepairPrompt(rawText: string, reason: string): string {
  const snippet = safeSlice(rawText, 12_000);
  return [
    `上一次输出未能通过 JSON 校验（原因：${reason}）。`,
    '请仅返回一个完整、语法完全合法的 JSON 对象（不要输出 Markdown 围栏或多余说明）。',
    snippet.trim() ? `上次输出供修复参考：\n${snippet}` : '上次输出为空，请直接重新生成完整 JSON。',
  ].join('\n\n');
}

export async function runStructuredSkill<TInput, TOutput>(
  skill: StructuredSkillSpec<TInput, TOutput>, input: TInput, options: StructuredRunOptions,
): Promise<StructuredRunResult<TOutput>> {
  const now = options.now ?? (() => Date.now()), startedAtMs = now();
  const profile = profileFor(options.provider), protocol = providerProtocol(options.provider), endpoint = providerEndpoint(options.provider);
  const lane = skill.mode === 'background' || skill.mode === 'background_light' ? 'background_light' : skill.mode;
  const reasoningEffort = lane === 'background_light' ? cappedBackgroundEffort(profile.reasoningEffort)
    : lane === 'background_deep' ? capEffortToHigh(profile.reasoningEffort) : profile.reasoningEffort;

  const baseRequestId = (options.requestId ?? `${skill.id}-${randomUUID()}`).replace(/[^\x21-\x7e]/g, '').slice(0, 480) || `${skill.id}-${randomUUID()}`;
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

  const invokeOnce = async (messages: readonly AgentTurnMessage[], maxTokens: number, suffix: string, remainingBudgetMs?: number) => {
    const wire = messages.map(m => (m.role === 'system' ? { role: 'system', content: m.content, ...(m.cache ? { cache: m.cache } : {}) } : m));
    const useAnthropicTool = nativeSchemaActive && protocol === 'anthropic' && Boolean(skill.jsonSchema);
    const openAiFormat: ResponseFormatSpec | undefined = nativeSchemaActive && protocol === 'openai'
      ? skill.responseFormat ?? (skill.jsonSchema ? {
          type: 'json_schema',
          json_schema: {
            name: skill.jsonSchema.name, schema: skill.jsonSchema.schema, strict: skill.jsonSchema.strict ?? true,
            ...(skill.jsonSchema.description ? { description: skill.jsonSchema.description } : {}),
          },
        } : undefined)
      : undefined;

    const sendPayload = async (withSchema: boolean, tag: string) => {
      const idx = stepCounter++, anthropicForced = withSchema && useAnthropicTool && skill.jsonSchema;
      const body = JSON.stringify({
        model: profile.model, stream, messages: wire,
        max_tokens: resolveModelMaxOutputTokens(options.provider, { explicitCap: maxTokens, messages: wire }),
        ...(stream && protocol === 'openai' ? { stream_options: { include_usage: true } } : {}),
        ...(temperature !== undefined ? { temperature } : {}),
        ...(reasoningEffort !== 'default' ? { reasoning_effort: reasoningEffort } : {}),
        ...(skill.cacheTtl ? { cache_ttl: skill.cacheTtl } : {}),
        ...(withSchema && openAiFormat ? { response_format: openAiFormat } : {}),
        ...(anthropicForced ? {
          tools: [{ type: 'function', function: { name: anthropicForced.name, description: anthropicForced.description ?? `Return structured ${anthropicForced.name} JSON`, parameters: anthropicForced.schema } }],
          tool_choice: { type: 'function', function: { name: anthropicForced.name } },
        } : {}),
      });
      const ttftMs = options.ttftMs ?? (remainingBudgetMs ?? options.timeoutMs);
      const idleMs = options.idleMs ?? (remainingBudgetMs ?? options.timeoutMs);
      const runCall = async (clientRequestId: string): Promise<string> => {
        const hooks: ProviderHooks = { allowTools: Boolean(anthropicForced), ...(ttftMs !== undefined ? { ttftMs } : {}), ...(idleMs !== undefined ? { idleMs } : {}) };
        const raw = await invokeWatchedCompletion(endpoint, body, options.provider, clientRequestId, hooks, options.transport, options.signal, skill.id);
        if ('rejectedHttpStatus' in raw) return JSON.stringify(raw);
        const completion = raw as Completion;
        const toolArgs = 'toolCalls' in completion && completion.toolCalls?.[0]?.function.arguments;
        const content = typeof toolArgs === 'string' && toolArgs.trim() ? toolArgs
          : 'content' in completion && typeof completion.content === 'string' ? publicAssistantContent(completion.content) : '';
        return JSON.stringify({
          truncated: 'truncated' in completion && completion.truncated === true, content,
          ...(completion.model !== undefined ? { model: completion.model } : {}),
          ...(completion.usage ? { usage: completion.usage } : {}),
        });
      };
      const rawJson = options.effectLedger
        ? await options.effectLedger.runEffect({ index: idx, provider: endpoint, model: profile.model, requestDigest: hash(JSON.stringify({ endpoint, body })) }, runCall)
        : await runCall(`${baseRequestId}-${tag}`);
      return JSON.parse(rawJson) as {
        rejectedHttpStatus?: number; rejectedReason?: string; truncated?: boolean; content?: string; model?: unknown; usage?: Completion['usage'];
      };
    };

    try {
      let parsed = await sendPayload(nativeSchemaActive, suffix);
      if (parsed.rejectedHttpStatus === 400 && nativeSchemaActive) {
        nativeSchemaActive = false;
        parsed = await sendPayload(false, `${suffix}-noschema`);
      }
      if (parsed.rejectedHttpStatus !== undefined) checkProviderOutcome(parsed);
      usage.add({ model: parsed.model, ...(parsed.usage ? { usage: parsed.usage } : {}) });
      return { text: parsed.content ?? '', truncated: parsed.truncated === true };
    } catch (error) {
      throw mapTransportErrorToAgentError(error);
    }
  };

  let emptyRetries = 0, currentMaxTokens = initialMaxTokens;
  const remainingMs = () => (options.timeoutMs !== undefined ? options.timeoutMs - (now() - startedAtMs) : Infinity);

  let attempt = await invokeOnce(initialMessages, currentMaxTokens, 'init', options.timeoutMs);
  while (!attempt.text.trim() && emptyRetries < maxEmptyRetries && remainingMs() >= minRetryBudgetMs) {
    emptyRetries += 1;
    if (attempt.truncated && skill.retryOnTruncated && currentMaxTokens < maxRetryTokens) {
      currentMaxTokens = Math.min(maxRetryTokens, currentMaxTokens * 2);
    }
    attempt = await invokeOnce(initialMessages, currentMaxTokens, `empty-${emptyRetries}`, remainingMs());
  }
  if (!attempt.text.trim()) {
    if (!attempt.truncated) throw new EmptyStructuredResponseError(skill.id);
    throw new AgentError('model_failed', `模型（${skill.id}）返回了空响应。`);
  }

  const tryExtractAndParse = (text: string): TOutput => {
    const obj = extractJsonObject(text);
    if (!obj) throw new AgentError('model_failed', `模型（${skill.id}）输出不是合法 JSON 对象。`);
    return skill.parse(obj, text, input);
  };
  const trySalvage = (primaryText: string, fallbackText?: string): StructuredRunResult<TOutput> | null => {
    const salvagedObj = skill.salvageTruncated?.(primaryText, input) ?? (fallbackText ? skill.salvageTruncated?.(fallbackText, input) : null);
    return salvagedObj ? { output: skill.parse(salvagedObj, primaryText, input), rawText: primaryText, truncated: true, salvaged: true, usage: usage.finish(now()) } : null;
  };
  const finishOk = (text: string, truncated: boolean): StructuredRunResult<TOutput> => ({
    output: tryExtractAndParse(text), rawText: text, truncated, salvaged: false, usage: usage.finish(now()),
  });

  if (attempt.truncated && skill.retryOnTruncated && currentMaxTokens < maxRetryTokens && remainingMs() >= minRetryBudgetMs) {
    try {
      const retryAttempt = await invokeOnce(initialMessages, Math.min(maxRetryTokens, currentMaxTokens * 2), 'trunc-retry', remainingMs());
      if (retryAttempt.text.trim()) {
        try { return finishOk(retryAttempt.text, retryAttempt.truncated); } catch (retryErr) {
          const salvaged = trySalvage(retryAttempt.text, attempt.text);
          if (salvaged) return salvaged;
          throw retryErr;
        }
      }
    } catch (error) {
      const salvaged = trySalvage(attempt.text);
      if (salvaged) return salvaged;
      throw error;
    }
  }

  try {
    return finishOk(attempt.text, attempt.truncated);
  } catch (parseErr) {
    if (attempt.truncated) {
      const salvaged = trySalvage(attempt.text);
      if (salvaged) return salvaged;
      throw parseErr;
    }
    if (autoRepairRounds <= 0) throw parseErr;
    const reason = parseErr instanceof Error ? parseErr.message : 'JSON 校验失败';
    const repairMsg = skill.repairPrompt ? skill.repairPrompt(attempt.text, reason, input) : defaultRepairPrompt(attempt.text, reason);
    const repaired = await invokeOnce(
      [...initialMessages, { role: 'assistant', content: safeSlice(attempt.text, 12_000) }, { role: 'user', content: repairMsg }],
      currentMaxTokens, 'repair', remainingMs(),
    );
    if (repaired.truncated || !repaired.text.trim()) throw parseErr;
    return finishOk(repaired.text, false);
  }
}

export type DualBlindSolveInput<TDraft, TAnswer> = {
  readonly draft: TDraft;
  readonly solvers: readonly [StructuredSkillSpec<TDraft, TAnswer>, StructuredSkillSpec<TDraft, TAnswer>];
  readonly equivalent: (left: TAnswer, right: TAnswer) => boolean;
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
      if (item.reason instanceof AgentError && item.reason.code === 'model_unavailable') throw item.reason;
      continue;
    }
    solverAnswers.push(item.value.output);
    usage.addRaw(item.value.usage);
  }
  return { solverAnswers, agreed: solverAnswers.length === 2 && input.equivalent(solverAnswers[0]!, solverAnswers[1]!), usage: usage.finish(now()) };
}
