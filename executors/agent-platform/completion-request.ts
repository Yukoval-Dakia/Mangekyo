import type { ResponseFormatSpec, ToolChoiceSpec } from '@mangekyo/contracts/agent-harness';
import {
  invokeWatchedCompletion, profileFor, providerEndpoint, providerProtocol, resolveModelMaxOutputTokens,
  type Completion, type CompletionTransport, type ProviderHooks, type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
import { definedProps } from './sanitize-kit.ts';
import type { EffectLedgerPort } from './tool-registry.ts';

export type CompletionRequest = {
  readonly provider: TeachingProvider; readonly messages: readonly unknown[];
  readonly stream?: boolean; readonly explicitMaxTokens?: number; readonly temperature?: number;
  readonly reasoningEffort?: string; readonly cacheTtl?: '5m' | '1h';
  readonly tools?: readonly unknown[]; readonly toolChoice?: ToolChoiceSpec; readonly parallelToolCalls?: boolean;
  readonly responseFormat?: ResponseFormatSpec;
};

/** Assemble the single provider-agnostic completion body shared by agent, structured and background lanes. */
export function assembleCompletionRequest(input: CompletionRequest): string {
  const profile = profileFor(input.provider), protocol = providerProtocol(input.provider), stream = input.stream ?? true;
  return JSON.stringify({
    model: profile.model, stream, messages: input.messages,
    max_tokens: resolveModelMaxOutputTokens(input.provider, {
      ...(input.explicitMaxTokens !== undefined ? { explicitCap: input.explicitMaxTokens } : {}),
      messages: input.messages,
      ...(input.tools ? { tools: input.tools } : {}),
      ...(input.responseFormat ? { responseFormat: input.responseFormat } : {}),
    }),
    ...(stream && protocol === 'openai' ? { stream_options: { include_usage: true } } : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.reasoningEffort && input.reasoningEffort !== 'default' ? { reasoning_effort: input.reasoningEffort } : {}),
    ...(input.cacheTtl ? { cache_ttl: input.cacheTtl } : {}),
    ...(input.responseFormat ? { response_format: input.responseFormat } : {}),
    ...(input.tools ? { tools: input.tools } : {}),
    ...(input.toolChoice ? { tool_choice: input.toolChoice } : {}),
    ...definedProps({ parallel_tool_calls: input.parallelToolCalls }),
  });
}

export type TextCompletion = {
  readonly content: string; readonly toolArguments?: string; readonly truncated: boolean;
  readonly model?: unknown; readonly usage?: Completion['usage'];
  readonly rejectedHttpStatus?: number; readonly rejectedReason?: string;
};
export type RunTextCompletionOptions = {
  readonly provider: TeachingProvider; readonly body: string; readonly requestId: string;
  readonly endpoint?: string; readonly hooks?: ProviderHooks; readonly transport?: CompletionTransport;
  readonly signal?: AbortSignal; readonly subject?: string;
  readonly effect?: {
    readonly ledger: EffectLedgerPort; readonly index: number;
    readonly requestDigest: string; readonly metadata?: Record<string, unknown>;
  };
};

/** Run one completion (optionally effect-journaled) and normalize content, tool-call, truncation and rejection fields. */
export async function runTextCompletion(options: RunTextCompletionOptions): Promise<TextCompletion> {
  const endpoint = options.endpoint ?? providerEndpoint(options.provider);
  const invoke = async (requestId: string): Promise<TextCompletion> => {
    const raw = await invokeWatchedCompletion(
      endpoint, options.body, options.provider, requestId,
      options.hooks ?? {}, options.transport, options.signal, options.subject,
    );
    if ('rejectedHttpStatus' in raw) {
      return {
        content: '', truncated: false, rejectedHttpStatus: raw.rejectedHttpStatus,
        ...(raw.rejectedReason ? { rejectedReason: raw.rejectedReason } : {}),
      };
    }
    const completion = raw as Completion;
    const toolArguments = 'toolCalls' in completion ? completion.toolCalls?.[0]?.function.arguments : undefined;
    return {
      content: 'content' in completion && typeof completion.content === 'string' ? completion.content : '',
      ...(typeof toolArguments === 'string' && toolArguments.trim() ? { toolArguments } : {}),
      truncated: 'truncated' in completion && completion.truncated === true,
      ...definedProps({ model: completion.model, usage: completion.usage }),
    };
  };
  const raw = options.effect
    ? await options.effect.ledger.runEffect(
      {
        index: options.effect.index, provider: endpoint, model: profileFor(options.provider).model,
        requestDigest: options.effect.requestDigest, ...(options.effect.metadata ?? {}),
      },
      async clientRequestId => JSON.stringify(await invoke(clientRequestId)),
    )
    : JSON.stringify(await invoke(options.requestId));
  return JSON.parse(raw) as TextCompletion;
}
