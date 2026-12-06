import { createHash, randomUUID } from 'node:crypto';
import {
  checkProviderOutcome,
  invokeWatchedCompletion,
  profileFor,
  providerEndpoint,
  providerProtocol,
  publicAssistantContent,
  resolveModelMaxOutputTokens,
  type Completion,
  type CompletionTransport,
  type ProviderHooks,
  type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
import type { AgentTurnMessage, EffectLedgerPort } from './agent-runner.ts';
import { extractJsonObject } from './json-repair.ts';
import {
  AgentError,
  EmptyStructuredResponseError,
  mapTransportErrorToAgentError,
  safeSlice,
  UsageAggregator,
  type AgentUsage,
} from './sanitize-kit.ts';

export type StructuredSkillSpec<TInput, TOutput> = {
  readonly id: string;
  /**
   * Execution lane (MAN-30): `foreground` honors the configured effort directly;
   * `background_light` caps effort at `low` for cheap sentinel/gardening work;
   * `background_deep` (dual-blind verification, authoring, deep Dreaming) honors
   * the learner-configured effort up to `high`. Legacy `background` maps to
   * `background_light` for backward compatibility.
   */
  readonly mode?: 'foreground' | 'background' | 'background_light' | 'background_deep';
  /** Anthropic prompt-cache TTL for this skill's batches; foreground classrooms use '1h'. */
  readonly cacheTtl?: '5m' | '1h';
  readonly maxTokens?: number;
  readonly maxRetryTokens?: number;
  readonly temperature?: number;
  readonly retryOnEmpty?: number;
  readonly retryOnTruncated?: boolean;
  readonly autoRepairRounds?: number;
  readonly minRetryBudgetMs?: number;
  readonly buildPrompt: (input: TInput) => readonly AgentTurnMessage[];
  readonly parse: (extracted: Record<string, unknown>, rawText: string, input: TInput) => TOutput;
  readonly repairPrompt?: (rawText: string, reason: string, input: TInput) => string;
  readonly salvageTruncated?: (rawText: string, input: TInput) => Record<string, unknown> | null;
};

export type StructuredRunOptions = {
  readonly provider: TeachingProvider;
  readonly requestId?: string;
  readonly timeoutMs?: number;
  readonly ttftMs?: number;
  readonly idleMs?: number;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly transport?: CompletionTransport;
  readonly effectLedger?: EffectLedgerPort;
  readonly signal?: AbortSignal;
  readonly stream?: boolean;
  readonly now?: () => number;
};

export type StructuredRunResult<TOutput> = {
  readonly output: TOutput;
  readonly rawText: string;
  readonly truncated: boolean;
  readonly salvaged: boolean;
  readonly usage: AgentUsage;
};

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function cappedBackgroundEffort(effort: string): string {
  return effort === 'default' || effort === 'low' ? effort : 'low';
}

/** Deep background lanes honor the learner-configured effort up to 'high'. */
export function capEffortToHigh(effort: string): string {
  return effort === 'xhigh' || effort === 'max' ? 'high' : effort;
}

function defaultRepairPrompt(rawText: string, reason: string): string {
  const snippet = safeSlice(rawText, 12_000);
  return [
    `上一次输出未能通过 JSON 校验（原因：${reason}）。`,
    '请仅返回一个完整、语法完全合法的 JSON 对象（不要输出 Markdown 围栏或多余说明）。',
    snippet.trim() ? `上次输出供修复参考：\n${snippet}` : '上次输出为空，请直接重新生成完整 JSON。',
  ].join('\n\n');
}

export async function runStructuredSkill<TInput, TOutput>(
  skill: StructuredSkillSpec<TInput, TOutput>,
  input: TInput,
  options: StructuredRunOptions,
): Promise<StructuredRunResult<TOutput>> {
  const now = options.now ?? (() => Date.now());
  const startedAtMs = now();
  const profile = profileFor(options.provider);
  const protocol = providerProtocol(options.provider);
  const endpoint = providerEndpoint(options.provider);
  const lane = skill.mode === 'background' || skill.mode === 'background_light' ? 'background_light' : skill.mode;
  const reasoningEffort = lane === 'background_light'
    ? cappedBackgroundEffort(profile.reasoningEffort)
    : lane === 'background_deep' ? capEffortToHigh(profile.reasoningEffort)
    : profile.reasoningEffort;

  const baseRequestId = (options.requestId ?? `${skill.id}-${randomUUID()}`).replace(/[^\x21-\x7e]/g, '').slice(0, 480)
    || `${skill.id}-${randomUUID()}`;
  const explicitMax = options.maxTokens ?? skill.maxTokens;
  const initialMaxTokens = resolveModelMaxOutputTokens(options.provider, explicitMax !== undefined ? { explicitCap: explicitMax } : undefined);
  const maxRetryTokens = resolveModelMaxOutputTokens(
    options.provider,
    skill.maxRetryTokens !== undefined
      ? { explicitCap: skill.maxRetryTokens }
      : explicitMax !== undefined
        ? { explicitCap: initialMaxTokens * 2 }
        : undefined,
  );
  const minRetryBudgetMs = skill.minRetryBudgetMs ?? 20_000;
  const autoRepairRounds = skill.autoRepairRounds ?? 1;
  const maxEmptyRetries = skill.retryOnEmpty ?? 0;
  const stream = options.stream ?? true;
  const temperature = options.temperature ?? skill.temperature;

  const usage = new UsageAggregator(profile.model, startedAtMs);
  const initialMessages = skill.buildPrompt(input);

  const invokeOnce = async (
    messages: readonly AgentTurnMessage[],
    maxTokens: number,
    stepIndex: number,
    suffix: string,
    remainingBudgetMs?: number,
  ): Promise<{ readonly text: string; readonly truncated: boolean }> => {
    const wire = messages.map(m => (m.role === 'system' ? { role: 'system', content: m.content, ...(m.cache ? { cache: m.cache } : {}) } : m));
    const effectiveMaxTokens = resolveModelMaxOutputTokens(options.provider, {
      explicitCap: maxTokens,
      messages: wire,
    });
    const body = JSON.stringify({
      model: profile.model,
      max_tokens: effectiveMaxTokens,
      stream,
      ...(stream && protocol === 'openai' ? { stream_options: { include_usage: true } } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(reasoningEffort !== 'default' ? { reasoning_effort: reasoningEffort } : {}),
      ...(skill.cacheTtl ? { cache_ttl: skill.cacheTtl } : {}),
      messages: wire,
    });

    const ttftMs = options.ttftMs ?? (remainingBudgetMs ?? options.timeoutMs);
    const idleMs = options.idleMs ?? (remainingBudgetMs ?? options.timeoutMs);

    const runCall = async (clientRequestId: string): Promise<string> => {
      const hooks: ProviderHooks = {
        allowTools: false,
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(idleMs !== undefined ? { idleMs } : {}),
      };
      const raw = await invokeWatchedCompletion(
        endpoint,
        body,
        options.provider,
        clientRequestId,
        hooks,
        options.transport,
        options.signal,
        skill.id,
      );
      if ('rejectedHttpStatus' in raw) return JSON.stringify(raw);
      const completion = raw as Completion;
      const truncated = 'truncated' in completion && completion.truncated === true;
      const rawContent = 'content' in completion && typeof completion.content === 'string' ? completion.content : '';
      return JSON.stringify({
        truncated,
        content: publicAssistantContent(rawContent),
        ...(completion.model !== undefined ? { model: completion.model } : {}),
        ...(completion.usage ? { usage: completion.usage } : {}),
      });
    };

    try {
      const rawJson = options.effectLedger
        ? await options.effectLedger.runEffect(
            { index: stepIndex, provider: endpoint, model: profile.model, requestDigest: hash(JSON.stringify({ endpoint, body })) },
            runCall,
          )
        : await runCall(`${baseRequestId}-${suffix}`);
      const parsed = JSON.parse(rawJson) as {
        rejectedHttpStatus?: number;
        rejectedReason?: string;
        truncated?: boolean;
        content?: string;
        model?: unknown;
        usage?: Completion['usage'];
      };
      if (parsed.rejectedHttpStatus !== undefined) checkProviderOutcome(parsed);
      usage.add({ model: parsed.model, ...(parsed.usage ? { usage: parsed.usage } : {}) });
      return { text: parsed.content ?? '', truncated: parsed.truncated === true };
    } catch (error) {
      throw mapTransportErrorToAgentError(error);
    }
  };

  let emptyRetries = 0;
  let currentMaxTokens = initialMaxTokens;
  let stepCounter = 0;

  const remainingMs = () => (options.timeoutMs !== undefined ? options.timeoutMs - (now() - startedAtMs) : Infinity);

  let attempt = await invokeOnce(initialMessages, currentMaxTokens, stepCounter++, 'init', options.timeoutMs);
  while (!attempt.text.trim() && emptyRetries < maxEmptyRetries && remainingMs() >= minRetryBudgetMs) {
    emptyRetries += 1;
    if (attempt.truncated && skill.retryOnTruncated && currentMaxTokens < maxRetryTokens) {
      currentMaxTokens = Math.min(maxRetryTokens, currentMaxTokens * 2);
    }
    attempt = await invokeOnce(initialMessages, currentMaxTokens, stepCounter++, `empty-${emptyRetries}`, remainingMs());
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

  if (attempt.truncated && skill.retryOnTruncated && currentMaxTokens < maxRetryTokens && remainingMs() >= minRetryBudgetMs) {
    const doubled = Math.min(maxRetryTokens, currentMaxTokens * 2);
    try {
      const retryAttempt = await invokeOnce(initialMessages, doubled, stepCounter++, 'trunc-retry', remainingMs());
      if (retryAttempt.text.trim()) {
        try {
          const output = tryExtractAndParse(retryAttempt.text);
          return { output, rawText: retryAttempt.text, truncated: retryAttempt.truncated, salvaged: false, usage: usage.finish(now()) };
        } catch (retryErr) {
          if (skill.salvageTruncated) {
            const salvagedObj = skill.salvageTruncated(retryAttempt.text, input) ?? skill.salvageTruncated(attempt.text, input);
            if (salvagedObj) {
              const output = skill.parse(salvagedObj, retryAttempt.text, input);
              return { output, rawText: retryAttempt.text, truncated: true, salvaged: true, usage: usage.finish(now()) };
            }
          }
          throw retryErr;
        }
      }
    } catch (error) {
      if (skill.salvageTruncated) {
        const salvagedObj = skill.salvageTruncated(attempt.text, input);
        if (salvagedObj) {
          const output = skill.parse(salvagedObj, attempt.text, input);
          return { output, rawText: attempt.text, truncated: true, salvaged: true, usage: usage.finish(now()) };
        }
      }
      throw error;
    }
  }

  try {
    const output = tryExtractAndParse(attempt.text);
    return { output, rawText: attempt.text, truncated: attempt.truncated, salvaged: false, usage: usage.finish(now()) };
  } catch (parseErr) {
    if (attempt.truncated && skill.salvageTruncated) {
      const salvagedObj = skill.salvageTruncated(attempt.text, input);
      if (salvagedObj) {
        const output = skill.parse(salvagedObj, attempt.text, input);
        return { output, rawText: attempt.text, truncated: true, salvaged: true, usage: usage.finish(now()) };
      }
    }
    if (autoRepairRounds <= 0 || attempt.truncated) throw parseErr;

    const reason = parseErr instanceof Error ? parseErr.message : 'JSON 校验失败';
    const repairMsg = skill.repairPrompt ? skill.repairPrompt(attempt.text, reason, input) : defaultRepairPrompt(attempt.text, reason);
    const repairMessages: AgentTurnMessage[] = [
      ...initialMessages,
      { role: 'assistant', content: safeSlice(attempt.text, 12_000) },
      { role: 'user', content: repairMsg },
    ];
    const repaired = await invokeOnce(repairMessages, currentMaxTokens, stepCounter++, 'repair', remainingMs());
    if (repaired.truncated || !repaired.text.trim()) throw parseErr;
    const output = tryExtractAndParse(repaired.text);
    return { output, rawText: repaired.text, truncated: false, salvaged: false, usage: usage.finish(now()) };
  }
}

export type DualBlindSolveInput<TDraft, TAnswer> = {
  readonly draft: TDraft;
  readonly solvers: readonly [
    StructuredSkillSpec<TDraft, TAnswer>,
    StructuredSkillSpec<TDraft, TAnswer>,
  ];
  readonly equivalent: (left: TAnswer, right: TAnswer) => boolean;
};

export type DualBlindSolveResult<TAnswer> = {
  readonly solverAnswers: readonly TAnswer[];
  readonly agreed: boolean;
  readonly usage: AgentUsage;
};

export async function runDualBlindSolve<TDraft, TAnswer>(
  input: DualBlindSolveInput<TDraft, TAnswer>,
  options: StructuredRunOptions,
): Promise<DualBlindSolveResult<TAnswer>> {
  const now = options.now ?? (() => Date.now());
  const startedAtMs = now();
  const profile = profileFor(options.provider);
  const usage = new UsageAggregator(profile.model, startedAtMs);

  const settled = await Promise.allSettled(
    input.solvers.map((solver, idx) =>
      runStructuredSkill(solver, input.draft, {
        ...options,
        requestId: options.requestId ? `${options.requestId}-solve-${idx + 1}` : `${solver.id}-${idx + 1}`,
      }),
    ),
  );

  for (const item of settled) {
    if (item.status === 'rejected' && item.reason instanceof AgentError && item.reason.code === 'model_unavailable') {
      throw item.reason;
    }
  }

  const solverAnswers: TAnswer[] = [];
  for (const item of settled) {
    if (item.status === 'fulfilled') {
      solverAnswers.push(item.value.output);
      usage.addRaw(item.value.usage);
    }
  }

  const agreed = solverAnswers.length === 2 && input.equivalent(solverAnswers[0]!, solverAnswers[1]!);
  return { solverAnswers, agreed, usage: usage.finish(now()) };
}
