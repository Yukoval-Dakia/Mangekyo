import { randomUUID } from 'node:crypto';
import {
  buildWrapUpInstruction, checkAndRecordDoomLoop, createDoomLoopState,
  type AgentRoundTelemetry, type ArchivedHandleSnapshot, type CompactionCheckpoint,
  type DoomLoopConfig, type DoomLoopState, type SteeringAdapter, type SteeringChannel,
  type SteeringEntry, type SteeringKind, type StreamEventSink, type ToolCallTelemetry, type WrapUpReason,
} from '@mangekyo/contracts/agent-harness';
import { createToolError } from '@mangekyo/contracts/tool-error';
import {
  classifyFatalProviderErrorKind, checkProviderOutcome, extractStructuredProviderError, invokeWatchedCompletion,
  LlmTransportError, profileFor, providerEndpoint, providerIdentifier, providerProtocol, ProviderTransportFailure,
  resolveModelCapabilities, sanitizeProtocolMarkup, verifyTeachingModel,
  type ChatContentPart, type Completion, type CompletionTransport, type FunctionCall, type ProviderHooks,
  type ProviderTurn, type StructuredProviderError, type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
import {
  digestContextMessages, formatCommittedCompactionSummary, manageCommittedContextWindow,
  measureSystemHead, planCompactionPrewarm,
  type ContextCompactor, type PrewarmedCompaction,
} from './context-manager.ts';
import { createLlmContextCompactor } from './compactor.ts';
import { assembleCompletionRequest } from './completion-request.ts';
import {
  AgentError, definedProps, isRecord, mapTransportErrorToAgentError, normalizeRequestId,
  safeSlice, sha256Hex, UsageAggregator, type AgentUsage,
} from './sanitize-kit.ts';
import type { SkillRegistry } from './skill-registry.ts';
import {
  callDiscoveredToolName, createRecoveryGuard, createToolResultArchive, executeToolBatch,
  guidedFailure, ToolRegistry, validateToolSpecArgs, type ToolRecoveryPolicy,
  type EffectLedgerPort, type ToolContext, type ToolExecutionOutput, type ToolImage, type ToolSuspension,
} from './tool-registry.ts';

import {
  SuspendCall, suspensionLimit, type AgentCheckpoint, type AgentOutcome, type PendingTurn, type Resume, type SuspendableOptions,
} from './suspension.ts';

export type { EffectLedgerPort, EffectLedgerRequest } from './tool-registry.ts';
export type { SteeringAdapter, SteeringChannel, SteeringEntry, SteeringKind, StreamEventSink } from '@mangekyo/contracts/agent-harness';

type RegisteredTurn = {
  readonly steerQueue: SteeringEntry[]; readonly followUpQueue: SteeringEntry[];
  readonly seenIds: Set<string>; adapter: SteeringAdapter | undefined;
};

export class TurnSteeringRegistry {
  private readonly turns = new Map<string, RegisteredTurn>();

  private ensureTurn(turnId: string, adapter?: SteeringAdapter): RegisteredTurn {
    let entry = this.turns.get(turnId);
    if (!entry) this.turns.set(turnId, (entry = { steerQueue: [], followUpQueue: [], seenIds: new Set(), adapter }));
    else if (adapter && !entry.adapter) entry.adapter = adapter;
    return entry;
  }
  registerTurn(turnId: string, adapter?: SteeringAdapter): SteeringChannel {
    this.ensureTurn(turnId, adapter);
    return this.channelFor(turnId);
  }
  unregisterTurn(turnId: string): void { this.turns.delete(turnId); }
  hasTurn(turnId: string): boolean { return this.turns.has(turnId); }

  async enqueue(
    turnId: string, kind: SteeringKind, id: string, text: string, options?: { readonly allowPreRegister?: boolean },
  ): Promise<{ readonly accepted: boolean; readonly deduplicated?: boolean }> {
    const clean = text.trim();
    if (!clean) return { accepted: false };
    const turn = this.turns.get(turnId) ?? (options?.allowPreRegister ? this.ensureTurn(turnId) : undefined);
    if (!turn) return { accepted: false };
    if (turn.seenIds.has(id)) return { accepted: true, deduplicated: true };
    turn.seenIds.add(id);
    const entry: SteeringEntry = { id, text: clean, kind, createdAt: Date.now() };
    (kind === 'steer' ? turn.steerQueue : turn.followUpQueue).push(entry);
    await turn.adapter?.enqueue?.(turnId, entry);
    return { accepted: true };
  }
  enqueueSteer = (turnId: string, id: string, text: string, options?: { readonly allowPreRegister?: boolean }) =>
    this.enqueue(turnId, 'steer', id, text, options);
  enqueueFollowUp = (turnId: string, id: string, text: string, options?: { readonly allowPreRegister?: boolean }) =>
    this.enqueue(turnId, 'follow_up', id, text, options);

  channelFor(turnId: string): SteeringChannel {
    const drain = async (kind: SteeringKind): Promise<readonly SteeringEntry[]> => {
      const turn = this.turns.get(turnId);
      if (!turn) return [];
      const queue = kind === 'steer' ? turn.steerQueue : turn.followUpQueue;
      const out = queue.splice(0, queue.length);
      for (const item of (await turn.adapter?.poll?.(turnId, kind)) ?? []) {
        if (!turn.seenIds.has(item.id)) {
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
  /** Journal positions of steering input, excluding context frames and automatic continuations. */
  steeringMessageIndices?: number[];
  modelCalls?: number; toolCallCount: number; nudges: number; midFlowRetries: number; continuations?: number; toolsEnabled: boolean;
  limitedToolCalls?: Record<string, number>;
  activeDiscoveredTools: string[]; activatedSkills?: string[]; archivedResults?: Record<string, ArchivedHandleSnapshot>;
  doomLoop?: DoomLoopState; compaction?: CompactionCheckpoint; roundTelemetry?: AgentRoundTelemetry[];
  wrapUpReason?: WrapUpReason; protocolLeakRetries?: number;
  inputTokens?: number; outputTokens?: number; totalTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number;
  normalizedTotalInputTokens?: number;
  reportedModel?: string; lastText: string; lastTruncated: boolean; usedTools: boolean; readonly startedAtMs: number;
};

export const AgentBudgets = {
  default: { maxRounds: 20, toolCallBudget: 12, stride: 16 },
  singleShot: { maxRounds: 2, toolCallBudget: 1 },
  brief: { maxRounds: 7, toolCallBudget: 6, stride: 8 },
  full: { maxRounds: 13, toolCallBudget: 12, stride: 16 },
} as const;

export type AgentSpec<TInput, TOutput> = {
  readonly id: string; readonly cacheTtl?: '5m' | '1h'; readonly maxRounds?: number;
  readonly toolCallBudget?: number; readonly strictToolBudget?: boolean; readonly stride?: number;
  readonly maxTokens?: number; readonly resolveMaxTokens?: (state: AgentTurnState, input: TInput) => number;
  readonly maxModelCalls?: number; readonly wrapUpInstruction?: string;
  /** Let the skill alone decide whether to retry an explicitly completed response. */
  readonly strictCompletion?: boolean;
  readonly maxNudges?: number; readonly maxMidFlowRetries?: number; readonly maxContinuations?: number;
  readonly fallbackToJsonOnTool400?: boolean; readonly toollessSystemAppend?: string;
  readonly verifyModelFamily?: boolean; readonly parallelToolCalls?: boolean;
  readonly doomLoop?: DoomLoopConfig | false;
  readonly compactor?: ContextCompactor | false;
  readonly hooks?: AgentHarnessHooks;
  readonly skills?: SkillRegistry | ((input: TInput) => SkillRegistry | Promise<SkillRegistry>);
  readonly buildInitialMessages: (input: TInput) => AgentTurnMessage[] | Promise<AgentTurnMessage[]>;
  readonly tools?: (input: TInput) => ToolRegistry | Promise<ToolRegistry>;
  readonly toolRecovery?: ToolRecoveryPolicy;
  readonly transformContext?: (
    messages: AgentTurnMessage[], state: AgentTurnState, offeredTools: readonly string[],
  ) => AgentTurnMessage[] | Promise<AgentTurnMessage[]>;
  /** Apply per-turn policy to all outcomes, including pre-execution validation and replayed results. */
  readonly transformToolResult?: (
    name: string, args: Record<string, unknown>, result: ToolExecutionOutput & { summary: string },
  ) => ToolExecutionOutput & { summary: string };
  readonly transformStreamText?: (visible: string) => string;
  readonly onModelAccepted?: (
    context: readonly AgentTurnMessage[], state: AgentTurnState, completion: Pick<Completion, 'model' | 'usage'>,
  ) => void | Promise<void>;
  readonly needsMoreWork?: (state: AgentTurnState, input: TInput) => string | null | Promise<string | null>;
  /** Optional quality improvements yield to an already queued learner follow-up. */
  readonly nudgeAfterFollowUps?: boolean;
  readonly isComplete?: (state: AgentTurnState, input: TInput) => boolean;
  readonly finalize: (state: AgentTurnState, input: TInput) => TOutput | Promise<TOutput>;
};

export type AgentRunOptions = {
  readonly provider: TeachingProvider; readonly turnId?: string; readonly requestId?: string;
  readonly steering?: SteeringChannel;
  readonly steeringRegistry?: TurnSteeringRegistry; readonly effectLedger?: EffectLedgerPort;
  readonly effectMetadata?: Record<string, unknown>; readonly requireDispatch?: boolean | 'each-request';
  readonly legacyReadOrder?: boolean; readonly turnTimeoutMs?: number; readonly transport?: CompletionTransport;
  readonly signal?: AbortSignal; readonly ttftMs?: number; readonly idleMs?: number;
  readonly maxTokens?: number; readonly maxReplyChars?: number; readonly maxContinuations?: number;
  readonly maxRetries?: number;
  readonly useRecoveryGuard?: boolean; readonly validateToolArgs?: boolean;
  readonly doomLoop?: DoomLoopConfig | false;
  readonly compactor?: ContextCompactor | false;
  readonly hooks?: AgentHarnessHooks;
  readonly thinkingConfig?: { readonly maxTotalChars?: number; readonly flushChars?: number; readonly flushIntervalMs?: number };
  readonly sink?: StreamEventSink; readonly onCheckpoint?: (state: AgentTurnState) => void | Promise<void>;
  readonly now?: () => number;
};

export type AgentRunResult<TOutput> = { readonly output: TOutput; readonly state: AgentTurnState; readonly usage: AgentUsage };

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

function wireMessagesFor(
  messages: readonly AgentTurnMessage[], protocol: 'openai' | 'anthropic', wrapUpReason?: WrapUpReason, instruction?: string,
): unknown[] {
  const wrapUp = wrapUpReason
    ? { role: 'system' as const, content: instruction ?? buildWrapUpInstruction(wrapUpReason), cache: 'dynamic' as const }
    : undefined;
  if (protocol === 'anthropic') return wrapUp ? [...messages, wrapUp] : [...messages];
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
          { type: 'text', text: `Image from tool ${msg.tool_call_id}` },
          { type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.data}` } },
        );
      }
      if (pendingImages.length && messages[i + 1]?.role !== 'tool') {
        out.push({ role: 'user', content: pendingImages });
        pendingImages = [];
      }
    } else out.push(msg);
  }
  if (wrapUp) out.push(wrapUp);
  return out;
}

function parseToolOutcomeMeta(content: string, explicitError?: boolean): { readonly status: 'done' | 'error'; readonly errorCode?: string } {
  if (content.trim().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(content);
      if (isRecord(parsed) && (parsed.ok === false || typeof parsed.error === 'string')) {
        return { status: 'error', errorCode: typeof parsed.code === 'string' ? parsed.code : typeof parsed.error === 'string' ? parsed.error : 'tool_error' };
      }
    } catch { /* plain text output */ }
  }
  return explicitError ? { status: 'error', errorCode: 'tool_error' } : { status: 'done' };
}

const CONTEXT_OVERFLOW_RE = new RegExp(
  [
    'context_length_exceeded',
    'maximum context length',
    'context window',
    'too many tokens',
    'prompt is too long',
    'input is too long',
    'exceeds the context',
  ].join('|'),
  'i',
);

function isContextOverflowRejection(error: unknown): boolean {
  const transport = error instanceof ProviderTransportFailure
    ? error
    : error instanceof AgentError && error.cause instanceof ProviderTransportFailure
      ? error.cause
      : undefined;
  const httpStatus = transport?.httpStatus
    ?? (typeof (error as { httpStatus?: unknown })?.httpStatus === 'number'
      ? (error as { httpStatus: number }).httpStatus
      : undefined);
  if (httpStatus !== 400 && httpStatus !== 413) return false;
  const providerError: StructuredProviderError | undefined = transport?.providerError
    ?? (isRecord(error) && isRecord(error.providerError)
      ? extractStructuredProviderError(error.providerError)
      : undefined);
  if (transport?.fatalKind || classifyFatalProviderErrorKind(httpStatus, providerError)) return false;
  const fields = [
    error instanceof Error ? error.message : '',
    isRecord(error) && typeof error.rejectedReason === 'string' ? error.rejectedReason : '',
    providerError?.code ?? '',
    providerError?.type ?? '',
  ];
  return fields.some(text => text.length > 0 && CONTEXT_OVERFLOW_RE.test(text));
}

const hasFatalToolCode = (error: unknown): boolean => {
  const code = isRecord(error) ? error.code : undefined;
  return code === 'evidence_scope' || code === 'access_revoked';
};
const isFatalToolError = (error: unknown, signal?: AbortSignal): boolean =>
  Boolean(signal?.aborted) || error instanceof LlmTransportError || error instanceof AgentError
  || hasFatalToolCode(error)
  || (error instanceof Error && (error.name === 'AbortError' || error.name === 'ChangedEvidence'));

const cloneState = (state: AgentTurnState): AgentTurnState => ({
  ...state,
  messages: [...state.messages], trace: [...state.trace], activeDiscoveredTools: [...state.activeDiscoveredTools],
  ...definedProps({
    steeringMessageIndices: state.steeringMessageIndices?.slice(),
    limitedToolCalls: state.limitedToolCalls ? { ...state.limitedToolCalls } : undefined,
    activatedSkills: state.activatedSkills ? [...state.activatedSkills] : undefined,
    archivedResults: state.archivedResults ? { ...state.archivedResults } : undefined,
    roundTelemetry: state.roundTelemetry ? [...state.roundTelemetry] : undefined,
    doomLoop: state.doomLoop ? {
      ...state.doomLoop,
      signatureRounds: { ...state.doomLoop.signatureRounds },
      ...(state.doomLoop.handleOpens ? { handleOpens: { ...state.doomLoop.handleOpens } } : {}),
      ...(state.doomLoop.openSignatures ? { openSignatures: { ...state.doomLoop.openSignatures } } : {}),
    } : undefined,
  }),
});

async function runLoop<TInput, TOutput>(
  spec: AgentSpec<TInput, TOutput>, input: TInput, options: AgentRunOptions | SuspendableOptions, resume?: Resume,
): Promise<AgentOutcome<TOutput>> {
  const store = 'checkpointStore' in options ? options.checkpointStore : undefined;
  const pending = resume?.pending;
  const remaining = pending?.remaining ?? suspensionLimit(options);
  const stateInput = pending?.state;
  const now = options.now ?? (() => Date.now());
  const profile = profileFor(options.provider), protocol = providerProtocol(options.provider), endpoint = providerEndpoint(options.provider);
  const capabilities = resolveModelCapabilities(profile.model, protocol, options.provider.capabilities);
  const turnId = stateInput?.turnId ?? options.turnId ?? `${spec.id}-${randomUUID()}`;
  const baseRequestId = normalizeRequestId(options.requestId ?? turnId, spec.id);

  const identity = { agentId: spec.id, turnId };
  const roundActivatedSkills: string[] = [];
  let toolRegistry = spec.tools ? await spec.tools(input) : undefined;
  const skillRegistry = typeof spec.skills === 'function' ? await spec.skills(input) : spec.skills;
  if (skillRegistry) {
    toolRegistry ??= new ToolRegistry({ toolSurface: { kind: 'none' } });
    for (const tool of skillRegistry.createTools({
      onSkillActivated: name => { if (!roundActivatedSkills.includes(name)) roundActivatedSkills.push(name); },
    })) {
      toolRegistry.register(tool);
    }
  }

  const maxRounds = spec.maxRounds ?? AgentBudgets.default.maxRounds;
  const toolCallBudget = spec.toolCallBudget ?? AgentBudgets.default.toolCallBudget;
  const stride = spec.stride ?? AgentBudgets.default.stride;
  const maxNudges = spec.maxNudges ?? 2, maxMidFlowRetries = spec.maxMidFlowRetries ?? 1;
  const maxContinuations = options.maxContinuations ?? spec.maxContinuations ?? 0;
  const maxReplyChars = options.maxReplyChars ?? 64_000;
  const doomLoopCfg = options.doomLoop !== undefined ? options.doomLoop : spec.doomLoop;
  const configuredCompactor = options.compactor !== undefined ? options.compactor : spec.compactor;
  let lazyCompactor: ContextCompactor | undefined;
  let lazyPrewarmCompactor: ContextCompactor | undefined;
  const buildDefaultCompactor = (effectBaseIndex: number) => createLlmContextCompactor({
    provider: options.provider,
    effectBaseIndex,
    ...(options.transport ? { transport: options.transport } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.requireDispatch !== undefined ? { requireDispatch: options.requireDispatch } : {}),
    ...(options.effectLedger
      ? {
          runEffect: (req, invoke) =>
            options.effectLedger!.runEffect({ ...req, ...(options.effectMetadata ?? {}) }, invoke),
        }
      : {}),
  });
  const compactor: ContextCompactor | undefined = configuredCompactor === false
    ? undefined
    : configuredCompactor ?? ((msgs, maxTokens, previousSummary, callSignal) => {
        lazyCompactor ??= buildDefaultCompactor(40_000);
        return lazyCompactor(msgs, maxTokens, previousSummary, callSignal);
      });
  const prewarmCompactor: ContextCompactor | undefined = configuredCompactor === false
    ? undefined
    : typeof configuredCompactor === 'function'
      ? configuredCompactor
      : options.requireDispatch
        ? undefined
        : (msgs, maxTokens, previousSummary, callSignal) => {
            lazyPrewarmCompactor ??= buildDefaultCompactor(41_000);
            return lazyPrewarmCompactor(msgs, maxTokens, previousSummary, callSignal);
          };
  type ActivePrewarm = {
    readonly handle: PrewarmedCompaction;
    readonly extraSystemTokens: number;
    readonly controller: AbortController;
    readonly cleanupParentAbort: () => void;
    status: 'pending' | 'ready' | 'empty';
  };
  let activePrewarm: ActivePrewarm | undefined;
  let lastPrewarmKey: string | undefined;
  let lastHeadEndOffset = 0;
  let lastExtraSystemTokens = 0;
  const abortActivePrewarm = () => {
    if (!activePrewarm) return;
    const current = activePrewarm;
    activePrewarm = undefined;
    current.cleanupParentAbort();
    current.controller.abort();
  };
  const maybeStartPrewarm = () => {
    if (!prewarmCompactor || options.signal?.aborted) return;
    const plan = planCompactionPrewarm(state.messages, {
      capabilities,
      ...(state.compaction ? { checkpoint: state.compaction } : {}),
      extraSystemTokens: lastExtraSystemTokens,
      headEndOffset: lastHeadEndOffset,
    });
    if (!plan) return;
    const planKey = [
      plan.headEnd,
      plan.prevCompactedCount,
      plan.targetCount,
      plan.prefixDigest,
      lastExtraSystemTokens,
    ].join(':');
    const activeReusable = Boolean(
      activePrewarm &&
      activePrewarm.status !== 'empty' &&
      activePrewarm.extraSystemTokens === lastExtraSystemTokens &&
      activePrewarm.handle.headEnd === plan.headEnd &&
      activePrewarm.handle.prevCompactedCount === plan.prevCompactedCount &&
      activePrewarm.handle.targetCount <= plan.targetCount &&
      activePrewarm.handle.prefixDigest ===
        (activePrewarm.handle.targetCount === plan.targetCount
          ? plan.prefixDigest
          : digestContextMessages(
              plan.deltaMessages.slice(0, activePrewarm.handle.targetCount - plan.prevCompactedCount),
            )),
    );
    const previousKey = lastPrewarmKey;
    lastPrewarmKey = planKey;
    if (activeReusable || previousKey === planKey) return;
    abortActivePrewarm();
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (options.signal) options.signal.addEventListener('abort', onParentAbort, { once: true });
    const cleanupParentAbort = () => {
      options.signal?.removeEventListener('abort', onParentAbort);
    };
    const deltaSnapshot = plan.deltaMessages.map(m => ({ ...m }));
    const plannedRound = state.round;
    const plannedExtraTokens = lastExtraSystemTokens;
    const statusBox: { status: 'pending' | 'ready' | 'empty' } = { status: 'pending' };
    const promise: Promise<CompactionCheckpoint | null> = (async () => {
      try {
        const llmText = await prewarmCompactor(
          deltaSnapshot,
          plan.maxSummaryTokens,
          plan.previousSummary,
          controller.signal,
        );
        if (controller.signal.aborted || !llmText?.trim()) {
          statusBox.status = 'empty';
          return null;
        }
        const summary = formatCommittedCompactionSummary(llmText);
        if (!summary) {
          statusBox.status = 'empty';
          return null;
        }
        statusBox.status = 'ready';
        return {
          compactedCount: plan.targetCount,
          summary,
          committedAtRound: plannedRound,
          strategy: 'llm' as const,
        };
      } catch {
        statusBox.status = 'empty';
        return null;
      } finally {
        cleanupParentAbort();
      }
    })();
    activePrewarm = {
      handle: {
        headEnd: plan.headEnd,
        prevCompactedCount: plan.prevCompactedCount,
        targetCount: plan.targetCount,
        prefixDigest: plan.prefixDigest,
        promise,
      },
      extraSystemTokens: plannedExtraTokens,
      controller,
      cleanupParentAbort,
      get status() {
        return statusBox.status;
      },
    };
  };
  const hookList = [spec.hooks, options.hooks].filter((h): h is AgentHarnessHooks => Boolean(h));

  const state: AgentTurnState = stateInput
    ? cloneState({ ...stateInput, startedAtMs: stateInput.startedAtMs + Math.max(0, now() - pending!.suspendedAt) })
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
  const checkActive = () => {
    if (options.signal?.aborted) throw new AgentError('aborted', 'Agent run cancelled.');
    if (options.turnTimeoutMs !== undefined && now() >= state.startedAtMs + options.turnTimeoutMs)
      throw new AgentError('timeout', 'Agent turn timed out.');
  };
  const recovery = options.useRecoveryGuard === false ? null
    : createRecoveryGuard(toolRegistry, pending?.recovery, spec.toolRecovery, archive);
  const usage = new UsageAggregator(profile.model, state.startedAtMs);
  if (stateInput) usage.addRaw(state);
  const syncUsageToState = () => {
    const { model: _model, durationMs: _elapsed, cacheHitRate: _rate, ...counters } = usage.finish(now());
    Object.assign(state, definedProps(counters));
  };

  const thinkingFlusher = new ThinkingFlusher({
    ...options.thinkingConfig,
    ...(options.sink?.onThinking ? { onThinking: options.sink.onThinking } : {}),
  });

  const runLedgerJson = async (index: number, provider: string, digestInput: unknown, run: () => Promise<unknown>): Promise<unknown> => {
    if (!options.effectLedger || (!options.steering && !options.turnId)) return run();
    const raw = await options.effectLedger.runEffect(
      { index, provider, model: profile.model, requestDigest: sha256Hex(JSON.stringify(digestInput)) },
      async () => JSON.stringify(await run()),
    );
    return JSON.parse(raw);
  };

  const registry = options.steeringRegistry ?? globalTurnSteeringRegistry;
  const ownsRegistration = !options.steering && !registry.hasTurn(turnId);
  const steering = options.steering ?? registry.registerTurn(turnId);
  const appendSteering = (content: string) => {
    (state.steeringMessageIndices ??= []).push(state.messages.length);
    state.messages.push({ role: 'user', content });
  };

  const pollSteerWithLedger = async (roundBase: number, round: number, toolCount: number, includeFollowUp = false) => {
    const parsed = await runLedgerJson(
      roundBase + Math.max(stride - 1, toolCount + 1),
      'turn:steer',
      { round, messages: state.messages.length, includeFollowUp },
      async () => ({ steers: await steering.pollSteer(), followUps: includeFollowUp ? await steering.pollFollowUp() : [] }),
    );
    if (Array.isArray(parsed)) return { steers: parsed as SteeringEntry[], followUps: [] };
    if (!isRecord(parsed)) return { steers: [], followUps: [] };
    return {
      steers: Array.isArray(parsed.steers) ? (parsed.steers as SteeringEntry[]) : [],
      followUps: Array.isArray(parsed.followUps) ? (parsed.followUps as SteeringEntry[]) : [],
    };
  };

  const pollFollowUpWithLedger = async (roundBase: number, round: number): Promise<readonly SteeringEntry[]> => {
    const parsed = await runLedgerJson(
      roundBase + Math.max(stride - 2, 2), 'turn:follow_up', { turnId, round }, () => steering.pollFollowUp(),
    );
    return Array.isArray(parsed) ? (parsed as SteeringEntry[]) : [];
  };
  const runJournaledTool = async (
    name: string, args: unknown, round: number, stepIndex: number, journaled: boolean,
    run: () => Promise<ToolExecutionOutput | ToolSuspension>,
  ): Promise<ToolExecutionOutput | ToolSuspension> => {
    if (!options.effectLedger || !journaled) return run();
    const raw = await options.effectLedger.runEffect(
      { index: stepIndex, provider: `tool:${name}`, model: profile.model, requestDigest: sha256Hex(JSON.stringify({ name, args, round })) },
      async () => JSON.stringify(await run()),
    );
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && parsed.kind === 'suspended' && isRecord(parsed.interaction)) return parsed as ToolSuspension;
    return isRecord(parsed) && typeof parsed.content === 'string' ? (parsed as ToolExecutionOutput) : { content: raw };
  };

  const invokeModelRound = async (
    initialBase: number, allowTools: boolean, definitions: ReturnType<ToolRegistry['definitions']>,
    requestTag: string, bumpBase: () => number,
  ) => {
    const prepared = spec.transformContext
      ? await spec.transformContext([...state.messages], state, allowTools ? definitions.map(d => d.function.name) : [])
      : [...state.messages];
    const baseHead = measureSystemHead(state.messages);
    const preparedHead = measureSystemHead(prepared);
    lastHeadEndOffset = Math.max(0, preparedHead.headEnd - baseHead.headEnd);
    lastExtraSystemTokens = Math.max(0, preparedHead.tokens - baseHead.tokens);

    let overflowRetried = false;
    let effectIndex = initialBase;
    let activeTag = requestTag;
    let compactOverride: { readonly forceCompact: true; readonly maxInputTokens: number } | undefined;
    let lastOverflowError: unknown;
    let lastEstimatedTokens = 0;

    for (;;) {
      const committed = await manageCommittedContextWindow(prepared, {
        capabilities, round: state.round,
        ...definedProps({
          checkpoint: state.compaction, compactor,
          prewarmed: activePrewarm?.handle,
          forceCompact: compactOverride?.forceCompact, maxInputTokens: compactOverride?.maxInputTokens,
        }),
      });
      lastEstimatedTokens = committed.estimatedTokens;
      const compactedThisRound = committed.compactedMessages > 0 && committed.checkpoint !== undefined;
      if (compactedThisRound && committed.checkpoint) {
        abortActivePrewarm();
        lastPrewarmKey = undefined;
        state.compaction = committed.checkpoint;
        for (const h of hookList) {
          await h.onCompaction?.({
            round: state.round, checkpoint: committed.checkpoint, compactedMessages: committed.compactedMessages, state,
          });
        }
      }
      if (compactOverride && committed.compactedMessages === 0 && committed.prunedToolMessages === 0) {
        throw lastOverflowError;
      }
      if (spec.maxModelCalls !== undefined) {
        if ((state.modelCalls ?? 0) >= spec.maxModelCalls) {
          throw new AgentError('budget_exceeded', 'Model call budget exceeded.');
        }
        state.modelCalls = (state.modelCalls ?? 0) + 1;
      }
      const roundStartedAt = now();
      let firstActivityAt: number | undefined;
      const markActivity = () => { if (firstActivityAt === undefined) firstActivityAt = now(); };

      const managed = committed.messages;
      for (const h of hookList) await h.beforeModelCall?.({ round: state.round, messages: managed, state });

      const wrapUpReason = !allowTools && state.usedTools ? (state.wrapUpReason ?? 'final_round') : undefined;
      const wireMessages = wireMessagesFor(managed, protocol, wrapUpReason, spec.wrapUpInstruction);
      const explicitCap = spec.resolveMaxTokens?.(state, input) ?? options.maxTokens ?? spec.maxTokens;
      const body = assembleCompletionRequest({
        provider: options.provider, messages: wireMessages,
        ...(explicitCap !== undefined ? { explicitMaxTokens: explicitCap } : {}),
        ...(profile.reasoningEffort !== 'default' ? { reasoningEffort: profile.reasoningEffort } : {}),
        ...(spec.cacheTtl ? { cacheTtl: spec.cacheTtl } : {}),
        ...(allowTools ? { tools: definitions, parallelToolCalls: spec.parallelToolCalls } : {}),
      });

      const executeInvoke = async (
        clientRequestId: string,
        dispatch?: <T>(send: () => Promise<T>) => Promise<T>,
      ): Promise<string> => {
        if (options.requireDispatch && !dispatch) {
          throw new AgentError('model_unavailable', 'Host dispatch authorization required.');
        }
        const dispatchEachRequest = options.requireDispatch === 'each-request' && !options.transport;
        let emittedDelta = '', lastProgressText = '', lastProgressAt = 0, sawTools = false;
        let roundReportedModel: string | undefined;
        thinkingFlusher.beginRound();
        const hooks: ProviderHooks = {
          allowTools,
          ...definedProps({
            strictCompletion: spec.strictCompletion,
            dispatchRequest: dispatchEachRequest && dispatch ? dispatch : undefined,
            maxRetries: options.maxRetries,
            ttftMs: options.ttftMs,
            idleMs: options.idleMs,
            onRetry: options.sink?.onRetry,
          }),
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
              const visible = definitions.some(d => d.function.name === info.name);
              await options.sink?.onToolStart?.({
                id: `${state.round}:${info.id}`, name: info.name,
                label: (visible && toolRegistry?.get(info.name)?.label) || `Tool · ${info.name}`,
              });
            }
          },
          ...(options.sink?.onToolCallDelta ? {
            toolCallDelta: info => {
              sawTools = true;
              markActivity();
              return options.sink!.onToolCallDelta!({
                id: `${state.round}:${info.id}`, name: info.name, arguments: info.arguments,
              });
            },
          } : {}),
          content: async rawText => {
            if (sawTools) return;
            markActivity();
            await thinkingFlusher.flush();
            const cleaned = sanitizeProtocolMarkup(rawText).trimStart();
            const visible = spec.transformStreamText ? spec.transformStreamText(cleaned) : cleaned;
            const pushProgress = Boolean(
              options.sink?.onProgress && Date.now() - lastProgressAt >= 80 && visible !== lastProgressText
              && visible.trim() && visible.length <= maxReplyChars,
            );
            if (pushProgress) {
              lastProgressText = visible;
              lastProgressAt = Date.now();
              await options.sink!.onProgress!({ phase: 'replying', message: visible });
            }
            const pushDelta = Boolean(
              options.sink?.onTextDelta && visible.length > emittedDelta.length
              && visible.length <= maxReplyChars && visible.startsWith(emittedDelta),
            );
            if (pushDelta) {
              const delta = visible.slice(emittedDelta.length);
              emittedDelta = visible;
              await options.sink!.onTextDelta!(delta);
            }
          },
        };

        const send = () => {
          let turnSignal = options.signal;
          if (options.turnTimeoutMs !== undefined) {
            const remaining = state.startedAtMs + options.turnTimeoutMs - now();
            if (remaining <= 0) throw new AgentError('timeout', 'Agent turn timed out.');
            const deadline = AbortSignal.timeout(remaining);
            turnSignal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
          }
          return invokeWatchedCompletion(
            endpoint, body, options.provider, clientRequestId, hooks, options.transport, turnSignal, 'Model',
          );
        };
        const rawResult = options.requireDispatch && dispatch && !dispatchEachRequest
          ? await dispatch(send) : await send();
        await thinkingFlusher.flush();
        if ('rejectedHttpStatus' in rawResult) return JSON.stringify(rawResult);
        const completion = rawResult as Completion;
        roundReportedModel ??= providerIdentifier(completion.model, options.provider.apiKey);
        const rawProviderText = 'content' in completion && typeof completion.content === 'string'
          ? completion.content : '';
        const rawContent = sanitizeProtocolMarkup(rawProviderText).trim();
        const content = spec.transformStreamText ? spec.transformStreamText(rawContent) : rawContent;
        const sharedMeta = definedProps({
          reportedModel: roundReportedModel,
          reasoningContent: completion.reasoningContent,
          usage: completion.usage,
        });
        if ('truncated' in completion && completion.truncated) {
          // The final length frame (or a non-streamed completion) can contain additional visible text.
          if (rawProviderText && options.sink?.onTextDelta) await hooks.content?.(rawProviderText);
          return JSON.stringify({ truncated: true, ...(content ? { content } : {}), ...sharedMeta });
        }
        const toolCalls = 'toolCalls' in completion && Array.isArray(completion.toolCalls) ? completion.toolCalls : [];
        const protocolSwallowed = !toolCalls.length && rawProviderText.trim().length > 0 && content.trim().length === 0;
        const hasTailDelta = !toolCalls.length &&
          options.sink?.onTextDelta &&
          content.length > emittedDelta.length &&
          content.startsWith(emittedDelta);
        if (hasTailDelta) {
          const tail = content.slice(emittedDelta.length);
          emittedDelta = content;
          await options.sink!.onTextDelta!(tail);
        }
        return JSON.stringify({
          ...sharedMeta,
          ...(toolCalls.length ? { toolCalls } : { content }),
          ...(protocolSwallowed ? { protocolSwallowed: true } : {}),
          ...(completion.providerTurn ? { providerTurn: completion.providerTurn } : {}),
        });
      };

      try {
        const requestDigest = sha256Hex(JSON.stringify({ endpoint, body }));
        const raw = options.effectLedger
          ? await options.effectLedger.runEffect(
              {
                index: effectIndex, provider: endpoint, model: profile.model, requestDigest,
                ...(options.effectMetadata ?? {}),
              },
              executeInvoke,
            )
          : await executeInvoke(`${baseRequestId}-${activeTag}`);

        const parsed = JSON.parse(raw) as {
          rejectedHttpStatus?: number; rejectedReason?: string; truncated?: boolean; reportedModel?: string;
          usage?: Completion['usage']; toolCalls?: FunctionCall[]; calls?: FunctionCall[];
          content?: string; message?: string; protocolSwallowed?: boolean;
          providerTurn?: ProviderTurn; reasoningContent?: string;
        };
        if (parsed.rejectedHttpStatus !== undefined) {
          try { checkProviderOutcome(parsed); } catch (outcomeErr) {
            if (outcomeErr instanceof Error) {
              (outcomeErr as Error & { httpStatus?: number }).httpStatus = parsed.rejectedHttpStatus;
            }
            throw outcomeErr;
          }
        }
        if (spec.verifyModelFamily && parsed.reportedModel) {
          verifyTeachingModel(parsed.reportedModel, options.provider.apiKey, profile.model);
        }
        const receipt = { model: parsed.reportedModel, ...(parsed.usage ? { usage: parsed.usage } : {}) };
        usage.add(receipt);
        syncUsageToState();
        await spec.onModelAccepted?.(managed, state, receipt);
        const totalIn = parsed.usage?.cache_total_input_tokens ?? parsed.usage?.prompt_tokens;
        const cacheRead = parsed.usage?.cache_read_input_tokens;
        return {
          truncated: parsed.truncated === true, content: parsed.content ?? parsed.message ?? '',
          protocolSwallowed: parsed.protocolSwallowed === true,
          toolCalls: parsed.toolCalls ?? parsed.calls ?? [],
          providerTurn: parsed.providerTurn, reasoningContent: parsed.reasoningContent,
          roundMeta: {
            startedAtMs: roundStartedAt,
            ttftMs: firstActivityAt !== undefined ? Math.max(0, firstActivityAt - roundStartedAt) : undefined,
            inputTokens: parsed.usage?.prompt_tokens, outputTokens: parsed.usage?.completion_tokens,
            cacheReadTokens: cacheRead, cacheCreationTokens: parsed.usage?.cache_creation_input_tokens,
            cacheHitRate: totalIn && totalIn > 0 && cacheRead !== undefined ? cacheRead / totalIn : undefined,
            compacted: compactedThisRound, prunedTools: committed.prunedToolMessages,
          },
        };
      } catch (error) {
        if (overflowRetried || !isContextOverflowRejection(error) || options.signal?.aborted) throw error;
        overflowRetried = true;
        lastOverflowError = error;
        effectIndex = bumpBase();
        activeTag = `${requestTag}-compact`;
        compactOverride = {
          forceCompact: true,
          maxInputTokens: Math.max(2_048, Math.floor(lastEstimatedTokens * 0.70)),
        };
      }
    }
  };

  const recordRoundTelemetry = async (
    round: number, meta: Awaited<ReturnType<typeof invokeModelRound>>['roundMeta'],
    toolCalls: readonly ToolCallTelemetry[], activated: readonly string[],
  ) => {
    const telemetry: AgentRoundTelemetry = {
      round, startedAtMs: meta.startedAtMs, durationMs: Math.max(0, now() - meta.startedAtMs), toolCalls,
      ...definedProps({
        ttftMs: meta.ttftMs, inputTokens: meta.inputTokens, outputTokens: meta.outputTokens,
        cacheReadTokens: meta.cacheReadTokens, cacheCreationTokens: meta.cacheCreationTokens, cacheHitRate: meta.cacheHitRate,
      }),
      ...(meta.compacted ? { compacted: true } : {}),
      ...(meta.prunedTools > 0 ? { prunedTools: meta.prunedTools } : {}),
      ...(activated.length > 0 ? { activatedSkills: [...activated] } : {}),
    };
    state.roundTelemetry!.push(telemetry);
    for (const h of hookList) await h.afterModelCall?.({ round, telemetry, state });
  };

  const closeTools = (reason: WrapUpReason, overwrite = false) => {
    state.toolsEnabled = false;
    if (overwrite || !state.wrapUpReason) state.wrapUpReason = reason;
  };
  const handleLoopCheck = (check: ReturnType<typeof checkAndRecordDoomLoop>) => {
    if (check.disableTools) closeTools('doom_loop', true);
    return check;
  };
  const finishTurn = async (): Promise<AgentOutcome<TOutput>> => {
    const finalState = cloneState(state);
    const output = await spec.finalize(finalState, input);
    const result: AgentRunResult<TOutput> = { output, state: finalState, usage: usage.finish(now()) };
    await store?.finish(identity, result);
    return { kind: 'done', result };
  };

  try {
    while (state.round < maxRounds + Math.min(1, state.protocolLeakRetries ?? 0)) {
      checkActive();
      const round = state.round;
      const replay = pending?.state.round === round ? resume : undefined;
      roundActivatedSkills.length = 0;
      if (replay) roundActivatedSkills.push(...replay.pending.roundSkills);
      let roundBase = state.effectBase ?? round * stride;
      const advance = (toolCount: number) => {
        state.round += 1;
        state.effectBase = roundBase + Math.max(stride, toolCount + 2);
      };
      const active = toolRegistry?.active(state.activeDiscoveredTools, state.limitedToolCalls) ?? [];
      const activeSet = new Set(active);
      if ((replay || active.length !== state.activeDiscoveredTools.length) &&
          state.messages.some(m => m.role === 'tool' && m.name === 'find_tools')) {
        abortActivePrewarm();
        lastPrewarmKey = undefined;
        delete state.compaction;
        state.messages = state.messages.map(m => m.role !== 'tool' || m.name !== 'find_tools' ? m : {
          ...m, content: toolRegistry?.revalidateDiscovery(m.content, activeSet, state.limitedToolCalls) ?? '{}',
        });
      }
      state.activeDiscoveredTools = active;
      const definitions = state.toolsEnabled && toolRegistry ? toolRegistry.definitions(activeSet, state.limitedToolCalls) : [];
      const finalWrapUp = (maxRounds >= 2 && round >= maxRounds - 1 && state.usedTools) || round >= maxRounds;
      if (finalWrapUp && state.usedTools) state.wrapUpReason ??= 'final_round';
      if (state.toolCallCount >= toolCallBudget && state.usedTools) state.wrapUpReason ??= 'budget';
      const allowTools = state.toolsEnabled && !finalWrapUp && definitions.length > 0 && state.toolCallCount < toolCallBudget;

      let turn: Awaited<ReturnType<typeof invokeModelRound>>;
      const bumpBase = () => {
        roundBase += 1;
        state.effectBase = roundBase;
        return roundBase;
      };
      try {
        const tag = round === 0 ? 'init' : `step-${round}`;
        turn = replay
          ? replay.pending.turn as typeof turn
          : await invokeModelRound(roundBase, allowTools, definitions, tag, bumpBase);
      } catch (rawError) {
        const err = mapTransportErrorToAgentError(rawError);
        const transport = rawError instanceof ProviderTransportFailure
          ? rawError
          : rawError instanceof AgentError && rawError.cause instanceof ProviderTransportFailure
            ? rawError.cause
            : undefined;
        const httpStatus = transport?.httpStatus
          ?? (typeof (rawError as { httpStatus?: unknown })?.httpStatus === 'number'
            ? (rawError as { httpStatus: number }).httpStatus : undefined);
        const providerError: StructuredProviderError | undefined = transport?.providerError
          ?? (isRecord(rawError) && isRecord(rawError.providerError)
            ? extractStructuredProviderError(rawError.providerError) : undefined);
        if (transport?.fatalKind || classifyFatalProviderErrorKind(httpStatus, providerError)) throw err;
        const isConfigErr = rawError instanceof LlmTransportError && rawError.code === 'provider_configuration';
        const isTrustedTransientUnavailable = err.code === 'model_unavailable' && !isConfigErr &&
          (httpStatus !== undefined
            ? httpStatus === 408 || httpStatus === 429 || httpStatus >= 500
            : transport !== undefined);
        const isTrustedTransientFailure =
          (err.code === 'timeout' || err.code === 'model_failed') &&
          (rawError instanceof LlmTransportError || rawError instanceof AgentError);
        if (round === 0 && allowTools && spec.fallbackToJsonOnTool400 !== false &&
            err.code === 'model_unavailable' && !isConfigErr && httpStatus === 400) {
          state.toolsEnabled = false;
          if (spec.toollessSystemAppend && state.messages[0]?.role === 'system') {
            state.messages[0] = { ...state.messages[0], content: `${state.messages[0].content}\n\n${spec.toollessSystemAppend}` };
          }
          roundBase += 1;
          state.effectBase = roundBase;
          turn = await invokeModelRound(roundBase, false, [], 'init-notools', bumpBase);
        } else if (state.usedTools && state.midFlowRetries < maxMidFlowRetries && !options.signal?.aborted &&
            (isTrustedTransientUnavailable || isTrustedTransientFailure)) {
          state.midFlowRetries += 1;
          state.messages.push({ role: 'user', content: 'Response interrupted. Continue from the saved tool results.' });
          advance(0);
          continue;
        } else throw err;
      }

      if (!replay) {
        const prevPartial = state.lastTruncated && (state.continuations ?? 0) > 0 ? state.lastText : '';
        state.lastText = prevPartial && turn.content ? `${prevPartial}${turn.content}` : turn.content || prevPartial;
        state.lastTruncated = turn.truncated;
      }
      if (turn.toolCalls.length > 0) {
        if ((!allowTools && !replay) || !toolRegistry) throw new AgentError('budget_exceeded', 'Tool budget exceeded.');
        const remainingBudget = replay?.pending.remainingBudget ?? Math.max(0, toolCallBudget - state.toolCallCount);
        if (spec.strictToolBudget && turn.toolCalls.length > remainingBudget) {
          throw new AgentError('budget_exceeded', 'Tool budget exceeded.');
        }
        if (!replay) {
          state.usedTools = true;
          state.toolCallCount += Math.min(turn.toolCalls.length, remainingBudget);
          if (turn.toolCalls.length >= remainingBudget) closeTools('budget');

          state.messages.push({
            role: 'assistant', content: turn.content || null, tool_calls: turn.toolCalls,
            ...(turn.providerTurn ? { providerTurn: turn.providerTurn } : {}),
            ...(turn.reasoningContent ? { reasoningContent: turn.reasoningContent } : {}),
          });
          await options.sink?.onProgress?.({ phase: 'checking' });
        }

        // Freeze authorization at the original round boundary, including across a mid-batch pause.
        const declared = replay?.pending.activated ?? [...activeSet];
        const calls = turn.toolCalls.map((call, idx) => {
          let args: unknown;
          try { args = JSON.parse(call.function.arguments); } catch { /* reported as invalid_args */ }
          const proxy = call.function.name === callDiscoveredToolName;
          const target = proxy && isRecord(args) && typeof args.tool === 'string' ? args.tool : '';
          const candidate = proxy && toolRegistry.has(callDiscoveredToolName) && toolRegistry.get(target);
          const resolved = candidate && (candidate.allowProxy || (candidate.discoverable && activeSet.has(target)));
          const raw = resolved && isRecord(args) ? (args.arguments === undefined ? {} : args.arguments) : args;
          return {
            call, name: resolved ? target : call.function.name, parsedArgs: isRecord(raw) ? raw : null,
            overBudget: idx >= remainingBudget, position: idx,
          };
        });
        const roundToolTelemetry: ToolCallTelemetry[] = replay?.pending.telemetry ?? [];
        let priorRecovery = recovery?.snapshot();

        const runOneCall = async (
          { call, name, parsedArgs, overBudget, position }: (typeof calls)[number], _index: number, priorRead?: Promise<unknown>,
        ): Promise<ToolExecutionOutput & { summary: string }> => {
          checkActive();
          const entry = toolRegistry.get(name);
          const toolSpec = entry?.discoverable && !(declared.includes(name) && activeSet.has(name)) ? undefined : entry;
          const resumed = replay && replay.pending.position === position;
          if (store) priorRecovery = recovery?.snapshot();
          const label = toolSpec?.label ?? `Tool · ${name}`, argSummary = parsedArgs && toolSpec?.summarizeArgs?.(parsedArgs);
          const stepId = `${round}:${call.id}`, startedAt = now();
          if (!resumed) await options.sink?.onToolStart?.({ id: stepId, name, label, ...(argSummary ? { summary: argSummary } : {}) });

          const makeCtx = (stepIndex: number): ToolContext => ({
            round, step: stepIndex, callId: call.id, priorRead: priorRead ?? Promise.resolve(), archive,
            ...definedProps({ signal: options.signal, effectLedger: options.effectLedger }),
          });
          const toolFail = (code: Parameters<typeof createToolError>[0], msg: string, summary: string, extra?: Parameters<typeof createToolError>[2]) =>
            toolSpec?.guidedErrors && (code === 'limit_exceeded' || code === 'access_revoked')
              ? { ...guidedFailure(name, code, 'arguments'), summary }
              : { content: JSON.stringify(createToolError(code, msg, extra)), summary, isError: true as const };

          let preTripped = false;
          const execInner = async (): Promise<ToolExecutionOutput & { summary: string }> => {
            if (overBudget) return toolFail('limit_exceeded', 'Use existing results.', 'Tool budget exhausted');
            // Only the checkpoint's matched call consumes the answer. The tool may be closed to new calls.
            if (resumed && parsedArgs) return { ...replay.result, summary: replay.result.summary ?? label };
            if (!toolSpec) {
              return toolFail('tool_unavailable', 'Tool unavailable.', 'Unavailable', {
                next: { tool: 'find_tools', args: { query: name } },
              });
            }
            if (!resumed && toolSpec.maxCallsPerTurn !== undefined) {
              const counts = state.limitedToolCalls ??= {};
              const count = (Object.hasOwn(counts, name) ? counts[name]! : 0) + 1;
              if (count > toolSpec.maxCallsPerTurn) return toolFail('limit_exceeded', 'Use existing results.', 'Tool limit');
              counts[name] = count;
            }
            if (!parsedArgs) return toolSpec.guidedErrors
              ? { ...guidedFailure(name, 'invalid_args', 'arguments'), summary: label }
              : toolFail('invalid_args', 'Expected JSON object.', 'Invalid args', { field: 'arguments' });
            for (const h of hookList) {
              const decision = await h.beforeToolCall?.({ round, name, args: parsedArgs, state });
              if (decision?.block) return toolFail('access_revoked', decision.reason, `Blocked · ${name}`);
            }
            if (doomLoopCfg !== false && state.doomLoop) {
              const preLoop = handleLoopCheck(checkAndRecordDoomLoop(state.doomLoop, round, name, parsedArgs, 'pending', doomLoopCfg));
              preTripped = preLoop.tripped;
              if (preTripped) return toolFail('limit_exceeded', preLoop.reason ?? 'Loop detected.', `Loop · ${name}`);
            }
            checkActive();
            if (toolRegistry.get(name) !== toolSpec) return toolFail('access_revoked', 'Tool unavailable.', label);
            if (name === 'find_tools') {
              const found = await toolRegistry.findTools(parsedArgs.query, state.limitedToolCalls, parsedArgs.example);
              for (const matched of found.matchedNames) {
                if (!state.activeDiscoveredTools.includes(matched)) state.activeDiscoveredTools.push(matched);
              }
              return { content: found.content, summary: found.summary };
            }
            const stepIndex = roundBase + position + 1;
            if (name === callDiscoveredToolName) {
              return toolFail('invalid_args', 'Expected a discoverable tool name', 'Invalid tool', { field: 'tool' });
            }
            if (toolSpec.discoverable || toolSpec.allowProxy || options.validateToolArgs !== false) {
              const schemaErr = validateToolSpecArgs(toolSpec, parsedArgs);
              if (schemaErr) return { ...schemaErr, summary: `Invalid arguments · ${name}` };
            }
            const out = await runJournaledTool(
              name, parsedArgs, round, stepIndex, name !== 'open_tool_result' && toolSpec.journaled !== false,
              async () => {
                const rawOut = await toolSpec.execute(toolSpec.parseArgs ? toolSpec.parseArgs(parsedArgs) : parsedArgs, makeCtx(stepIndex));
                return typeof rawOut === 'string' ? { content: rawOut } : rawOut;
              },
            );
            if ('kind' in out) {
              if (store && remaining > 0) throw new SuspendCall(out, position);
              return toolFail('limit_exceeded', 'Suspension unavailable. Continue without user input.', 'Suspension limit');
            }
            const summary = out.summary ?? toolSpec.summarizeResult?.(parsedArgs, out.content)
              ?? `${label} · ${safeSlice(out.content, 120)}`;
            return { ...out, summary };
          };

          const emitEnd = async (out: ToolExecutionOutput & { summary: string }) => {
            const result = spec.transformToolResult?.(name, parsedArgs ?? {}, out) ?? out;
            // A surface can reject an apparently successful but unverifiable
            // receipt. Preserve that decision when the registry is rebuilt.
            if (recovery && parsedArgs && result !== out && result.isError) {
              try {
                const receipt: unknown = JSON.parse(result.content);
                if (isRecord(receipt) && receipt.retryable === false) recovery.close(name, parsedArgs);
              } catch { recovery.close(name, parsedArgs); }
            }
            const durationMs = Math.max(0, now() - startedAt);
            const meta = parseToolOutcomeMeta(result.content, result.isError);
            // Recoverable argument corrections are not execution failures; keep them neutral for the breaker.
            const loopRelevant = meta.status !== 'error' || meta.errorCode !== 'invalid_args';
            if (!preTripped && loopRelevant && doomLoopCfg !== false && state.doomLoop && parsedArgs) {
              handleLoopCheck(checkAndRecordDoomLoop(state.doomLoop, round, name, parsedArgs, meta.status === 'error' ? 'error' : 'ok', doomLoopCfg));
            }
            roundToolTelemetry[position] = {
              id: stepId, name, durationMs, status: meta.status, ...(meta.errorCode && { errorCode: meta.errorCode }),
            };
            for (const h of hookList) await h.afterToolCall?.({ round, name, args: parsedArgs ?? {}, result, durationMs, state });
            const endSummary = argSummary ?? result.summary.split('\n')[0]?.trim().slice(0, 80);
            await options.sink?.onToolEnd?.({ id: stepId, name, label, status: meta.status, durationMs, ...(endSummary ? { summary: endSummary } : {}) });
            return result;
          };

          try {
            // An exact schema lookup can be the recovery step offered by a
            // failed call. It must also consume that offer before a retry.
            const result = overBudget || !toolSpec || !recovery
              ? await execInner() : await recovery.run(name, parsedArgs ?? {}, execInner);
            return await emitEnd(result);
          } catch (error) {
            if (error instanceof SuspendCall) throw error;
            if (isFatalToolError(error, options.signal)) {
              await options.sink?.onToolEnd?.({ id: stepId, name, label, status: 'error', durationMs: Math.max(0, now() - startedAt), ...(argSummary ? { summary: argSummary } : {}) });
              throw error;
            }
            const errMsg = error instanceof Error ? safeSlice(error.message, 300) : 'Tool failed.';
            if (parsedArgs) recovery?.close(name, parsedArgs);
            if (toolSpec?.guidedErrors) return await emitEnd({
              ...guidedFailure(name, 'access_revoked', 'arguments'), summary: label,
            });
            return await emitEnd({
              content: JSON.stringify({ ok: false, code: 'tool_error', message: `${name} failed: ${errMsg}` }),
              summary: `Error · ${name}`, isError: true,
            });
          }
        };

        const offset = replay?.pending.position ?? 0;
        if (replay && calls[offset]?.call.id !== replay.pending.tool_call_id) throw new Error('Invalid pending tool call');
        try {
          await executeToolBatch(calls.slice(offset), {
            readLimit: 4,
            ...(options.legacyReadOrder ? { legacyReadOrder: true } : {}),
            access: ({ name, parsedArgs, overBudget, position }) => {
              // No later write may pass an interaction, including within a parallel provider batch.
              const spec = toolRegistry.get(name);
              if (!spec || (spec.discoverable && !activeSet.has(name))) return 'serial';
              if (store) {
                if (options.legacyReadOrder || replay?.pending.position === position || !spec.independentRead ||
                    overBudget || !parsedArgs) return 'serial';
                return toolRegistry.accessFor(name, parsedArgs) === 'read' ? 'read' : 'serial';
              }
              if (overBudget || !parsedArgs || name === 'find_tools' || name === 'open_tool_result') return 'read';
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
        } catch (error) {
          if (!(error instanceof SuspendCall) || !store) throw error;
          checkActive();
          const checkpoint = { ...identity, sessionId: store.sessionId, id: randomUUID() };
          const { request, position } = error;
          state.archivedResults = archive.snapshot();
          state.activatedSkills = [...new Set([...state.activatedSkills!, ...roundActivatedSkills])];
          await store.save(checkpoint, {
            state, position, turn, remainingBudget, remaining: remaining - 1, suspendedAt: now(),
            tool_call_id: calls[position]!.call.id, activated: declared,
            roundSkills: roundActivatedSkills, telemetry: roundToolTelemetry,
            ...(priorRecovery ? { recovery: priorRecovery } : {}), request,
          } satisfies PendingTurn);
          return { kind: 'suspended', checkpoint, interaction: request.interaction };
        }

        state.archivedResults = archive.snapshot();
        for (const sk of roundActivatedSkills) {
          if (!state.activatedSkills!.includes(sk)) state.activatedSkills!.push(sk);
        }
        await recordRoundTelemetry(round, turn.roundMeta, roundToolTelemetry, roundActivatedSkills);
        const polled = await pollSteerWithLedger(roundBase, round, turn.toolCalls.length, false);
        for (const steer of polled.steers) appendSteering(steer.text);
        await options.onCheckpoint?.(cloneState(state));
        if (spec.isComplete?.(state, input)) return await finishTurn();
        if (state.round + 1 < maxRounds + Math.min(1, state.protocolLeakRetries ?? 0)) maybeStartPrewarm();
        advance(turn.toolCalls.length);
        continue;
      }

      await recordRoundTelemetry(round, turn.roundMeta, [], []);
      let nextTurn: { texts: readonly string[]; assistant?: string; steering?: boolean } | null = null;
      if (turn.protocolSwallowed && !spec.strictCompletion) {
        if ((state.protocolLeakRetries ?? 0) >= 1) {
          throw new AgentError('model_failed', 'Model returned only protocol markup.');
        }
        state.protocolLeakRetries = (state.protocolLeakRetries ?? 0) + 1;
        closeTools('final_round');
        state.lastText = '';
        nextTurn = { texts: ['Tools are disabled. Answer in the user language without protocol markup.'] };
      } else if (turn.truncated && maxContinuations > 0 && (state.continuations ?? 0) < maxContinuations && turn.content.trim()) {
        state.continuations = (state.continuations ?? 0) + 1;
        nextTurn = {
          texts: ['Continue the truncated reply from its last word without repeating it.'],
          assistant: safeSlice(turn.content, 16_000),
        };
      } else {
        const combined = !spec.needsMoreWork || spec.nudgeAfterFollowUps === true;
        const polled = await pollSteerWithLedger(roundBase, round, 0, combined);
        const queued = spec.nudgeAfterFollowUps ? [...polled.steers, ...polled.followUps] : polled.steers;
        if (queued.length > 0) {
          nextTurn = { steering: true, texts: queued.map(s => s.text), ...(turn.content.trim() ? { assistant: turn.content } : {}) };
        } else {
          const nudge = state.nudges < maxNudges ? ((await spec.needsMoreWork?.(state, input)) ?? null) : null;
          if (nudge) {
            state.nudges += 1;
            nextTurn = { texts: [nudge], ...(turn.content.trim() ? { assistant: safeSlice(turn.content, 4_000) } : {}) };
          } else {
            const followUps = combined ? polled.followUps : await pollFollowUpWithLedger(roundBase, round);
            if (followUps.length > 0) {
              nextTurn = { steering: true, texts: followUps.map(e => e.text), ...(turn.content.trim() ? { assistant: turn.content } : {}) };
            }
          }
        }
      }
      if (nextTurn) {
        if (nextTurn.assistant) state.messages.push({ role: 'assistant', content: nextTurn.assistant });
        for (const content of nextTurn.texts) {
          if (nextTurn.steering) appendSteering(content);
          else state.messages.push({ role: 'user', content });
        }
        if (state.round + 1 < maxRounds + Math.min(1, state.protocolLeakRetries ?? 0)) maybeStartPrewarm();
        advance(0);
        continue;
      }
      return await finishTurn();
    }
    return await finishTurn();
  } finally {
    abortActivePrewarm();
    if (ownsRegistration) registry.unregisterTurn(turnId);
  }
}

export function runAgent<I, O>(spec: AgentSpec<I, O>, input: I, options: SuspendableOptions): Promise<AgentOutcome<O>>;
export function runAgent<I, O>(spec: AgentSpec<I, O>, input: I, options: AgentRunOptions): Promise<AgentRunResult<O>>;
export async function runAgent<I, O>(spec: AgentSpec<I, O>, input: I, options: AgentRunOptions | SuspendableOptions) {
  if ('checkpointStore' in options) {
    suspensionLimit(options);
    const turnId = options.turnId ?? `${spec.id}-${randomUUID()}`;
    const identity = { agentId: spec.id, turnId };
    const prior = await options.checkpointStore.begin(identity);
    if (prior?.kind === 'completed') {
      return { kind: 'done' as const, result: prior.result as AgentRunResult<O> };
    }
    if (prior?.kind === 'suspended') {
      const checkpoint = { ...identity, sessionId: options.checkpointStore.sessionId, id: prior.id };
      if (prior.queued) return resumeAgent(checkpoint, prior.queued, spec, input, options);
      return { kind: 'suspended' as const, checkpoint, interaction: (prior.payload as PendingTurn).request.interaction };
    }
    return runLoop(spec, input, { ...options, turnId }, prior?.kind === 'resumed' ? (prior.payload as Resume) : undefined);
  }
  const outcome = await runLoop(spec, input, options);
  return outcome.kind === 'suspended' ? outcome : outcome.result;
}

export async function resumeAgent<I, O>(
  checkpoint: AgentCheckpoint, toolResult: ToolExecutionOutput | ({ ok: boolean } & Record<string, unknown>),
  spec: AgentSpec<I, O>, input: I, options: SuspendableOptions,
): Promise<AgentOutcome<O>> {
  suspensionLimit(options);
  if (checkpoint.agentId !== spec.id || checkpoint.sessionId !== options.checkpointStore.sessionId ||
      (options.turnId !== undefined && options.turnId !== checkpoint.turnId)) {
    throw new AgentError('invalid_input', 'Checkpoint scope mismatch');
  }
  const result = 'ok' in toolResult ? { content: JSON.stringify(toolResult), isError: !toolResult.ok } : toolResult;
  const taken = await options.checkpointStore.take(checkpoint, result);
  if (!taken) throw new AgentError('invalid_input', 'Checkpoint no longer pending');
  if (taken.kind === 'completed') return { kind: 'done' as const, result: taken.result as AgentRunResult<O> };
  return runLoop(spec, input, { ...options, turnId: checkpoint.turnId }, { pending: taken.pending as PendingTurn, result });
}
