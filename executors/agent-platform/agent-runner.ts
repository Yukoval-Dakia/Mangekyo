import { createHash, randomUUID } from 'node:crypto';
import {
  checkAndRecordDoomLoop, createDoomLoopState,
  type AgentRoundTelemetry, type ArchivedHandleSnapshot, type CompactionCheckpoint,
  type DoomLoopConfig, type DoomLoopState, type SteeringAdapter, type SteeringChannel,
  type SteeringEntry, type SteeringKind, type StreamEventSink, type ToolCallTelemetry,
} from '@mangekyo/contracts/agent-harness';
import { createToolError } from '@mangekyo/contracts/tool-error';
import {
  checkProviderOutcome, inferModelCapabilities, invokeWatchedCompletion, LlmTransportError, profileFor, providerEndpoint, providerIdentifier,
  providerProtocol, publicAssistantContent, resolveModelMaxOutputTokens, verifyTeachingModel,
  type ChatContentPart, type Completion, type CompletionTransport, type FunctionCall, type ProviderHooks,
  type ProviderTurn, type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
import { manageCommittedContextWindow, type ContextCompactor } from './context-manager.ts';
import { AgentError, isRecord, mapTransportErrorToAgentError, safeSlice, UsageAggregator, type AgentUsage } from './sanitize-kit.ts';
import type { SkillRegistry } from './skill-registry.ts';
import {
  callDiscoveredToolName, createRecoveryGuard, createToolResultArchive, executeToolBatch, invokeDiscoveredTool,
  ToolRegistry, validateToolSpecArgs,
  type EffectLedgerPort, type ToolContext, type ToolExecutionOutput, type ToolImage,
} from './tool-registry.ts';

export type { EffectLedgerPort, EffectLedgerRequest } from './tool-registry.ts';
export type { SteeringAdapter, SteeringChannel, SteeringEntry, SteeringKind, StreamEventSink } from '@mangekyo/contracts/agent-harness';

type RegisteredTurn = {
  readonly steerQueue: SteeringEntry[]; readonly followUpQueue: SteeringEntry[];
  readonly seenIds: Set<string>; adapter: SteeringAdapter | undefined;
};

export class TurnSteeringRegistry {
  private readonly turns = new Map<string, RegisteredTurn>();

  registerTurn(turnId: string, adapter?: SteeringAdapter): SteeringChannel {
    let entry = this.turns.get(turnId);
    if (!entry) this.turns.set(turnId, (entry = { steerQueue: [], followUpQueue: [], seenIds: new Set(), adapter }));
    else if (adapter && !entry.adapter) entry.adapter = adapter;
    return this.channelFor(turnId);
  }
  unregisterTurn(turnId: string): void { this.turns.delete(turnId); }
  hasTurn(turnId: string): boolean { return this.turns.has(turnId); }

  async enqueue(
    turnId: string, kind: SteeringKind, id: string, text: string, options?: { readonly allowPreRegister?: boolean },
  ): Promise<{ readonly accepted: boolean; readonly deduplicated?: boolean }> {
    const clean = text.trim();
    if (!clean) return { accepted: false };
    let turn = this.turns.get(turnId);
    if (!turn) {
      if (!options?.allowPreRegister) return { accepted: false };
      this.turns.set(turnId, (turn = { steerQueue: [], followUpQueue: [], seenIds: new Set(), adapter: undefined }));
    }
    if (turn.seenIds.has(id)) return { accepted: true, deduplicated: true };
    turn.seenIds.add(id);
    const entry: SteeringEntry = { id, text: clean, kind, createdAt: Date.now() };
    (kind === 'steer' ? turn.steerQueue : turn.followUpQueue).push(entry);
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
      if (!turn) return [];
      const queue = kind === 'steer' ? turn.steerQueue : turn.followUpQueue;
      const out = queue.splice(0, queue.length);
      if (turn.adapter?.poll) {
        for (const item of await turn.adapter.poll(turnId, kind)) {
          if (turn.seenIds.has(item.id)) continue;
          turn.seenIds.add(item.id);
          out.push(item);
        }
      }
      return out;
    };
    return { pollSteer: () => drain('steer'), pollFollowUp: () => drain('follow_up') };
  }
}

export const globalTurnSteeringRegistry = new TurnSteeringRegistry();

export type AgentTurnMessage =
  | { readonly role: 'system'; readonly content: string; readonly cache?: 'static' | 'dynamic' }
  | { readonly role: 'user'; readonly content: string | readonly ChatContentPart[] }
  | {
      readonly role: 'assistant'; readonly content: string | null;
      readonly tool_calls?: FunctionCall[]; readonly providerTurn?: ProviderTurn; readonly reasoningContent?: string;
    }
  | {
      readonly role: 'tool'; readonly tool_call_id: string; readonly content: string;
      readonly name?: string; readonly image?: ToolImage; readonly is_error?: boolean;
    };

export type AgentHarnessHooks = {
  readonly beforeModelCall?: (ctx: { readonly round: number; readonly messages: readonly AgentTurnMessage[]; readonly state: AgentTurnState }) => void | Promise<void>;
  readonly afterModelCall?: (ctx: { readonly round: number; readonly telemetry: AgentRoundTelemetry; readonly state: AgentTurnState }) => void | Promise<void>;
  readonly beforeToolCall?: (ctx: {
    readonly round: number; readonly name: string; readonly args: Record<string, unknown>; readonly state: AgentTurnState;
  }) => void | { readonly block: true; readonly reason: string } | Promise<void | { readonly block: true; readonly reason: string }>;
  readonly afterToolCall?: (ctx: {
    readonly round: number; readonly name: string; readonly args: Record<string, unknown>;
    readonly result: ToolExecutionOutput; readonly durationMs: number; readonly state: AgentTurnState;
  }) => void | Promise<void>;
  readonly onCompaction?: (ctx: {
    readonly round: number; readonly checkpoint: CompactionCheckpoint; readonly compactedMessages: number; readonly state: AgentTurnState;
  }) => void | Promise<void>;
};

