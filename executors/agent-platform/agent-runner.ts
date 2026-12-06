import { createHash, randomUUID } from 'node:crypto';
import {
  checkProviderOutcome,
  inferModelCapabilities,
  invokeWatchedCompletion,
  profileFor,
  providerEndpoint,
  providerIdentifier,
  providerProtocol,
  publicAssistantContent,
  resolveModelMaxOutputTokens,
  verifyTeachingModel,
  type ChatContentPart,
  type Completion,
  type CompletionTransport,
  type FunctionCall,
  type ProviderHooks,
  type ProviderTurn,
  type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
import { manageAgentContextWindow } from './context-manager.ts';
import {
  AgentError,
  isRecord,
  mapTransportErrorToAgentError,
  safeSlice,
  UsageAggregator,
  type AgentUsage,
} from './sanitize-kit.ts';
import {
  callDiscoveredToolName,
  createRecoveryGuard,
  createToolResultArchive,
  executeToolBatch,
  invokeDiscoveredTool,
  type EffectLedgerPort,
  type ToolExecutionOutput,
  type ToolImage,
  type ToolRegistry,
} from './tool-registry.ts';

export type { EffectLedgerPort, EffectLedgerRequest } from './tool-registry.ts';

export type SteeringKind = 'steer' | 'follow_up';

export type SteeringEntry = {
  readonly id: string;
  readonly text: string;
  readonly kind: SteeringKind;
  readonly createdAt: number;
};

export type SteeringChannel = {
  pollSteer(): Promise<readonly SteeringEntry[]>;
  pollFollowUp(): Promise<readonly SteeringEntry[]>;
};

export type SteeringAdapter = {
  enqueue?(turnId: string, entry: SteeringEntry): Promise<void> | void;
  poll?(turnId: string, kind: SteeringKind): Promise<readonly SteeringEntry[]>;
};

type RegisteredTurn = {
  readonly steerQueue: SteeringEntry[];
  readonly followUpQueue: SteeringEntry[];
  readonly seenIds: Set<string>;
  readonly adapter: SteeringAdapter | undefined;
};

export class TurnSteeringRegistry {
  private readonly turns = new Map<string, RegisteredTurn>();

  registerTurn(turnId: string, adapter?: SteeringAdapter): SteeringChannel {
    let entry = this.turns.get(turnId);
    if (!entry) {
      entry = { steerQueue: [], followUpQueue: [], seenIds: new Set(), adapter };
      this.turns.set(turnId, entry);
    } else if (adapter && !entry.adapter) {
      entry = { ...entry, adapter };
      this.turns.set(turnId, entry);
    }
    return this.channelFor(turnId);
  }

  unregisterTurn(turnId: string): void {
    this.turns.delete(turnId);
  }

  hasTurn(turnId: string): boolean {
    return this.turns.has(turnId);
  }

  async enqueue(
    turnId: string,
    kind: SteeringKind,
    id: string,
    text: string,
    options?: { readonly allowPreRegister?: boolean },
  ): Promise<{ readonly accepted: boolean; readonly deduplicated?: boolean }> {
    const clean = text.trim();
    if (!clean) return { accepted: false };
    let turn = this.turns.get(turnId);
    if (!turn) {
      if (!options?.allowPreRegister) return { accepted: false };
      turn = { steerQueue: [], followUpQueue: [], seenIds: new Set(), adapter: undefined };
      this.turns.set(turnId, turn);
    }
    if (turn.seenIds.has(id)) return { accepted: true, deduplicated: true };
    turn.seenIds.add(id);
    const entry: SteeringEntry = { id, text: clean, kind, createdAt: Date.now() };
    if (kind === 'steer') turn.steerQueue.push(entry);
    else turn.followUpQueue.push(entry);
    await turn.adapter?.enqueue?.(turnId, entry);
    return { accepted: true };
  }

  enqueueSteer(turnId: string, id: string, text: string, options?: { readonly allowPreRegister?: boolean }) {
    return this.enqueue(turnId, 'steer', id, text, options);
  }

  enqueueFollowUp(turnId: string, id: string, text: string, options?: { readonly allowPreRegister?: boolean }) {
    return this.enqueue(turnId, 'follow_up', id, text, options);
  }

  channelFor(turnId: string): SteeringChannel {
    const drain = async (kind: SteeringKind): Promise<readonly SteeringEntry[]> => {
      const turn = this.turns.get(turnId);
      const out: SteeringEntry[] = [];
      if (turn) {
        const queue = kind === 'steer' ? turn.steerQueue : turn.followUpQueue;
        if (queue.length) out.push(...queue.splice(0, queue.length));
        if (turn.adapter?.poll) {
          const external = await turn.adapter.poll(turnId, kind);
          for (const item of external) {
            if (turn.seenIds.has(item.id)) continue;
            turn.seenIds.add(item.id);
            out.push(item);
          }
        }
      }
      return out;
    };
    return {
      pollSteer: () => drain('steer'),
      pollFollowUp: () => drain('follow_up'),
    };
  }
}

export const globalTurnSteeringRegistry = new TurnSteeringRegistry();

export type AgentTurnMessage =
  | { readonly role: 'system'; readonly content: string; readonly cache?: 'static' | 'dynamic' }
  | { readonly role: 'user'; readonly content: string | readonly ChatContentPart[] }
  | { readonly role: 'assistant'; readonly content: string | null; readonly tool_calls?: FunctionCall[]; readonly providerTurn?: ProviderTurn }
  | { readonly role: 'tool'; readonly tool_call_id: string; readonly content: string; readonly name?: string; readonly image?: ToolImage };

export type StreamEventSink = {
  readonly onModel?: (model: string) => void | Promise<void>;
  readonly onProgress?: (progress: { readonly phase: 'thinking' | 'reading' | 'checking' | 'replying'; readonly message?: string }) => void | Promise<void>;
  readonly onThinking?: (delta: string) => void | Promise<void>;
  readonly onTextDelta?: (delta: string) => void | Promise<void>;
  readonly onToolStart?: (info: { readonly id: string; readonly name: string; readonly label: string; readonly summary?: string }) => void | Promise<void>;
  readonly onToolEnd?: (info: { readonly id: string; readonly name: string; readonly label: string; readonly summary?: string; readonly status: 'done' | 'error'; readonly durationMs: number }) => void | Promise<void>;
  readonly onRetry?: (info: { readonly attempt: number; readonly maxRetries: number; readonly delayMs: number; readonly reason: string }) => void | Promise<void>;
};

export type AgentTurnState = {
  readonly turnId: string;
  round: number;
  effectBase?: number;
  messages: AgentTurnMessage[];
  trace: string[];
  toolCallCount: number;
  nudges: number;
  midFlowRetries: number;
  toolsEnabled: boolean;
  activeDiscoveredTools: string[];
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  reportedModel?: string;
  lastText: string;
  lastTruncated: boolean;
  usedTools: boolean;
  readonly startedAtMs: number;
};

export type AgentSpec<TInput, TOutput> = {
  readonly id: string;
  /** Anthropic prompt-cache TTL for this agent ('1h' for long interactive sessions). */
  readonly cacheTtl?: '5m' | '1h';
  readonly maxRounds?: number;
  readonly toolCallBudget?: number;
  readonly stride?: number;
  readonly maxTokens?: number;
  readonly resolveMaxTokens?: (state: AgentTurnState, input: TInput) => number;
  readonly maxNudges?: number;
  readonly maxMidFlowRetries?: number;
  readonly fallbackToJsonOnTool400?: boolean;
  readonly toollessSystemAppend?: string;
  readonly verifyModelFamily?: boolean;
  readonly parallelToolCalls?: boolean;
  readonly buildInitialMessages: (input: TInput) => AgentTurnMessage[] | Promise<AgentTurnMessage[]>;
  readonly tools?: (input: TInput) => ToolRegistry | Promise<ToolRegistry>;
  readonly transformContext?: (messages: AgentTurnMessage[], state: AgentTurnState) => AgentTurnMessage[] | Promise<AgentTurnMessage[]>;
  readonly transformStreamText?: (visible: string) => string;
  readonly onModelAccepted?: (context: readonly AgentTurnMessage[], state: AgentTurnState) => void | Promise<void>;
  readonly needsMoreWork?: (state: AgentTurnState, input: TInput) => string | null | Promise<string | null>;
  readonly isComplete?: (state: AgentTurnState, input: TInput) => boolean;
  readonly finalize: (state: AgentTurnState, input: TInput) => TOutput | Promise<TOutput>;
};

export type AgentRunOptions = {
  readonly provider: TeachingProvider;
  readonly turnId?: string;
  readonly requestId?: string;
  readonly stepMode?: 'full' | 'single_step';
  readonly steering?: SteeringChannel;
  readonly steeringRegistry?: TurnSteeringRegistry;
  readonly effectLedger?: EffectLedgerPort;
  readonly effectMetadata?: Record<string, unknown>;
  readonly requireDispatch?: boolean | 'each-request';
  readonly legacyReadOrder?: boolean;
  readonly turnTimeoutMs?: number;
  readonly transport?: CompletionTransport;
  readonly signal?: AbortSignal;
  readonly ttftMs?: number;
  readonly idleMs?: number;
  readonly maxTokens?: number;
  readonly maxReplyChars?: number;
  readonly useRecoveryGuard?: boolean;
  readonly thinkingConfig?: { readonly maxTotalChars?: number; readonly flushChars?: number; readonly flushIntervalMs?: number };
  readonly sink?: StreamEventSink;
  readonly onCheckpoint?: (state: AgentTurnState) => void | Promise<void>;
  readonly now?: () => number;
  readonly resumeState?: AgentTurnState;
};

export type AgentRunResult<TOutput> = {
  readonly output: TOutput;
  readonly state: AgentTurnState;
  readonly usage: AgentUsage;
};

export type AgentStepResult<TOutput> =
  | { readonly kind: 'continue'; readonly state: AgentTurnState }
  | { readonly kind: 'done'; readonly result: AgentRunResult<TOutput> };

export class ThinkingFlusher {
  private buffer = '';
  private lastPush = 0;
  private emitted = 0;
  private roundStarted = false;
  private readonly maxTotalChars: number;
  private readonly flushChars: number;
  private readonly flushIntervalMs: number;
  private readonly emit: ((delta: string) => void | Promise<void>) | undefined;

  constructor(options: {
    readonly maxTotalChars?: number;
    readonly flushChars?: number;
    readonly flushIntervalMs?: number;
    readonly onThinking?: (delta: string) => void | Promise<void>;
  }) {
    this.maxTotalChars = options.maxTotalChars ?? 32_000;
    this.flushChars = options.flushChars ?? 48;
    this.flushIntervalMs = options.flushIntervalMs ?? 80;
    this.emit = options.onThinking;
  }

  beginRound(): void {
    this.roundStarted = false;
  }

  async push(delta: string): Promise<void> {
    if (!delta || !this.emit || this.emitted >= this.maxTotalChars) return;
    if (!this.roundStarted && this.emitted > 0) this.buffer += '\n\n';
    this.roundStarted = true;
    this.buffer += delta;
    if (this.buffer.length >= this.flushChars || Date.now() - this.lastPush >= this.flushIntervalMs) {
      await this.flush();
    }
  }

  async flush(): Promise<void> {
    if (!this.buffer || !this.emit) {
      this.buffer = '';
      return;
    }
    const remaining = this.maxTotalChars - this.emitted;
    const chunk = remaining > 0 ? this.buffer.slice(0, remaining) : '';
    this.buffer = '';
    if (!chunk) return;
    this.emitted += chunk.length;
    this.lastPush = Date.now();
    await this.emit(chunk);
  }
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function wireMessagesFor(messages: readonly AgentTurnMessage[], protocol: 'openai' | 'anthropic'): unknown[] {
  if (protocol === 'anthropic') return [...messages];
  const hasToolImage = messages.some(m => m.role === 'tool' && m.image);
  const out: unknown[] = [];
  let pendingImages: ChatContentPart[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === 'system') {
      out.push({ role: 'system', content: msg.content, ...(msg.cache ? { cache: msg.cache } : {}) });
      continue;
    }
    if (msg.role === 'assistant') {
      const clean: Record<string, unknown> = { role: 'assistant', content: msg.content };
      if (msg.tool_calls?.length) clean.tool_calls = msg.tool_calls;
      out.push(clean);
      continue;
    }
    if (msg.role === 'tool') {
      const { image, ...rest } = msg;
      out.push(rest);
      if (hasToolImage && image) {
        pendingImages.push(
          { type: 'text', text: `工具 ${msg.tool_call_id} 返回的图像结果` },
          { type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.data}` } },
        );
      }
      if (pendingImages.length && messages[i + 1]?.role !== 'tool') {
        out.push({ role: 'user', content: pendingImages });
        pendingImages = [];
      }
      continue;
    }
    out.push(msg);
  }
  return out;
}

function toolResultStatus(content: string, explicitError?: boolean): 'done' | 'error' {
  if (explicitError) return 'error';
  if (!content.trim().startsWith('{')) return 'done';
  try {
    const parsed: unknown = JSON.parse(content);
    if (isRecord(parsed) && (parsed.ok === false || parsed.state === 'rejected' || typeof parsed.error === 'string')) {
      return 'error';
    }
  } catch {
    // Plain text output
  }
  return 'done';
}

function cloneState(state: AgentTurnState): AgentTurnState {
  return {
    ...state,
    messages: [...state.messages],
    trace: [...state.trace],
    activeDiscoveredTools: [...state.activeDiscoveredTools],
  };
}

export async function runAgentStep<TInput, TOutput>(
  stateInput: AgentTurnState | null,
  spec: AgentSpec<TInput, TOutput>,
  input: TInput,
  options: AgentRunOptions,
): Promise<AgentStepResult<TOutput>> {
  const now = options.now ?? (() => Date.now());
  const turnId = stateInput?.turnId ?? options.turnId ?? options.requestId ?? `turn-${randomUUID()}`;
  const registry = options.steeringRegistry ?? globalTurnSteeringRegistry;
  const steering = options.steering ?? registry.registerTurn(turnId);
  const ownsRegistration = !options.steering;
  let completedTurn = false;

  const profile = profileFor(options.provider);
  const protocol = providerProtocol(options.provider);
  const endpoint = providerEndpoint(options.provider);
  const toolRegistry = spec.tools ? await spec.tools(input) : undefined;
  const archive = createToolResultArchive();
  const recovery = options.useRecoveryGuard ? createRecoveryGuard(toolRegistry) : undefined;
  const stride = spec.stride ?? 16;
  const maxRounds = spec.maxRounds ?? 20;
  const toolCallBudget = spec.toolCallBudget ?? 12;
  const maxNudges = spec.maxNudges ?? 2;
  const maxMidFlowRetries = spec.maxMidFlowRetries ?? 5;
  const maxReplyChars = options.maxReplyChars ?? 12_000;
  const baseRequestId = (options.requestId ?? turnId).replace(/[^\x21-\x7e]/g, '').slice(0, 480) || `agent-${randomUUID()}`;
  const effectiveCapabilities = options.provider.capabilities ?? inferModelCapabilities(profile.model, protocol);
  const explicitMaxOut = options.maxTokens ?? spec.maxTokens;

  const state: AgentTurnState = stateInput
    ? cloneState(stateInput)
    : {
        turnId,
        round: 0,
        effectBase: 0,
        messages: await spec.buildInitialMessages(input),
        trace: [],
        toolCallCount: 0,
        nudges: 0,
        midFlowRetries: 0,
        toolsEnabled: Boolean(toolRegistry && toolRegistry.definitions().length > 0),
        activeDiscoveredTools: [],
        lastText: '',
        lastTruncated: false,
        usedTools: false,
        startedAtMs: now(),
      };

  const usage = new UsageAggregator(profile.model, state.startedAtMs);
  usage.addRaw({
    ...(state.reportedModel !== undefined ? { reportedModel: state.reportedModel } : {}),
    ...(state.inputTokens !== undefined ? { inputTokens: state.inputTokens } : {}),
    ...(state.outputTokens !== undefined ? { outputTokens: state.outputTokens } : {}),
    ...(state.cacheReadTokens !== undefined ? { cacheReadTokens: state.cacheReadTokens } : {}),
    ...(state.cacheCreationTokens !== undefined ? { cacheCreationTokens: state.cacheCreationTokens } : {}),
  });

  const syncUsageToState = () => {
    const snap = usage.finish(now());
    if (snap.reportedModel !== undefined) state.reportedModel = snap.reportedModel;
    if (snap.inputTokens !== undefined) state.inputTokens = snap.inputTokens;
    if (snap.outputTokens !== undefined) state.outputTokens = snap.outputTokens;
    if (snap.cacheReadTokens !== undefined) state.cacheReadTokens = snap.cacheReadTokens;
    if (snap.cacheCreationTokens !== undefined) state.cacheCreationTokens = snap.cacheCreationTokens;
  };

  const thinkingFlusher = new ThinkingFlusher({
    ...options.thinkingConfig,
    ...(options.sink?.onThinking ? { onThinking: options.sink.onThinking } : {}),
  });

  const pollSteerWithLedger = async (roundBase: number, round: number, toolCount: number): Promise<readonly SteeringEntry[]> => {
    if (!options.effectLedger || (!options.steering && !options.turnId)) return steering.pollSteer();
    const raw = await options.effectLedger.runEffect(
      {
        index: roundBase + Math.max(stride - 1, toolCount + 1),
        provider: 'turn:steer',
        model: profile.model,
        requestDigest: hash(JSON.stringify({ round, messages: state.messages.length })),
      },
      async () => JSON.stringify(await steering.pollSteer()),
    );
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SteeringEntry[]) : [];
  };

  const invokeModelRound = async (roundBase: number, allowTools: boolean, definitions: ReturnType<ToolRegistry['definitions']>, requestTag: string) => {
    const customTransformed = spec.transformContext ? await spec.transformContext(state.messages, state) : state.messages;
    const managed = manageAgentContextWindow(customTransformed, effectiveCapabilities).messages;
    const wire = wireMessagesFor(managed, protocol);
    const activeTools = allowTools && definitions.length ? definitions : undefined;
    const explicitCap = spec.resolveMaxTokens ? spec.resolveMaxTokens(state, input) : explicitMaxOut;
    const roundMaxOut = resolveModelMaxOutputTokens(options.provider, {
      ...(explicitCap !== undefined ? { explicitCap } : {}),
      messages: wire,
      ...(activeTools ? { tools: activeTools } : {}),
    });
    const body = JSON.stringify({
      model: profile.model,
      max_tokens: roundMaxOut,
      stream: true,
      ...(protocol === 'openai' ? { stream_options: { include_usage: true } } : {}),
      ...(profile.reasoningEffort !== 'default' ? { reasoning_effort: profile.reasoningEffort } : {}),
      messages: wire,
      ...(spec.cacheTtl ? { cache_ttl: spec.cacheTtl } : {}),
      ...(activeTools ? { tools: activeTools, ...(spec.parallelToolCalls === false && protocol === 'openai' ? { parallel_tool_calls: false } : {}) } : {}),
    });

    const executeInvoke = async (clientRequestId: string, dispatch?: <T>(send: () => Promise<T>) => Promise<T>): Promise<string> => {
      if (options.requireDispatch && !dispatch) {
        throw new AgentError('model_unavailable', '学习资料需要宿主复验后才能发送。');
      }
      const dispatchEachRequest = options.requireDispatch === 'each-request' && !options.transport;
      thinkingFlusher.beginRound();
      let emittedDelta = '';
      let lastProgressText = '';
      let lastProgressAt = 0;
      let sawTools = false;
      let roundReportedModel: string | undefined;

      const hooks: ProviderHooks = {
        allowTools,
        ...(dispatchEachRequest && dispatch ? { dispatchRequest: dispatch } : {}),
        ...(options.ttftMs !== undefined ? { ttftMs: options.ttftMs } : {}),
        ...(options.idleMs !== undefined ? { idleMs: options.idleMs } : {}),
        ...(options.sink?.onRetry ? { onRetry: options.sink.onRetry } : {}),
        model(val) {
          const verified = spec.verifyModelFamily
            ? verifyTeachingModel(val, options.provider.apiKey, profile.model)
            : providerIdentifier(val, options.provider.apiKey);
          if (verified && verified !== roundReportedModel) {
            roundReportedModel = verified;
            void options.sink?.onModel?.(verified);
          }
        },
        async thinking(delta) {
          await thinkingFlusher.push(delta);
        },
        async toolCallsStart(info) {
          await thinkingFlusher.flush();
          if (!sawTools) {
            sawTools = true;
            await options.sink?.onProgress?.({ phase: 'reading' });
          }
          if (info?.id && info?.name) {
            const label = toolRegistry?.get(info.name)?.label ?? `调用工具 · ${info.name}`;
            await options.sink?.onToolStart?.({ id: `${state.round}:${info.id}`, name: info.name, label });
          }
        },
        async content(text) {
          if (sawTools) return;
          await thinkingFlusher.flush();
          const rawVisible = publicAssistantContent(text).trimStart();
          const visible = spec.transformStreamText ? spec.transformStreamText(rawVisible) : rawVisible;
          if (options.sink?.onProgress && Date.now() - lastProgressAt >= 80) {
            if (visible !== lastProgressText && visible.trim() && visible.length <= maxReplyChars) {
              lastProgressText = visible;
              lastProgressAt = Date.now();
              await options.sink.onProgress({ phase: 'replying', message: visible });
            }
          }
          if (options.sink?.onTextDelta && visible.length > emittedDelta.length && visible.length <= maxReplyChars && visible.startsWith(emittedDelta)) {
            const delta = visible.slice(emittedDelta.length);
            emittedDelta = visible;
            await options.sink.onTextDelta(delta);
          }
        },
      };

      const send = () => {
        let turnSignal = options.signal;
        if (options.turnTimeoutMs !== undefined) {
          const remaining = state.startedAtMs + options.turnTimeoutMs - now();
          if (remaining <= 0) throw new AgentError('timeout', '本轮教学用时已达上限。');
          const deadline = AbortSignal.timeout(remaining);
          turnSignal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
        }
        return invokeWatchedCompletion(
          endpoint,
          body,
          options.provider,
          clientRequestId,
          hooks,
          options.transport,
          turnSignal,
          '智能体模型',
        );
      };
      const rawResult = options.requireDispatch && dispatch && !dispatchEachRequest ? await dispatch(send) : await send();
      await thinkingFlusher.flush();
      if ('rejectedHttpStatus' in rawResult) {
        return JSON.stringify(rawResult);
      }
      const completion = rawResult as Completion;
      if ('truncated' in completion && completion.truncated) {
        return JSON.stringify({
          truncated: true,
          ...(roundReportedModel ? { reportedModel: roundReportedModel } : {}),
          ...(completion.usage ? { usage: completion.usage } : {}),
        });
      }
      const toolCalls = 'toolCalls' in completion && Array.isArray(completion.toolCalls) ? completion.toolCalls : [];
      const rawContent = 'content' in completion && typeof completion.content === 'string'
        ? publicAssistantContent(completion.content).trim()
        : '';
      const content = spec.transformStreamText ? spec.transformStreamText(rawContent) : rawContent;
      if (!toolCalls.length && options.sink?.onTextDelta && content.length > emittedDelta.length && content.startsWith(emittedDelta)) {
        const tail = content.slice(emittedDelta.length);
        emittedDelta = content;
        await options.sink.onTextDelta(tail);
      }
      return JSON.stringify({
        ...(roundReportedModel ? { reportedModel: roundReportedModel } : {}),
        ...(completion.usage ? { usage: completion.usage } : {}),
        ...(toolCalls.length ? { toolCalls } : { content }),
        ...(completion.providerTurn ? { providerTurn: completion.providerTurn } : {}),
      });
    };

    const raw = options.effectLedger
      ? await options.effectLedger.runEffect(
          {
            index: roundBase,
            provider: endpoint,
            model: profile.model,
            requestDigest: hash(JSON.stringify({ endpoint, body })),
            ...(options.effectMetadata ?? {}),
          },
          executeInvoke,
        )
      : await executeInvoke(`${baseRequestId}-${requestTag}`);

    const parsed = JSON.parse(raw) as {
      rejectedHttpStatus?: number;
      rejectedReason?: string;
      truncated?: boolean;
      reportedModel?: string;
      usage?: Completion['usage'];
      toolCalls?: FunctionCall[];
      calls?: FunctionCall[];
      content?: string;
      message?: string;
      providerTurn?: ProviderTurn;
    };
    if (parsed.rejectedHttpStatus !== undefined) {
      try {
        checkProviderOutcome(parsed);
      } catch (outcomeErr) {
        if (outcomeErr instanceof Error) {
          (outcomeErr as Error & { httpStatus?: number }).httpStatus = parsed.rejectedHttpStatus;
        }
        throw outcomeErr;
      }
    }
    if (spec.verifyModelFamily && parsed.reportedModel) {
      verifyTeachingModel(parsed.reportedModel, options.provider.apiKey, profile.model);
    }
    usage.add({ model: parsed.reportedModel, ...(parsed.usage ? { usage: parsed.usage } : {}) });
    syncUsageToState();
    await spec.onModelAccepted?.(managed, state);
    return {
      truncated: parsed.truncated === true,
      content: parsed.content ?? parsed.message ?? '',
      toolCalls: parsed.toolCalls ?? parsed.calls ?? [],
      providerTurn: parsed.providerTurn,
    };
  };

  const finishTurn = async (): Promise<AgentStepResult<TOutput>> => {
    completedTurn = true;
    const finalState = cloneState(state);
    const output = await spec.finalize(finalState, input);
    return { kind: 'done', result: { output, state: finalState, usage: usage.finish(now()) } };
  };

  try {
    while (state.round < maxRounds) {
      if (options.signal?.aborted) throw new AgentError('aborted', '智能体运行已取消。');
      const round = state.round;
      let roundBase = state.effectBase ?? round * stride;
      const advanceRound = (toolCount: number) => {
        state.round += 1;
        state.effectBase = roundBase + Math.max(stride, toolCount + 2);
      };
      const activeSet = new Set(state.activeDiscoveredTools);
      const definitions = state.toolsEnabled && toolRegistry ? toolRegistry.definitions(activeSet) : [];
      const allowTools = state.toolsEnabled && definitions.length > 0 && state.toolCallCount < toolCallBudget;

      let turn: Awaited<ReturnType<typeof invokeModelRound>>;
      try {
        turn = await invokeModelRound(roundBase, allowTools, definitions, round === 0 ? 'init' : `step-${round}`);
      } catch (rawError) {
        const err = mapTransportErrorToAgentError(rawError);
        const httpStatus = typeof (rawError as { httpStatus?: unknown })?.httpStatus === 'number'
          ? (rawError as { httpStatus: number }).httpStatus
          : undefined;
        if (round === 0 && allowTools && spec.fallbackToJsonOnTool400 !== false &&
            err.code === 'model_unavailable' && (httpStatus === 400 || /HTTP 400\b/.test(err.message))) {
          state.toolsEnabled = false;
          if (spec.toollessSystemAppend && state.messages[0]?.role === 'system') {
            state.messages[0] = { ...state.messages[0], content: `${state.messages[0].content}\n\n${spec.toollessSystemAppend}` };
          }
          roundBase += 1;
          state.effectBase = roundBase;
          turn = await invokeModelRound(roundBase, false, [], 'init-notools');
        } else if (state.usedTools && state.midFlowRetries < maxMidFlowRetries && !options.signal?.aborted &&
            (err.code === 'model_failed' || err.code === 'timeout' ||
             (err.code === 'model_unavailable' && !/HTTP 40[01234]\b|余额|额度|权限|鉴权|密钥|无效|未配置/.test(err.message)))) {
          state.midFlowRetries += 1;
          state.messages.push({ role: 'user', content: '上一轮响应未能完整传回，已保存的工具进展保留有效。请继续完成剩余步骤。' });
          advanceRound(0);
          if (options.stepMode === 'single_step') return { kind: 'continue', state: cloneState(state) };
          continue;
        } else {
          throw err;
        }
      }

      state.lastText = turn.content;
      state.lastTruncated = turn.truncated;

      if (turn.toolCalls.length > 0) {
        if (!allowTools || !toolRegistry || state.toolCallCount + turn.toolCalls.length > toolCallBudget) {
          throw new AgentError('budget_exceeded', '本轮工具调用次数超过预算上限。');
        }
        state.usedTools = true;
        state.toolCallCount += turn.toolCalls.length;
        state.messages.push({
          role: 'assistant',
          content: turn.content || null,
          tool_calls: turn.toolCalls,
          ...(turn.providerTurn ? { providerTurn: turn.providerTurn } : {}),
        });

        await options.sink?.onProgress?.({ phase: 'checking' });

        const calls = turn.toolCalls.map(call => {
          let args: unknown;
          try { args = JSON.parse(call.function.arguments); } catch { /* Report malformed arguments as a tool result. */ }
          return { call, parsedArgs: isRecord(args) ? args : null };
        });
        const runOneCall = async ({ call, parsedArgs }: typeof calls[number], position: number, priorRead?: Promise<unknown>): Promise<ToolExecutionOutput & { summary: string }> => {
          const name = call.function.name;
          const toolSpec = toolRegistry.get(name);
          const label = toolSpec?.label ?? `调用工具 · ${name}`;
          const argSummary = parsedArgs && toolSpec?.summarizeArgs?.(parsedArgs);
          const stepId = `${round}:${call.id}`;
          const startedAt = now();
          await options.sink?.onToolStart?.({ id: stepId, name, label, ...(argSummary ? { summary: argSummary } : {}) });

          const execInner = async (): Promise<ToolExecutionOutput & { summary: string }> => {
            if (!parsedArgs) return {
              content: JSON.stringify({ ok: false, code: 'invalid_args', field: 'arguments', message: '工具参数必须是合法的 JSON 对象。' }),
              summary: '工具参数无效',
              isError: true,
            };
            if (name === 'find_tools') {
              const found = await toolRegistry.findTools(parsedArgs.query);
              for (const matched of found.matchedNames) {
                if (!state.activeDiscoveredTools.includes(matched)) state.activeDiscoveredTools.push(matched);
              }
              return { content: found.content, summary: found.summary };
            }
            if (name === callDiscoveredToolName) {
              const targetName = typeof parsedArgs.tool === 'string' ? parsedArgs.tool : '';
              const targetArgs = parsedArgs.arguments;
              const targetSpec = targetName ? toolRegistry.get(targetName) : undefined;
              if (targetSpec?.discoverable && !activeSet.has(targetName)) {
                return {
                  content: JSON.stringify({
                    ok: false,
                    code: 'tool_unavailable',
                    message: `工具 ${targetName} 尚未在本轮通过 find_tools 授权。`,
                    next: { tool: 'find_tools', args: { query: targetName } },
                  }),
                  summary: `工具未授权 · ${targetName}`,
                  isError: true,
                };
              }
              const stepIndex = roundBase + position + 1;
              const invokeProxy = async () => invokeDiscoveredTool(toolRegistry, parsedArgs.tool, targetArgs, {
                round,
                step: stepIndex,
                callId: call.id,
                priorRead: priorRead ?? Promise.resolve(),
                ...(options.signal ? { signal: options.signal } : {}),
                ...(options.effectLedger ? { effectLedger: options.effectLedger } : {}),
                archive,
              });
              let out: ToolExecutionOutput;
              if (options.effectLedger && targetSpec && targetSpec.journaled !== false) {
                const digest = hash(JSON.stringify({ name: targetName, args: targetArgs, round }));
                const saved = await options.effectLedger.runEffect(
                  { index: stepIndex, provider: `tool:${targetName}`, model: profile.model, requestDigest: digest },
                  async () => JSON.stringify(await invokeProxy()),
                );
                out = JSON.parse(saved) as ToolExecutionOutput;
              } else {
                out = await invokeProxy();
              }
              const innerSummary = out.summary
                ?? (isRecord(targetArgs) ? targetSpec?.summarizeResult?.(targetArgs, out.content) : undefined)
                ?? `${targetSpec?.label ?? label} · ${safeSlice(out.content, 120)}`;
              return { ...out, summary: innerSummary };
            }
            if (!toolSpec || (toolSpec.discoverable && !activeSet.has(name))) {
              return {
                content: JSON.stringify({
                  ok: false,
                  code: 'tool_unavailable',
                  message: toolSpec?.discoverable
                    ? `工具 ${name} 须经 call_discovered_tool 代理调用（先由 find_tools 授权）。`
                    : `当前回合未开放工具 ${name}。`,
                  next: { tool: 'find_tools', args: { query: name } },
                }),
                summary: `工具不可用 · ${name}`,
                isError: true,
              };
            }
            const stepIndex = roundBase + position + 1;
            const invokeTool = async () => {
              const typedArgs = toolSpec.parseArgs ? toolSpec.parseArgs(parsedArgs) : parsedArgs;
              const rawOut = await toolSpec.execute(typedArgs, {
                round,
                step: stepIndex,
                callId: call.id,
                priorRead: priorRead ?? Promise.resolve(),
                ...(options.signal ? { signal: options.signal } : {}),
                ...(options.effectLedger ? { effectLedger: options.effectLedger } : {}),
                archive,
              });
              return typeof rawOut === 'string' ? { content: rawOut } : rawOut;
            };

            let out: ToolExecutionOutput;
            if (options.effectLedger && name !== 'open_tool_result' && toolSpec.journaled !== false) {
              const digest = hash(JSON.stringify({ name, args: parsedArgs, round }));
              const saved = await options.effectLedger.runEffect(
                { index: stepIndex, provider: `tool:${name}`, model: profile.model, requestDigest: digest },
                async () => JSON.stringify(await invokeTool()),
              );
              out = JSON.parse(saved) as ToolExecutionOutput;
            } else {
              out = await invokeTool();
            }

            const summary = out.summary ?? toolSpec.summarizeResult?.(parsedArgs, out.content) ?? `${label} · ${safeSlice(out.content, 120)}`;
            return { ...out, summary };
          };

          try {
            const result = !parsedArgs || name === 'find_tools' || !recovery ? await execInner() : await recovery.run(name, parsedArgs, execInner);
            const status = toolResultStatus(result.content, result.isError);
            const doneSummary = argSummary ?? result.summary.split('\n')[0]?.trim().slice(0, 80);
            await options.sink?.onToolEnd?.({
              id: stepId,
              name,
              label,
              ...(doneSummary ? { summary: doneSummary } : {}),
              status,
              durationMs: Math.max(0, now() - startedAt),
            });
            return result;
          } catch (error) {
            await options.sink?.onToolEnd?.({
              id: stepId,
              name,
              label,
              ...(argSummary ? { summary: argSummary } : {}),
              status: 'error',
              durationMs: Math.max(0, now() - startedAt),
            });
            throw error;
          }
        };

        await executeToolBatch(calls, {
          readLimit: 4,
          ...(options.legacyReadOrder ? { legacyReadOrder: true } : {}),
          access: ({ call, parsedArgs }) => {
            const name = call.function.name;
            if (!parsedArgs || name === 'find_tools' || name === 'open_tool_result') return 'read';
            if (name === callDiscoveredToolName) {
              const target = typeof parsedArgs.tool === 'string' ? parsedArgs.tool : '';
              return target && isRecord(parsedArgs.arguments) ? toolRegistry.accessFor(target, parsedArgs.arguments) : 'serial';
            }
            return toolRegistry.accessFor(name, parsedArgs);
          },
          execute: runOneCall,
          append({ call }, result) {
            state.trace.push(result.summary);
            state.messages.push({
              role: 'tool',
              tool_call_id: call.id,
              name: call.function.name,
              content: result.content,
              ...(result.image ? { image: result.image } : {}),
            });
          },
        });

        const steers = await pollSteerWithLedger(roundBase, round, turn.toolCalls.length);
        for (const steer of steers) {
          state.messages.push({ role: 'user', content: steer.text });
        }

        await options.onCheckpoint?.(cloneState(state));
        if (spec.isComplete?.(state, input)) return await finishTurn();
        advanceRound(turn.toolCalls.length);
        if (options.stepMode === 'single_step') return { kind: 'continue', state: cloneState(state) };
        continue;
      }

      // Check mid-turn steer that arrived while generating text before exiting.
      const lateSteers = await pollSteerWithLedger(roundBase, round, 0);
      if (lateSteers.length > 0) {
        if (turn.content.trim()) state.messages.push({ role: 'assistant', content: turn.content });
        for (const steer of lateSteers) state.messages.push({ role: 'user', content: steer.text });
        advanceRound(0);
        if (options.stepMode === 'single_step') return { kind: 'continue', state: cloneState(state) };
        continue;
      }

      const nudge = state.nudges < maxNudges ? (await spec.needsMoreWork?.(state, input)) ?? null : null;
      if (nudge) {
        state.nudges += 1;
        if (turn.content.trim()) state.messages.push({ role: 'assistant', content: safeSlice(turn.content, 4_000) });
        state.messages.push({ role: 'user', content: nudge });
        advanceRound(0);
        if (options.stepMode === 'single_step') return { kind: 'continue', state: cloneState(state) };
        continue;
      }

      const followUps = await steering.pollFollowUp();
      if (followUps.length > 0) {
        if (turn.content.trim()) state.messages.push({ role: 'assistant', content: turn.content });
        for (const entry of followUps) state.messages.push({ role: 'user', content: entry.text });
        advanceRound(0);
        if (options.stepMode === 'single_step') return { kind: 'continue', state: cloneState(state) };
        continue;
      }

      return await finishTurn();
    }

    return await finishTurn();
  } finally {
    if (ownsRegistration && (completedTurn || options.stepMode !== 'single_step')) {
      registry.unregisterTurn(turnId);
    }
  }
}

export async function runAgent<TInput, TOutput>(
  spec: AgentSpec<TInput, TOutput>,
  input: TInput,
  options: AgentRunOptions,
): Promise<AgentRunResult<TOutput>> {
  let state: AgentTurnState | null = options.resumeState ?? null;
  while (true) {
    const step = await runAgentStep(state, spec, input, { ...options, stepMode: 'full' });
    if (step.kind === 'done') return step.result;
    state = step.state;
  }
}