export type AgentTurnState = {
  readonly turnId: string; round: number; effectBase?: number; messages: AgentTurnMessage[]; trace: string[];
  toolCallCount: number; nudges: number; midFlowRetries: number; continuations?: number; toolsEnabled: boolean;
  activeDiscoveredTools: string[]; activatedSkills?: string[]; archivedResults?: Record<string, ArchivedHandleSnapshot>;
  doomLoop?: DoomLoopState; compaction?: CompactionCheckpoint; roundTelemetry?: AgentRoundTelemetry[];
  inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number;
  reportedModel?: string; lastText: string; lastTruncated: boolean; usedTools: boolean; readonly startedAtMs: number;
};

export type AgentSpec<TInput, TOutput> = {
  readonly id: string; readonly cacheTtl?: '5m' | '1h'; readonly maxRounds?: number;
  readonly toolCallBudget?: number; readonly strictToolBudget?: boolean; readonly stride?: number;
  readonly maxTokens?: number; readonly resolveMaxTokens?: (state: AgentTurnState, input: TInput) => number;
  readonly maxNudges?: number; readonly maxMidFlowRetries?: number; readonly maxContinuations?: number;
  readonly fallbackToJsonOnTool400?: boolean; readonly toollessSystemAppend?: string;
  readonly verifyModelFamily?: boolean; readonly parallelToolCalls?: boolean;
  readonly doomLoop?: DoomLoopConfig | false; readonly compactor?: ContextCompactor; readonly hooks?: AgentHarnessHooks;
  readonly skills?: SkillRegistry | ((input: TInput) => SkillRegistry | Promise<SkillRegistry>);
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
  readonly provider: TeachingProvider; readonly turnId?: string; readonly requestId?: string;
  readonly stepMode?: 'full' | 'single_step'; readonly steering?: SteeringChannel;
  readonly steeringRegistry?: TurnSteeringRegistry; readonly effectLedger?: EffectLedgerPort;
  readonly effectMetadata?: Record<string, unknown>; readonly requireDispatch?: boolean | 'each-request';
  readonly legacyReadOrder?: boolean; readonly turnTimeoutMs?: number; readonly transport?: CompletionTransport;
  readonly signal?: AbortSignal; readonly ttftMs?: number; readonly idleMs?: number;
  readonly maxTokens?: number; readonly maxReplyChars?: number; readonly maxContinuations?: number;
  readonly useRecoveryGuard?: boolean; readonly validateToolArgs?: boolean;
  readonly doomLoop?: DoomLoopConfig | false; readonly compactor?: ContextCompactor; readonly hooks?: AgentHarnessHooks;
  readonly thinkingConfig?: { readonly maxTotalChars?: number; readonly flushChars?: number; readonly flushIntervalMs?: number };
  readonly sink?: StreamEventSink; readonly onCheckpoint?: (state: AgentTurnState) => void | Promise<void>;
  readonly now?: () => number; readonly resumeState?: AgentTurnState;
};

export type AgentRunResult<TOutput> = { readonly output: TOutput; readonly state: AgentTurnState; readonly usage: AgentUsage };
export type AgentStepResult<TOutput> =
  | { readonly kind: 'continue'; readonly state: AgentTurnState }
  | { readonly kind: 'done'; readonly result: AgentRunResult<TOutput> };

export class ThinkingFlusher {
  private buffer = '';
  private lastPush = 0;
  private emitted = 0;
  private roundStarted = false;
  private readonly cfg: { readonly max: number; readonly chars: number; readonly ms: number; readonly emit?: (delta: string) => void | Promise<void> };

  constructor(options: {
    readonly maxTotalChars?: number; readonly flushChars?: number;
    readonly flushIntervalMs?: number; readonly onThinking?: (delta: string) => void | Promise<void>;
  }) {
    this.cfg = {
      max: options.maxTotalChars ?? 32_000, chars: options.flushChars ?? 48,
      ms: options.flushIntervalMs ?? 80, ...(options.onThinking ? { emit: options.onThinking } : {}),
    };
  }
  beginRound(): void { this.roundStarted = false; }
  async push(delta: string): Promise<void> {
    if (!delta || !this.cfg.emit || this.emitted >= this.cfg.max) return;
    if (!this.roundStarted && this.emitted > 0) this.buffer += '\n\n';
    this.roundStarted = true;
    this.buffer += delta;
    if (this.buffer.length >= this.cfg.chars || Date.now() - this.lastPush >= this.cfg.ms) await this.flush();
  }
  async flush(): Promise<void> {
    if (!this.buffer || !this.cfg.emit) { this.buffer = ''; return; }
    const chunk = this.buffer.slice(0, Math.max(0, this.cfg.max - this.emitted));
    this.buffer = '';
    if (!chunk) return;
    this.emitted += chunk.length;
    this.lastPush = Date.now();
    await this.cfg.emit(chunk);
  }
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function wireMessagesFor(messages: readonly AgentTurnMessage[], protocol: 'openai' | 'anthropic'): unknown[] {
  if (protocol === 'anthropic') return [...messages];
  const out: unknown[] = [];
  let pendingImages: ChatContentPart[] = [];
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === 'user') { lastUserIdx = i; break; }
  }
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role === 'system') {
      out.push({ role: 'system', content: msg.content, ...(msg.cache ? { cache: msg.cache } : {}) });
    } else if (msg.role === 'assistant') {
      out.push({
        role: 'assistant', content: msg.content,
        ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}),
        ...(i > lastUserIdx && msg.reasoningContent ? { reasoning_content: msg.reasoningContent } : {}),
      });
    } else if (msg.role === 'tool') {
      const { image, is_error: _isError, ...rest } = msg;
      out.push(rest);
      if (image) {
        pendingImages.push(
          { type: 'text', text: `工具 ${msg.tool_call_id} 返回的图像结果` },
          { type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.data}` } },
        );
      }
      if (pendingImages.length && messages[i + 1]?.role !== 'tool') {
        out.push({ role: 'user', content: pendingImages });
        pendingImages = [];
      }
    } else out.push(msg);
  }
  return out;
}

function parseToolOutcomeMeta(content: string, explicitError?: boolean): { readonly status: 'done' | 'error'; readonly errorCode?: string } {
  if (content.trim().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(content);
      if (isRecord(parsed) && (parsed.ok === false || parsed.state === 'rejected' || typeof parsed.error === 'string')) {
        return { status: 'error', errorCode: typeof parsed.code === 'string' ? parsed.code : typeof parsed.error === 'string' ? parsed.error : 'tool_error' };
      }
    } catch { /* plain text output */ }
  }
  return explicitError ? { status: 'error', errorCode: 'tool_error' } : { status: 'done' };
}

const isFatalToolError = (error: unknown, signal?: AbortSignal): boolean =>
  Boolean(signal?.aborted) || error instanceof LlmTransportError || error instanceof AgentError
  || (error instanceof Error && (error.name === 'AbortError' || error.name === 'ChangedEvidence' || /evidence_scope|access_revoked/i.test(error.message)));

const cloneState = (state: AgentTurnState): AgentTurnState => ({
  ...state,
  messages: [...state.messages],
  trace: [...state.trace],
  activeDiscoveredTools: [...state.activeDiscoveredTools],
  ...(state.activatedSkills ? { activatedSkills: [...state.activatedSkills] } : {}),
  ...(state.archivedResults ? { archivedResults: { ...state.archivedResults } } : {}),
  ...(state.doomLoop ? { doomLoop: { ...state.doomLoop, signatureRounds: { ...state.doomLoop.signatureRounds } } } : {}),
  ...(state.roundTelemetry ? { roundTelemetry: [...state.roundTelemetry] } : {}),
});

export async function runAgentStep<TInput, TOutput>(
  stateInput: AgentTurnState | null, spec: AgentSpec<TInput, TOutput>, input: TInput, options: AgentRunOptions,
): Promise<AgentStepResult<TOutput>> {
  const now = options.now ?? (() => Date.now());
  const profile = profileFor(options.provider), protocol = providerProtocol(options.provider), endpoint = providerEndpoint(options.provider);
  const capabilities = options.provider.capabilities ?? inferModelCapabilities(profile.model);
  const turnId = stateInput?.turnId ?? options.turnId ?? `${spec.id}-${randomUUID()}`;
  const baseRequestId = (options.requestId ?? turnId).replace(/[^\x21-\x7e]/g, '').slice(0, 480) || `${spec.id}-${randomUUID()}`;

  const registry = options.steeringRegistry ?? globalTurnSteeringRegistry;
  const ownsRegistration = !options.steering && !registry.hasTurn(turnId);
  const steering = options.steering ?? registry.registerTurn(turnId);
  let completedTurn = false;

  const roundActivatedSkills: string[] = [];
  let toolRegistry = spec.tools ? await spec.tools(input) : undefined;
  const skillRegistry = typeof spec.skills === 'function' ? await spec.skills(input) : spec.skills;
  if (skillRegistry) {
    toolRegistry ??= new ToolRegistry({ includeFindTools: false, includeOpenResult: false });
    for (const tool of skillRegistry.createTools({
      onSkillActivated: name => { if (!roundActivatedSkills.includes(name)) roundActivatedSkills.push(name); },
    })) {
      if (!toolRegistry.has(tool.name)) toolRegistry.register(tool);
    }
  }

  const maxRounds = spec.maxRounds ?? 20, toolCallBudget = spec.toolCallBudget ?? 12, stride = spec.stride ?? 16;
  const maxNudges = spec.maxNudges ?? 2, maxMidFlowRetries = spec.maxMidFlowRetries ?? 1;
  const maxContinuations = options.maxContinuations ?? spec.maxContinuations ?? 0;
  const maxReplyChars = options.maxReplyChars ?? 64_000;
  const doomLoopCfg = options.doomLoop !== undefined ? options.doomLoop : spec.doomLoop;
  const compactor = options.compactor ?? spec.compactor;
  const hookList = [spec.hooks, options.hooks].filter((h): h is AgentHarnessHooks => Boolean(h));

  const state: AgentTurnState = stateInput
    ? cloneState(stateInput)
    : {
        turnId, round: 0, messages: await spec.buildInitialMessages(input), trace: [],
        toolCallCount: 0, nudges: 0, midFlowRetries: 0, continuations: 0,
        toolsEnabled: Boolean(toolRegistry), activeDiscoveredTools: [], activatedSkills: [],
        doomLoop: createDoomLoopState(), roundTelemetry: [],
        lastText: '', lastTruncated: false, usedTools: false, startedAtMs: now(),
      };
  state.doomLoop ??= createDoomLoopState();
  state.activatedSkills ??= [];
  state.roundTelemetry ??= [];
  state.continuations ??= 0;

  const archive = createToolResultArchive(state.archivedResults);
  const recovery = options.useRecoveryGuard === false ? null : createRecoveryGuard(toolRegistry);
  const usage = new UsageAggregator(profile.model, state.startedAtMs);
  if (stateInput) usage.addRaw(state);
  const syncUsageToState = () => {
    const { reportedModel, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = usage.finish(now());
    if (reportedModel) state.reportedModel = reportedModel;
    if (inputTokens !== undefined) state.inputTokens = inputTokens;
    if (outputTokens !== undefined) state.outputTokens = outputTokens;
    if (cacheReadTokens !== undefined) state.cacheReadTokens = cacheReadTokens;
    if (cacheCreationTokens !== undefined) state.cacheCreationTokens = cacheCreationTokens;
  };

  const thinkingFlusher = new ThinkingFlusher({
    ...options.thinkingConfig,
    ...(options.sink?.onThinking ? { onThinking: options.sink.onThinking } : {}),
  });

  const pollSteerWithLedger = async (roundBase: number, round: number, toolCount: number, includeFollowUp = false) => {
    const run = async () => ({ steers: await steering.pollSteer(), followUps: includeFollowUp ? await steering.pollFollowUp() : [] });
    if (!options.effectLedger || (!options.steering && !options.turnId)) return run();
    const raw = await options.effectLedger.runEffect(
      {
        index: roundBase + Math.max(stride - 1, toolCount + 1), provider: 'turn:steer', model: profile.model,
        requestDigest: hash(JSON.stringify({ round, messages: state.messages.length, includeFollowUp })),
      },
      async () => JSON.stringify(await run()),
    );
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return { steers: parsed as SteeringEntry[], followUps: [] };
    if (!isRecord(parsed)) return { steers: [], followUps: [] };
    return {
      steers: Array.isArray(parsed.steers) ? (parsed.steers as SteeringEntry[]) : [],
      followUps: Array.isArray(parsed.followUps) ? (parsed.followUps as SteeringEntry[]) : [],
    };
  };

  const pollFollowUpWithLedger = async (roundBase: number, round: number): Promise<readonly SteeringEntry[]> => {
    if (!options.effectLedger || (!options.steering && !options.turnId)) return steering.pollFollowUp();
    const raw = await options.effectLedger.runEffect(
      { index: roundBase + Math.max(stride - 2, 2), provider: 'turn:follow_up', model: profile.model, requestDigest: hash(JSON.stringify({ turnId, round })) },
      async () => JSON.stringify(await steering.pollFollowUp()),
    );
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SteeringEntry[]) : [];
  };
  const runJournaledTool = async (
    name: string, args: unknown, round: number, stepIndex: number, journaled: boolean, run: () => Promise<ToolExecutionOutput>,
  ): Promise<ToolExecutionOutput> => {
    if (!options.effectLedger || !journaled) return run();
    const raw = await options.effectLedger.runEffect(
      { index: stepIndex, provider: `tool:${name}`, model: profile.model, requestDigest: hash(JSON.stringify({ name, args, round })) },
      async () => JSON.stringify(await run()),
    );
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) && typeof parsed.content === 'string' ? (parsed as ToolExecutionOutput) : { content: raw };
  };

  const invokeModelRound = async (
    roundBase: number, allowTools: boolean, definitions: ReturnType<ToolRegistry['definitions']>, requestTag: string,
  ) => {
    const roundStartedAt = now();
    let firstActivityAt: number | undefined;
    const markActivity = () => { if (firstActivityAt === undefined) firstActivityAt = now(); };

    const prepared = spec.transformContext ? await spec.transformContext([...state.messages], state) : [...state.messages];
    const committed = await manageCommittedContextWindow(prepared, {
      capabilities, round: state.round,
      ...(state.compaction ? { checkpoint: state.compaction } : {}),
      ...(compactor ? { compactor } : {}),
    });
    const compactedThisRound = committed.compactedMessages > 0 && committed.checkpoint !== undefined;
    if (compactedThisRound && committed.checkpoint) {
      state.compaction = committed.checkpoint;
      for (const h of hookList) await h.onCompaction?.({ round: state.round, checkpoint: committed.checkpoint, compactedMessages: committed.compactedMessages, state });
    }
    const managed = committed.messages;
    for (const h of hookList) await h.beforeModelCall?.({ round: state.round, messages: managed, state });

    const wireMessages = wireMessagesFor(managed, protocol);
    const explicitCap = spec.resolveMaxTokens?.(state, input) ?? options.maxTokens ?? spec.maxTokens;
    const body = JSON.stringify({
      model: profile.model,
      max_tokens: resolveModelMaxOutputTokens(options.provider, { ...(explicitCap !== undefined ? { explicitCap } : {}), messages: wireMessages }),
      stream: true,
      ...(protocol === 'openai' ? { stream_options: { include_usage: true } } : {}),
      ...(profile.reasoningEffort !== 'default' ? { reasoning_effort: profile.reasoningEffort } : {}),
      ...(spec.cacheTtl ? { cache_ttl: spec.cacheTtl } : {}),
      ...(allowTools ? { tools: definitions, ...(spec.parallelToolCalls !== undefined ? { parallel_tool_calls: spec.parallelToolCalls } : {}) } : {}),
      messages: wireMessages,
    });

    const executeInvoke = async (clientRequestId: string, dispatch?: <T>(send: () => Promise<T>) => Promise<T>): Promise<string> => {
      if (options.requireDispatch && !dispatch) throw new AgentError('model_unavailable', '学习资料需要宿主复验后才能发送。');
      const dispatchEachRequest = options.requireDispatch === 'each-request' && !options.transport;
      let emittedDelta = '', lastProgressText = '', lastProgressAt = 0, sawTools = false;
      let roundReportedModel: string | undefined;
      thinkingFlusher.beginRound();
      const hooks: ProviderHooks = {
        allowTools,
        ...(dispatchEachRequest && dispatch ? { dispatchRequest: dispatch } : {}),
        ...(options.ttftMs !== undefined ? { ttftMs: options.ttftMs } : {}),
        ...(options.idleMs !== undefined ? { idleMs: options.idleMs } : {}),
        ...(options.sink?.onRetry ? { onRetry: options.sink.onRetry } : {}),
        onActivity: markActivity,
        model: reported => {
          const valid = spec.verifyModelFamily
            ? verifyTeachingModel(reported, options.provider.apiKey, profile.model)
            : providerIdentifier(reported, options.provider.apiKey);
          if (valid && valid !== roundReportedModel) {
            roundReportedModel = valid;
            void options.sink?.onModel?.(valid);
          }
        },
        thinking: delta => { markActivity(); return thinkingFlusher.push(delta); },
        toolCallsStart: async info => {
          markActivity();
          await thinkingFlusher.flush();
          if (!sawTools) {
            sawTools = true;
            await options.sink?.onProgress?.({ phase: 'reading' });
          }
          if (info?.id && info?.name) {
            await options.sink?.onToolStart?.({ id: `${state.round}:${info.id}`, name: info.name, label: toolRegistry?.get(info.name)?.label ?? `调用工具 · ${info.name}` });
          }
        },
        ...(options.sink?.onToolCallDelta ? {
          toolCallDelta: info => {
            sawTools = true;
            markActivity();
            return options.sink!.onToolCallDelta!({ id: `${state.round}:${info.id}`, name: info.name, arguments: info.arguments });
          },
        } : {}),
        content: async rawText => {
          if (sawTools) return;
          markActivity();
          await thinkingFlusher.flush();
          const cleaned = publicAssistantContent(rawText).trimStart();
          const visible = spec.transformStreamText ? spec.transformStreamText(cleaned) : cleaned;
          if (options.sink?.onProgress && Date.now() - lastProgressAt >= 80 && visible !== lastProgressText && visible.trim() && visible.length <= maxReplyChars) {
            lastProgressText = visible;
            lastProgressAt = Date.now();
            await options.sink.onProgress({ phase: 'replying', message: visible });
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
        return invokeWatchedCompletion(endpoint, body, options.provider, clientRequestId, hooks, options.transport, turnSignal, '智能体模型');
      };
      const rawResult = options.requireDispatch && dispatch && !dispatchEachRequest ? await dispatch(send) : await send();
      await thinkingFlusher.flush();
      if ('rejectedHttpStatus' in rawResult) return JSON.stringify(rawResult);
      const completion = rawResult as Completion;
      const rawContent = 'content' in completion && typeof completion.content === 'string' ? publicAssistantContent(completion.content).trim() : '';
      const content = spec.transformStreamText ? spec.transformStreamText(rawContent) : rawContent;
      if ('truncated' in completion && completion.truncated) {
        return JSON.stringify({
          truncated: true, ...(content ? { content } : {}),
          ...(roundReportedModel ? { reportedModel: roundReportedModel } : {}),
          ...(completion.reasoningContent ? { reasoningContent: completion.reasoningContent } : {}),
          ...(completion.usage ? { usage: completion.usage } : {}),
        });
      }
      const toolCalls = 'toolCalls' in completion && Array.isArray(completion.toolCalls) ? completion.toolCalls : [];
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
        ...(completion.reasoningContent ? { reasoningContent: completion.reasoningContent } : {}),
      });
    };

    const requestDigest = hash(JSON.stringify({ endpoint, body }));
    const raw = options.effectLedger
      ? await options.effectLedger.runEffect({ index: roundBase, provider: endpoint, model: profile.model, requestDigest, ...(options.effectMetadata ?? {}) }, executeInvoke)
      : await executeInvoke(`${baseRequestId}-${requestTag}`);

    const parsed = JSON.parse(raw) as {
      rejectedHttpStatus?: number; rejectedReason?: string; truncated?: boolean; reportedModel?: string;
      usage?: Completion['usage']; toolCalls?: FunctionCall[]; calls?: FunctionCall[];
      content?: string; message?: string; providerTurn?: ProviderTurn; reasoningContent?: string;
    };
    if (parsed.rejectedHttpStatus !== undefined) {
      try { checkProviderOutcome(parsed); } catch (outcomeErr) {
        if (outcomeErr instanceof Error) (outcomeErr as Error & { httpStatus?: number }).httpStatus = parsed.rejectedHttpStatus;
        throw outcomeErr;
      }
    }
    if (spec.verifyModelFamily && parsed.reportedModel) verifyTeachingModel(parsed.reportedModel, options.provider.apiKey, profile.model);
    usage.add({ model: parsed.reportedModel, ...(parsed.usage ? { usage: parsed.usage } : {}) });
    syncUsageToState();
    await spec.onModelAccepted?.(managed, state);
    const totalIn = parsed.usage?.cache_total_input_tokens ?? parsed.usage?.prompt_tokens, cacheRead = parsed.usage?.cache_read_input_tokens;
    return {
      truncated: parsed.truncated === true, content: parsed.content ?? parsed.message ?? '',
      toolCalls: parsed.toolCalls ?? parsed.calls ?? [], providerTurn: parsed.providerTurn, reasoningContent: parsed.reasoningContent,
      roundMeta: {
        startedAtMs: roundStartedAt, ttftMs: firstActivityAt !== undefined ? Math.max(0, firstActivityAt - roundStartedAt) : undefined,
        inputTokens: parsed.usage?.prompt_tokens, outputTokens: parsed.usage?.completion_tokens,
        cacheReadTokens: cacheRead, cacheCreationTokens: parsed.usage?.cache_creation_input_tokens,
        cacheHitRate: totalIn && totalIn > 0 && cacheRead !== undefined ? cacheRead / totalIn : undefined,
        compacted: compactedThisRound, prunedTools: committed.prunedToolMessages,
      },
    };
  };

  const recordRoundTelemetry = async (
    round: number, meta: Awaited<ReturnType<typeof invokeModelRound>>['roundMeta'],
    toolCalls: readonly ToolCallTelemetry[], activated: readonly string[],
  ) => {
    const telemetry: AgentRoundTelemetry = {
      round, startedAtMs: meta.startedAtMs, durationMs: Math.max(0, now() - meta.startedAtMs), toolCalls,
      ...(meta.ttftMs !== undefined ? { ttftMs: meta.ttftMs } : {}),
      ...(meta.inputTokens !== undefined ? { inputTokens: meta.inputTokens } : {}),
      ...(meta.outputTokens !== undefined ? { outputTokens: meta.outputTokens } : {}),
      ...(meta.cacheReadTokens !== undefined ? { cacheReadTokens: meta.cacheReadTokens } : {}),
      ...(meta.cacheCreationTokens !== undefined ? { cacheCreationTokens: meta.cacheCreationTokens } : {}),
      ...(meta.cacheHitRate !== undefined ? { cacheHitRate: meta.cacheHitRate } : {}),
      ...(meta.compacted ? { compacted: true } : {}),
      ...(meta.prunedTools > 0 ? { prunedTools: meta.prunedTools } : {}),
      ...(activated.length > 0 ? { activatedSkills: [...activated] } : {}),
    };
    state.roundTelemetry!.push(telemetry);
    for (const h of hookList) await h.afterModelCall?.({ round, telemetry, state });
  };

  const finishTurn = async (): Promise<AgentStepResult<TOutput>> => {
    completedTurn = true;
    const finalState = cloneState(state);
    return { kind: 'done', result: { output: await spec.finalize(finalState, input), state: finalState, usage: usage.finish(now()) } };
  };

  try {
    while (state.round < maxRounds) {
      if (options.signal?.aborted) throw new AgentError('aborted', '智能体运行已取消。');
      const round = state.round;
      roundActivatedSkills.length = 0;
      let roundBase = state.effectBase ?? round * stride;
      const stepOrContinue = (toolCount: number): AgentStepResult<TOutput> | null => {
        state.round += 1;
        state.effectBase = roundBase + Math.max(stride, toolCount + 2);
        return options.stepMode === 'single_step' ? { kind: 'continue', state: cloneState(state) } : null;
      };
      const activeSet = new Set(state.activeDiscoveredTools);
      const definitions = state.toolsEnabled && toolRegistry ? toolRegistry.definitions(activeSet) : [];
      const finalWrapUp = maxRounds >= 2 && round === maxRounds - 1 && state.usedTools;
      const allowTools = state.toolsEnabled && !finalWrapUp && definitions.length > 0 && state.toolCallCount < toolCallBudget;

      let turn: Awaited<ReturnType<typeof invokeModelRound>>;
      try {
        turn = await invokeModelRound(roundBase, allowTools, definitions, round === 0 ? 'init' : `step-${round}`);
      } catch (rawError) {
        const err = mapTransportErrorToAgentError(rawError);
        const httpStatus = typeof (rawError as { httpStatus?: unknown })?.httpStatus === 'number'
          ? (rawError as { httpStatus: number }).httpStatus : undefined;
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
          const next = stepOrContinue(0);
          if (next) return next;
          continue;
        } else throw err;
      }

      const prevPartial = state.lastTruncated && (state.continuations ?? 0) > 0 ? state.lastText : '';
      state.lastText = prevPartial && turn.content ? `${prevPartial}${turn.content}` : turn.content || prevPartial;
      state.lastTruncated = turn.truncated;

      if (turn.toolCalls.length > 0) {
        if (!allowTools || !toolRegistry) throw new AgentError('budget_exceeded', '本轮工具调用次数超过预算上限。');
        const remainingBudget = Math.max(0, toolCallBudget - state.toolCallCount);
        if (spec.strictToolBudget && turn.toolCalls.length > remainingBudget) {
          throw new AgentError('budget_exceeded', '本轮工具调用次数超过预算上限。');
        }
        state.usedTools = true;
        state.toolCallCount += Math.min(turn.toolCalls.length, remainingBudget);
        if (turn.toolCalls.length >= remainingBudget) state.toolsEnabled = false;

        state.messages.push({
          role: 'assistant', content: turn.content || null, tool_calls: turn.toolCalls,
          ...(turn.providerTurn ? { providerTurn: turn.providerTurn } : {}),
          ...(turn.reasoningContent ? { reasoningContent: turn.reasoningContent } : {}),
        });
        await options.sink?.onProgress?.({ phase: 'checking' });

        const calls = turn.toolCalls.map((call, idx) => {
          let args: unknown;
          try { args = JSON.parse(call.function.arguments); } catch { /* reported as invalid_args */ }
          return { call, parsedArgs: isRecord(args) ? args : null, overBudget: idx >= remainingBudget };
        });
        const roundToolTelemetry: ToolCallTelemetry[] = [];

        const runOneCall = async (
          { call, parsedArgs, overBudget }: (typeof calls)[number], position: number, priorRead?: Promise<unknown>,
        ): Promise<ToolExecutionOutput & { summary: string }> => {
          const name = call.function.name, toolSpec = toolRegistry.get(name);
          const label = toolSpec?.label ?? `调用工具 · ${name}`, argSummary = parsedArgs && toolSpec?.summarizeArgs?.(parsedArgs);
          const stepId = `${round}:${call.id}`, startedAt = now();
          await options.sink?.onToolStart?.({ id: stepId, name, label, ...(argSummary ? { summary: argSummary } : {}) });

          const makeCtx = (stepIndex: number): ToolContext => ({
            round, step: stepIndex, callId: call.id, priorRead: priorRead ?? Promise.resolve(), archive,
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.effectLedger ? { effectLedger: options.effectLedger } : {}),
          });
          const toolFail = (code: Parameters<typeof createToolError>[0], msg: string, summary: string, extra?: Parameters<typeof createToolError>[2]) =>
            ({ content: JSON.stringify(createToolError(code, msg, extra)), summary, isError: true as const });

          const execInner = async (): Promise<ToolExecutionOutput & { summary: string }> => {
            if (overBudget) return toolFail('limit_exceeded', '本轮工具预算已达上限，请直接基于已有结果完成答复。', '工具预算已满');
            if (!parsedArgs) return toolFail('invalid_args', '工具参数必须是合法的 JSON 对象。', '工具参数无效', { field: 'arguments' });
            for (const h of hookList) {
              const decision = await h.beforeToolCall?.({ round, name, args: parsedArgs, state });
              if (decision?.block) return toolFail('access_revoked', decision.reason, `钩子拦截 · ${name}`);
            }
            if (doomLoopCfg !== false && state.doomLoop && name !== 'open_tool_result') {
              const preLoop = checkAndRecordDoomLoop(state.doomLoop, round, name, parsedArgs, false, doomLoopCfg);
              if (preLoop.tripped) return toolFail('limit_exceeded', preLoop.reason ?? '触发防死循环熔断。', `死循环熔断 · ${name}`);
            }
            if (name === 'find_tools') {
              const found = await toolRegistry.findTools(parsedArgs.query);
              for (const matched of found.matchedNames) {
                if (!state.activeDiscoveredTools.includes(matched)) state.activeDiscoveredTools.push(matched);
              }
              return { content: found.content, summary: found.summary };
            }
            const stepIndex = roundBase + position + 1;
            if (name === callDiscoveredToolName) {
              const targetName = typeof parsedArgs.tool === 'string' ? parsedArgs.tool : '', targetArgs = parsedArgs.arguments;
              const targetSpec = targetName ? toolRegistry.get(targetName) : undefined;
              if (targetSpec?.discoverable && !activeSet.has(targetName)) {
                return toolFail('tool_unavailable', `工具 ${targetName} 尚未在本轮通过 find_tools 授权。`, `工具未授权 · ${targetName}`, {
                  next: { tool: 'find_tools', args: { query: targetName } },
                });
              }
              const out = await runJournaledTool(
                targetName, targetArgs, round, stepIndex, Boolean(targetSpec && targetSpec.journaled !== false),
                () => invokeDiscoveredTool(toolRegistry, parsedArgs.tool, targetArgs, makeCtx(stepIndex)),
              );
              return { ...out, summary: out.summary ?? (isRecord(targetArgs) ? targetSpec?.summarizeResult?.(targetArgs, out.content) : undefined) ?? `${targetSpec?.label ?? label} · ${safeSlice(out.content, 120)}` };
            }
            if (!toolSpec || (toolSpec.discoverable && !activeSet.has(name))) {
              const msg = toolSpec?.discoverable ? `工具 ${name} 须经 call_discovered_tool 代理调用（先由 find_tools 授权）。` : `当前回合未开放工具 ${name}。`;
              return toolFail('tool_unavailable', msg, `工具不可用 · ${name}`, { next: { tool: 'find_tools', args: { query: name } } });
            }
            if (options.validateToolArgs !== false) {
              const schemaErr = validateToolSpecArgs(toolSpec, parsedArgs);
              if (schemaErr) return { ...schemaErr, summary: `参数校验失败 · ${name}` };
            }
            const out = await runJournaledTool(
              name, parsedArgs, round, stepIndex, name !== 'open_tool_result' && toolSpec.journaled !== false,
              async () => {
                const rawOut = await toolSpec.execute(toolSpec.parseArgs ? toolSpec.parseArgs(parsedArgs) : parsedArgs, makeCtx(stepIndex));
                return typeof rawOut === 'string' ? { content: rawOut } : rawOut;
              },
            );
            return { ...out, summary: out.summary ?? toolSpec.summarizeResult?.(parsedArgs, out.content) ?? `${label} · ${safeSlice(out.content, 120)}` };
          };

          const emitEnd = async (result: ToolExecutionOutput & { summary: string }) => {
            const durationMs = Math.max(0, now() - startedAt);
            const meta = parseToolOutcomeMeta(result.content, result.isError);
            if (meta.status === 'error' && doomLoopCfg !== false && state.doomLoop && parsedArgs) {
              checkAndRecordDoomLoop(state.doomLoop, round, name, parsedArgs, true, doomLoopCfg);
            }
            roundToolTelemetry.push({ id: stepId, name, durationMs, status: meta.status, ...(meta.errorCode ? { errorCode: meta.errorCode } : {}) });
            for (const h of hookList) await h.afterToolCall?.({ round, name, args: parsedArgs ?? {}, result, durationMs, state });
            const endSummary = argSummary ?? result.summary.split('\n')[0]?.trim().slice(0, 80);
            await options.sink?.onToolEnd?.({ id: stepId, name, label, status: meta.status, durationMs, ...(endSummary ? { summary: endSummary } : {}) });
            return result;
          };

          try {
            const result = !parsedArgs || overBudget || name === 'find_tools' || !recovery
              ? await execInner() : await recovery.run(name, parsedArgs, execInner);
            return await emitEnd(result);
          } catch (error) {
            if (isFatalToolError(error, options.signal)) {
              await options.sink?.onToolEnd?.({ id: stepId, name, label, status: 'error', durationMs: Math.max(0, now() - startedAt), ...(argSummary ? { summary: argSummary } : {}) });
              throw error;
            }
            const errMsg = error instanceof Error ? safeSlice(error.message, 300) : '工具执行发生异常。';
            return await emitEnd({
              content: JSON.stringify({ ok: false, code: 'tool_error', message: `工具 ${name} 执行异常：${errMsg}` }),
              summary: `工具异常 · ${name}`, isError: true,
            });
          }
        };

        await executeToolBatch(calls, {
          readLimit: 4,
          ...(options.legacyReadOrder ? { legacyReadOrder: true } : {}),
          access: ({ call, parsedArgs, overBudget }) => {
            const name = call.function.name;
            if (overBudget || !parsedArgs || name === 'find_tools' || name === 'open_tool_result') return 'read';
            if (name === callDiscoveredToolName) {
              const target = typeof parsedArgs.tool === 'string' ? parsedArgs.tool : '';
              return target && isRecord(parsedArgs.arguments) ? toolRegistry.accessFor(target, parsedArgs.arguments) : 'serial';
            }
            return toolRegistry.accessFor(name, parsedArgs);
          },
          execute: runOneCall,
          append({ call }, result) {
            state.trace.push(result.summary);
            const isErr = parseToolOutcomeMeta(result.content, result.isError).status === 'error';
            state.messages.push({
              role: 'tool', tool_call_id: call.id, name: call.function.name, content: result.content,
              ...(result.image ? { image: result.image } : {}), ...(isErr ? { is_error: true } : {}),
            });
          },
        });

        state.archivedResults = archive.snapshot();
        for (const sk of roundActivatedSkills) {
          if (!state.activatedSkills!.includes(sk)) state.activatedSkills!.push(sk);
        }
        await recordRoundTelemetry(round, turn.roundMeta, roundToolTelemetry, roundActivatedSkills);
        const polled = await pollSteerWithLedger(roundBase, round, turn.toolCalls.length, false);
        for (const steer of polled.steers) state.messages.push({ role: 'user', content: steer.text });
        await options.onCheckpoint?.(cloneState(state));
        if (spec.isComplete?.(state, input)) return await finishTurn();
        const next = stepOrContinue(turn.toolCalls.length);
        if (next) return next;
        continue;
      }

      await recordRoundTelemetry(round, turn.roundMeta, [], []);
      const appendAndContinue = (userTexts: readonly string[], assistantContent?: string) => {
        if (assistantContent) state.messages.push({ role: 'assistant', content: assistantContent });
        for (const content of userTexts) state.messages.push({ role: 'user', content });
        return stepOrContinue(0);
      };
      if (turn.truncated && maxContinuations > 0 && (state.continuations ?? 0) < maxContinuations && turn.content.trim()) {
        state.continuations = (state.continuations ?? 0) + 1;
        const next = appendAndContinue(['上一轮输出因长度上限被截断，请紧接刚才的结尾继续补完剩余内容，不要重复已输出部分。'], safeSlice(turn.content, 16_000));
        if (next) return next;
        continue;
      }
      const polled = await pollSteerWithLedger(roundBase, round, 0, !spec.needsMoreWork);
      if (polled.steers.length > 0) {
        const next = appendAndContinue(polled.steers.map(s => s.text), turn.content.trim() ? turn.content : undefined);
        if (next) return next;
        continue;
      }
      const nudge = state.nudges < maxNudges ? ((await spec.needsMoreWork?.(state, input)) ?? null) : null;
      if (nudge) {
        state.nudges += 1;
        const next = appendAndContinue([nudge], turn.content.trim() ? safeSlice(turn.content, 4_000) : undefined);
        if (next) return next;
        continue;
      }
      const followUps = spec.needsMoreWork ? await pollFollowUpWithLedger(roundBase, round) : polled.followUps;
      if (followUps.length > 0) {
        const next = appendAndContinue(followUps.map(e => e.text), turn.content.trim() ? turn.content : undefined);
        if (next) return next;
        continue;
      }
      return await finishTurn();
    }
    return await finishTurn();
  } finally {
    if (ownsRegistration && (completedTurn || options.stepMode !== 'single_step')) registry.unregisterTurn(turnId);
  }
}

export async function runAgent<TInput, TOutput>(
  spec: AgentSpec<TInput, TOutput>, input: TInput, options: AgentRunOptions,
): Promise<AgentRunResult<TOutput>> {
  let state: AgentTurnState | null = options.resumeState ?? null;
  while (true) {
    const step = await runAgentStep(state, spec, input, { ...options, stepMode: 'full' });
    if (step.kind === 'done') return step.result;
    state = step.state;
  }
}
