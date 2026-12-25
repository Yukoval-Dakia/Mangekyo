import { limitCompanionDiagrams, stripArtifactAnchors } from '@mangekyo/presentation-runtime';
import {
  MKX_MAX_BLOCKS, splitMkxSegments, stripMkxToFallback, validateMkxIllustration, validateMkxSource, type MkxTrial,
} from '@mangekyo/presentation-runtime/mkx';
import type { AssembledLearnerContext } from '@mangekyo/kernel';
import {
  AgentBudgets, buildAnchoredDeterministicSummary, computeContextBudget, createLlmContextCompactor,
  estimateTokens, formatCommittedCompactionSummary, globalTurnSteeringRegistry, runAgent, ToolRegistry,
  type AgentRunOptions, type AgentSpec, type AgentTurnMessage, type ContextCompactor,
} from '@mangekyo/executor-agent-platform';
import {
  providerProtocol, TeachingError, type CompletionTransport, type CompletionUsage,
} from '@mangekyo/executor-llm-transport';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { forwardProgress, mapAgentErrorToTeachingError, turnUsage } from '../authoring-shared.ts';
import {
  buildCompanionSpecs, companionSynonyms, planCompanionTurn, collectToolCitations, companionRecallCitations, witnessedCitations,
  ledgerFromRunEffect, mergeTeachingCraft,
  type CompanionMemoryHandle, type CompanionMemoryPacket, type CompanionMessage, type CompanionTurnHandle,
  type CompanionTurnOptions, type PreparedPythonAttempts, type StudyAgentOptions,
} from '../companion-tools.ts';
import { checkCompanionReceipts, pendingCompanionReceipt } from '../companion-receipts.ts';
import { createCompanionReview } from '../companion-review.ts';
import { evaluateCrisisSupport, type CarePauseSignal } from '../crisis-support.ts';
import { selectedNoteDelivery, selectedNoteReply, type FirstTurnJitContext } from '../first-turn-jit.ts';
import type { TeachingActivity, TeachingDependencies } from '../index.ts';
import {
  collectAllowedCitationIds, extractCitedIds, sanitizeInlineCitations, stripPendingCiteTail,
} from '@mangekyo/presentation-runtime/inline-citations';
import {
  motifReportSpec, reflectionSpec, type ReflectionOffer, type MotifReport,
  type FeynmanTurnMeta, type LearningTools, type StandingDirectiveDraft,
} from '../learning-tools.ts';
import { McpTurnConnections, type McpServer } from '../mcp-client.ts';
import {
  classroomFocusMessage, companionGenerativeUiGuidance, companionInlineCitationGuidance, companionText, companionVisualModeGuidance,
  companionRecallGuidance, DEFAULT_TEACHING_SKILL_REGISTRY, liveClassroomPrompt,
  stopCompanionQuestions, teachingDecision,
  type TeachingCraftSignals,
} from '../teaching-skills.ts';
import {
  assembleCompanionFeedback, composeCompanionMaterial, createOpenMemoryRegionHandler, isMetadataOnlyLearningMemory,
  planNextTurnSessionCompaction, shouldForwardCompanionProgress, validateFirstTurnJitConfig, walkCompanionHistory,
  type GuardableTurn, type HistoryReply, type SessionCompactionCheckpoint,
} from '../turn-context.ts';
import type { SessionCompactionPrewarmer } from '../session-compaction-cache.ts';
import { ChangedEvidence } from '../turn-errors.ts';
import { exposeRecalledItems, type TurnMemoryRead } from '../turn-witness.ts';
import { recalledEvidence, type RecallExposure } from '../recall-evidence.ts';
import type {
  ObservedClassroomItem, TurnFactWitness, TurnMemoryPacket, TurnSlotBasis, TurnSlotInput, TurnWitnessLedger, TurnWorkspaceWitness,
} from '../turn-witness.ts';
import { createMountGuard } from '../mount-guard.ts';
import { classroomModelPrompt, parseClassroomTurnReply } from './classroom-skill.ts';
import { lessonFocus, lessonQuotations, quoteLessonReply } from './lesson-reading.ts';

export type {
  CompanionMemoryHandle, CompanionMemoryPacket, CompanionMessage, CompanionTurnHandle,
  CompanionTurnOptions, PreparedPythonAttempts, StudyAgentOptions,
};
const nonCitationTools = new Set([
  'propose_reflection',
  'report_motif_counterexample',
  'exa_search', 'read_file', 'write_file', 'find_tools', 'run_sandbox', 'read_skill', 'read_skill_resource', 'report_feynman_progress',
]);
export const companionSchoolCopilotGuidance = companionText('school-copilot');

const CALC_HANDLE_RE = /@calc_[a-zA-Z0-9_-]+/;
const PURE_ONLY_ERR = JSON.stringify({ ok: false, code: 'tool_unavailable', message: '未开放工作区访问，本轮仅支持纯概念交互图解。' });
const CALC_DENIED_ERR = JSON.stringify({
  ok: false, code: 'tool_unavailable', field: 'calcBindings', message: '未开放工作区访问时不能引用工作区验算句柄。',
});

function hasWorkspaceCalcRef(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return CALC_HANDLE_RE.test(value);
  if (depth > 24 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(item => hasWorkspaceCalcRef(item, depth + 1));
  return Object.entries(value).some(
    ([k, v]) => ((k === 'calcBindings' || k === 'calcHandles') && Array.isArray(v) && v.length > 0) || hasWorkspaceCalcRef(v, depth + 1),
  );
}

function purePresentationWorkspace<TWitness extends TurnWorkspaceWitness, TWrite>(
  raw: CompanionTurnHandle<TWitness, TWrite>,
): NonNullable<StudyAgentOptions['tools']>['workspace'] {
  if (!raw.presentationTool) return undefined;
  type RecvImg = Parameters<CompanionTurnHandle<TWitness, TWrite>['execute']>[3];
  const run = async (name: string, args: Record<string, unknown>, step: number, receiveImage?: RecvImg) => {
    if (name !== 'mount_artifact' || args.sentenceBreaks !== undefined) return PURE_ONLY_ERR;
    if (args.calcBindings !== undefined || hasWorkspaceCalcRef(args.view)) return CALC_DENIED_ERR;
    return raw.execute(name, args, step, receiveImage);
  };
  return {
    presentationOnly: true as const,
    presentationTool: raw.presentationTool,
    writes: () => [],
    execute: (name, args, step, img) => run(name, args, step, img),
    executeRead: (name, args, step, _prior, img) => run(name, args, step, img),
  };
}

export class InteractionSuspended extends Error {}

function extractLearnerUtterances(messages: readonly AgentTurnMessage[], probes?: Map<string, string>): string[] {
  const askIds = new Set<string>();
  const out: string[] = [];
  for (const msg of messages) {
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') out.push(msg.content);
      else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part.type === 'text' && typeof part.text === 'string') out.push(part.text);
        }
      }
      continue;
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) if (call.function.name === 'ask_learner') askIds.add(call.id);
      continue;
    }
    if (msg.role === 'tool' && msg.name === 'ask_learner' && !msg.is_error && askIds.has(msg.tool_call_id)) {
      try {
        const parsed = JSON.parse(msg.content) as {
          checkId?: string; answers?: readonly { value?: { kind?: unknown; value?: unknown } }[];
        };
        for (const item of parsed.answers ?? []) {
          if (item?.value?.kind !== 'text' || typeof item.value.value !== 'string') continue;
          out.push(item.value.value);
          if (parsed.checkId && parsed.answers?.length === 1) probes?.set(item.value.value.trim(), parsed.checkId);
        }
      } catch { /* ignore non-json tool payloads */ }
    }
  }
  return out;
}

export async function runCompanionAgent(
  initial: AgentTurnMessage[],
  options: CompanionTurnOptions & {
    discoverTools?: boolean; metadataOnlyMessage?: AgentTurnMessage; useMkx?: boolean; stopQuestions?: boolean; craft?: string;
    signals?: TeachingCraftSignals;
    learnerMessages?: readonly string[];
  },
  streamReply = false,
) {
  const connections = new McpTurnConnections();
  try {
    const workspace = options.tools?.workspace;
    const deliveries = new Map<string, Parameters<NonNullable<StudyAgentOptions['onMemoryDelivered']>>[0]>(
      options.initialDeliveries ?? [],
    );
    const allowedCitationIds = new Set<string>(options.initialCitations ?? []);
    const receipts = { draft: Boolean(options.initialReceipts?.draft), memory: Boolean(options.initialReceipts?.memory) };
    // On resume the journal, including an empty allowlist, owns the conversation's source set.
    const restored = options.initialCitations !== undefined;
    if (streamReply && !restored) {
      for (const { witness, catalog } of companionRecallCitations(options.assembledContext, options.turnId)) {
        if (catalog) continue;
        allowedCitationIds.add(witness.id);
      }
    }
    const hasCitationTools = Boolean((workspace && !workspace.presentationOnly) || options.learningTools || options.memoryTools);
    const jit = options.jitContext?.slots;
    if (jit && !restored) {
      const { anchor, bridge, misconception, pedagogy, rules } = jit;
      for (const item of [
        anchor?.noteRead ? undefined : anchor?.version, anchor?.draftDiff, anchor?.uiState, anchor?.shownHints,
        bridge?.note, bridge?.oldMistake, bridge?.masteredProblem, misconception,
        ...(pedagogy?.playbooks ?? []), pedagogy?.refusal, rules?.rule, rules?.unpresentedSteps,
      ]) if (item) allowedCitationIds.add(item.ref);
    }
    if (!restored) for (const src of [
      options.learningMemory,
      options.currentLearningObject,
      options.classroomChat ? undefined : options.classroomEvidence,
    ]) {
      collectAllowedCitationIds(src, allowedCitationIds);
    }
    const messages = [...initial];
    if (streamReply && hasCitationTools && !initial.some(m => m.role === 'system' && m.content.includes(companionInlineCitationGuidance))) {
      const insertAt = messages.findIndex(m => m.role !== 'system');
      messages.splice(insertAt === -1 ? messages.length : insertAt, 0, { role: 'system', content: companionInlineCitationGuidance });
    }
    if (
      streamReply &&
      options.learningTools?.definitions.manage_activity &&
      !messages.some(m => m.role === 'system' && m.content.includes('reconcile_schoolwork'))
    ) {
      const insertAt = messages.findIndex(m => m.role !== 'system');
      messages.splice(insertAt === -1 ? messages.length : insertAt, 0, { role: 'system', content: companionSchoolCopilotGuidance });
    }
    let liveMessages: readonly AgentTurnMessage[] = options.learnerMessages ? [] : messages;
    const built = await buildCompanionSpecs({
      ...options,
      connections,
      learnerTexts: () => [...(options.learnerMessages ?? []), ...extractLearnerUtterances(liveMessages)],
      onResultMeta(_callId, name, isError, content, preview, delivery) {
        if (!nonCitationTools.has(name) && !name.startsWith('mcp_') && !isError) {
          collectToolCitations(allowedCitationIds, content, preview);
        }
        if (delivery) deliveries.set(_callId, delivery);
      },
    });
    const { residentHints } = built;
    const pair = options.interaction?.boundPair;
    const ask = options.stopQuestions ? undefined : options.interaction?.tool;
    const specs = pair ? (ask ? [ask] : []) : ask ? [...built.specs, ask] : built.specs;
    if (options.readLesson) specs.push(options.readLesson);
    if (!pair && options.recordMotif) specs.push(motifReportSpec(options.recordMotif, learnerQuote => {
      const probes = new Map<string, string>();
      extractLearnerUtterances(liveMessages, probes);
      const checkId = probes.get(learnerQuote);
      if (checkId) return { learnerQuote, checkId };
      if (options.motifAnswer?.trim() === learnerQuote) return { learnerQuote };
      return undefined;
    }));
    const skills = built.skills ?? options.skillRegistry ?? (ask ? DEFAULT_TEACHING_SKILL_REGISTRY : undefined);
    const registry = new ToolRegistry({
      synonyms: companionSynonyms, specs,
      toolSurface: {
        kind: specs.some(spec => spec.discoverable) ? 'progressive' : 'resident',
        archive: Boolean(options.tools || options.learningTools),
      },
      ...(options.embedTexts ? { embedTexts: options.embedTexts } : {}),
      ...(residentHints ? { residentHints, maxEmptyFindTools: 2 } : {}),
    });
    const mountGuard = createMountGuard(registry, options.turnId, options.useMkx);
    const sources = () => {
      if (options.turnId) allowedCitationIds.delete(options.turnId);
      return options.citationBasis ? witnessedCitations(allowedCitationIds, options.citationBasis()) : allowedCitationIds;
    };
    let activeCitations = sources();
    options.bindAgentState?.(() => ({
      citations: [...sources()],
      deliveries: [...deliveries],
    }));
    const cleanReply = (text: string) => {
      const cited = sanitizeInlineCitations(text, activeCitations);
      return streamReply ? stripArtifactAnchors(cited) : cited;
    };
    const { toolCallBudget } = options;
    const budget = workspace || options.learningTools ? AgentBudgets.full : AgentBudgets.brief;
    const rounds = toolCallBudget === undefined ? budget.maxRounds : Math.floor(toolCallBudget) + 1;
    const review = createCompanionReview(options, rounds, cleanReply);
    let checkPrediction: boolean | 'joint' = false;
    const confirmDelivery = options.learningTools?.onDelivered ?? options.onMemoryDelivered;
    const spec: AgentSpec<
      AgentTurnMessage[],
      {
        message: string; reportedModel?: string; usage?: CompletionUsage; trace?: string[];
        completion?: 'receipts_only'; savedTurnState?: unknown;
      }
    > = {
      id: 'companion',
      ...(skills ? { skills } : {}),
      hooks: {
        beforeModelCall: ({ messages, state }) => {
          const excerpts = options.prepareMemorySend?.(messages);
          activeCitations = sources();
          review.prepare(state, messages, activeCitations, excerpts);
        },
        beforeToolCall: input => {
          // On resume the rebuilt prompt can differ from the saved journal.
          // Keep the ask/answer pairs, but only accept journaled steering as new user text.
          const { messages, steeringMessageIndices } = input.state;
          liveMessages = options.learnerMessages
            ? messages.filter((m, i) => m.role !== 'user' || steeringMessageIndices?.includes(i))
            : messages;
          return mountGuard.beforeToolCall?.(input);
        },
        afterToolCall: ({ name, state }) => {
          if (ask?.name === name && ask.maxCallsPerTurn !== undefined &&
              (state.limitedToolCalls?.[name] ?? 0) >= ask.maxCallsPerTurn) {
            registry.unregister(name);
          }
        },
        afterModelCall: ({ telemetry }) => options.onRound?.(telemetry),
      },
      toolRecovery: mountGuard.recovery,
      transformToolResult: mountGuard.transformToolResult,
      cacheTtl: '1h',
      ...budget,
      ...(options.inquiryScope && { strictCompletion: true, fallbackToJsonOnTool400: false }),
      ...(options.inquiryScope === 'selection-only' && { maxModelCalls: 1 }),
      ...(toolCallBudget !== undefined ? { toolCallBudget, maxRounds: rounds } : {}),
      ...(options.maxCompletionTokens !== undefined ? { maxTokens: options.maxCompletionTokens } : {}),
      verifyModelFamily: true,
      parallelToolCalls: Boolean(options.learningTools || (workspace?.executeRead && providerProtocol(options.provider) !== 'anthropic')),
      buildInitialMessages: m => m,
      ...(registry.definitions().length ? { tools: () => registry } : {}),
      transformContext(ctx, state, tools) {
        activeCitations = sources();
        const messages = [...ctx];
        const capabilities = mountGuard.capabilities(tools, Boolean(options.stopQuestions));
        const decision = teachingDecision(options.signals ?? {}, capabilities);
        checkPrediction = false;
        const planning = !capabilities.stopQuestions && capabilities.latestMount === 'none' && capabilities.latestAsk === 'none';
        const visual = planning && capabilities.canMount && options.provider.visualMode !== 'simple';
        const content = [
          pair && capabilities.canAsk && '已绑定旧题，用 ask_learner 发起 discriminate，题面和选项由宿主提供。',
          // Recompute pacing after a checkpoint. Do not replay tool-dependent suggestions on fallback or after a response.
          options.stopQuestions || (planning && tools.length) ? options.craft : undefined,
          companionRecallGuidance(messages, tools),
          ...(visual ? [options.useMkx ? companionText('mkx') : companionGenerativeUiGuidance] : []),
          ...(!options.useMkx && (visual || options.provider.visualMode === 'simple')
            ? [companionVisualModeGuidance(options.provider.visualMode)] : []),
          ...(decision.canProbe ? [companionText('interactions')] : []),
          decision.canReviewReceipt ? companionText('review-response') : undefined,
          capabilities.latestAsk === 'failed' && !decision.canProbe ? companionText('failed-card') : undefined,
          companionText('response-capabilities'),
          options.classroomChat && companionText('classroom-chat'),
          capabilities.stopQuestions ? companionText('stop-response')
            : capabilities.latestMount === 'actionable' ? companionText('mounted-response') : companionText('standalone-response'),
          decision.evidence.recentOutcome ? companionText('recent-performance') : undefined,
          decision.evidence.practice ? companionText('practice-contrasts') : undefined,
          companionText('teaching-decision'),
          JSON.stringify({
            ...capabilities, decision,
            remainingToolCalls: tools.length ? Math.max(0, (toolCallBudget ?? budget.toolCallBudget) - state.toolCallCount) : 0,
            ...(tools.includes('call_discovered_tool') && { discovered: state.activeDiscoveredTools }),
          }),
          capabilities.latestAsk === 'skipped' ? companionText('skipped-response') : undefined,
        ].filter(Boolean).join('\n');
        const first = messages.findIndex(m => m.role !== 'system');
        // Keep capability limits in the system role. Dynamic cache tails travel as user text.
        messages.splice(first === -1 ? messages.length : first, 0, { role: 'system', content });
        return messages;
      },
      transformStreamText: v => cleanReply(stripPendingCiteTail(options.classroomChat ? quoteLessonReply(v, options.classroomQuotes) : v)),
      maxNudges: 1, nudgeAfterFollowUps: true,
      needsMoreWork: review.request,
      onModelAccepted(ctx, state) {
        options.noteDelivery?.remember(ctx, state);
        options.acceptMemorySend?.(ctx);
        if (!confirmDelivery) return;
        for (const m of ctx) {
          if (m.role !== 'tool') continue;
          const d = deliveries.get(m.tool_call_id);
          if (d && !m.is_error) {
            confirmDelivery(d);
            deliveries.delete(m.tool_call_id);
          }
        }
      },
      async finalize(state) {
        const repair = state.steeringMessageIndices?.length ? undefined : review.diagram;
        if (state.lastTruncated && !repair) throw new TeachingError('provider_incomplete', '模型回复被长度限制截断，请缩小范围或继续提问。');
        const writes = options.learningTools?.writes() ?? workspace?.writes();
        activeCitations = new Set(sources());
        for (const w of writes ?? []) if (w.id !== options.turnId) collectAllowedCitationIds(w.id, activeCitations);
        const answer = state.lastText ? cleanReply(state.lastText).trim() : '';
        const msg = repair ? repair.accept(state.lastTruncated ? '' : answer) : answer;
        const savedTurnState = options.captureTurnState?.();
        const meta = {
          ...(state.reportedModel ? { reportedModel: state.reportedModel } : {}),
          ...turnUsage(state),
          ...(savedTurnState !== undefined ? { savedTurnState } : {}),
        };
        if (pair) {
          const { latestAsk, stopQuestions } = mountGuard.capabilities([], Boolean(options.stopQuestions));
          const { before, change, after } = pair.contrast;
          let message = '本次盲选没有完成，请回到今天重新选择。';
          if (stopQuestions || latestAsk === 'skipped') message = '已停止这次盲选。';
          else if (pair.complete && latestAsk === 'answered')
            message = `第一题只改一个条件：${change}。原来是${before}，改变后对比「${after[0]}」和「${after[1]}」。`;
          return { message, ...meta };
        }
        if (!msg && writes?.length)
          return {
            message: '已为你完成这次保存。之后可以在「我」页面随时查看、修改或撤回。',
            completion: 'receipts_only',
            trace: state.trace,
            ...meta,
          };
        if (!msg || msg.length > 12_000) throw new TeachingError('provider_response', '模型没有返回可用的答复。');
        const stopped = mountGuard.capabilities([], Boolean(options.stopQuestions)).stopQuestions;
        const reply = !stopped && (options.useMkx || options.tools?.workspace?.presentationOnly)
          ? limitCompanionDiagrams(msg) : stripMkxToFallback(msg, { preserveSymbols: true });
        const message = review.publish(streamReply ? checkCompanionReceipts(reply, receipts) : reply);
        if (streamReply && review.tentative) await options.onTextDelta?.(message);
        return { message, ...meta, ...(state.trace.length ? { trace: state.trace } : {}) };
      },
    };
    const emit = (a: TeachingActivity) => {
      if (streamReply && options.onActivity) return options.onActivity(a);
    };
    const runOptions: AgentRunOptions = {
      provider: options.provider,
      ...(options.inquiryScope && { maxRetries: 0 }),
      ...(options.inquiryScope === 'selection-only' && {
        steering: { pollSteer: async () => [], pollFollowUp: async () => [] },
      }),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.turnId ? { turnId: options.turnId, steeringRegistry: globalTurnSteeringRegistry } : {}),
      effectLedger: ledgerFromRunEffect(
        options.runEffect,
        { jitContext: Boolean(options.jitContext), learningMemory: Boolean(options.learningMemory) },
      ),
      requireDispatch: Boolean(options.jitContext),
      legacyReadOrder: !options.learningTools,
      ...(options.turnTimeoutMs !== undefined ? { turnTimeoutMs: options.turnTimeoutMs } : {}),
      useRecoveryGuard: Boolean(options.learningTools || ask || workspace || registry.has('run_sandbox')),
      sink: {
        ...forwardProgress(options.onProgress && (async progress => {
          if (progress.phase !== 'replying' || (!pair && !review.diagram && !review.tentative)) await options.onProgress?.(progress);
        })),
        ...(streamReply && !pair && options.onTextDelta ? { onTextDelta: async (delta: string) => {
          if (!review.tentative && !review.diagram) await options.onTextDelta?.(delta);
        } } : {}),
        onThinking: delta => pair ? undefined : emit({ kind: 'thinking', delta }),
        onToolStart: info => emit({ kind: 'tool', step: { ...info, status: 'running' } }),
        onToolEnd: info => {
          if (info.status === 'done' && info.name === 'propose_standing_directive') receipts.draft = true;
          if (info.status === 'done' && info.name === 'save_belief') receipts.memory = true;
          return emit({ kind: 'tool', step: info });
        },
      },
    };
    if (!options.interaction) {
      const result = await runAgent(spec, messages, runOptions);
      options.noteDelivery?.finish(result.state);
      return result.output;
    }
    const outcome = await runAgent(spec, messages, {
      ...runOptions, checkpointStore: options.interaction.store, maxSuspensions: 2,
    });
    if (outcome.kind === 'suspended') throw new InteractionSuspended();
    options.noteDelivery?.finish(outcome.result.state);
    return outcome.result.output;
  } catch (error) {
    if (error instanceof InteractionSuspended) throw error;
    throw mapAgentErrorToTeachingError(error);
  } finally {
    await connections.close();
  }
}

export async function runCompanionTurn(
  question: string,
  publicHistory: readonly CompanionMessage[],
  material: string | undefined,
  dependencies: CompanionTurnOptions,
  prepare = false,
  preference?: string,
): Promise<{
  message: string;
  reportedModel?: string;
  usage?: CompletionUsage;
  trace?: string[];
  completion?: 'receipts_only';
  carePause?: CarePauseSignal;
  savedTurnState?: unknown;
}> {
  if (typeof question !== 'string' || !question.trim() || question.length > 4000)
    throw new TeachingError('invalid_input', '请输入有效的学习问题。');
  const crisis = evaluateCrisisSupport(question);
  if (crisis) return { message: crisis.message, carePause: crisis.carePause };
  const { messages: turnMsgs, useMkx, stopQuestions, craft, signals } =
    planCompanionTurn(question, publicHistory, material, dependencies, prepare, preference);
  // Progress replaces a draft and can preview valid partial geometry. A delta
  // cannot be retracted. Publish a diagram there once the whole fence is valid.
  const canDraw = !stopQuestions && (useMkx || dependencies.tools?.workspace?.presentationOnly);
  let pending = '', released = 0, deliveredBlocks = 0;
  const withhold = (text: string, preview: boolean) => {
    if (pendingCompanionReceipt(text) || /`+\s*(?:m|mk)?$/i.test(text)) return true;
    const opening = /`{3,}\s*mkx/i.exec(text);
    if (!opening) return false;
    if (!canDraw || (!preview && !text.includes('```', opening.index + opening[0].length))) return true;
    const blocks = splitMkxSegments(text, { streaming: preview }).filter(p => p.kind === 'mkx');
    const count = (preview ? 0 : deliveredBlocks) + blocks.length;
    if (count > MKX_MAX_BLOCKS || blocks.some(b => b.closed
      ? !validateMkxIllustration(b.source).ok
      : !preview || !validateMkxSource(b.source, { streaming: true }).ok)) return true;
    if (!preview) deliveredBlocks = count;
    return false;
  };
  const result = await runCompanionAgent(turnMsgs, {
    ...dependencies, useMkx, stopQuestions, craft, signals, discoverTools: true,
    learnerMessages: [...publicHistory.filter(m => m.role === 'user').map(m => m.content), question],
    async onProgress(progress) {
      if (progress.phase !== 'replying' || !withhold(progress.message, true)) await dependencies.onProgress?.(progress);
    },
    ...(dependencies.onTextDelta && { async onTextDelta(delta: string) {
      pending += delta;
      if (withhold(pending, false)) return;
      await dependencies.onTextDelta?.(pending);
      released += pending.length;
      pending = '';
    } }),
  }, true);
  if (pending && result.message.length > released) await dependencies.onTextDelta?.(result.message.slice(released));
  return result;
}

export async function executeCompanionTurn<
  TTurn extends GuardableTurn & {
    readonly textbookAsk?: { readonly kind: string; readonly question?: string } | undefined;
    readonly classroom?: { readonly mode: string };
    readonly currentObject?: { readonly basisDigest: string };
  },
  TWitness extends TurnWorkspaceWitness,
  TAssessment extends TurnSlotBasis,
  TRetention extends TurnSlotBasis,
  TMemoryPacket extends TurnMemoryPacket<TWitness>,
  TReply extends HistoryReply<TWitness>,
  TWrite,
  TCounter extends { readonly id: string },
  TExpand extends { region: string; start: unknown; basisDigest: string },
  TWorkspace extends CompanionTurnHandle<TWitness, TWrite>,
  TMemory extends CompanionMemoryHandle<TWrite>,
>(
  params: {
    slotKey: string;
    slotType: string;
    submission: TTurn;
    interaction?: StudyAgentOptions['interaction'];
    blindEvidence?: string;
    learningV1: boolean;
    mkxCanary?: boolean;
    allowDirectiveDraft?: boolean;
    memoryTurn?: string;
    teachingCraft?: TeachingCraftSignals;
    attachment?: {
      readonly id: string; readonly title: string; readonly text: string; readonly mode?: string;
      readonly inquiry?: { readonly scope: 'selection-only' | 'authorized' };
    };
    settings: ProviderSettings;
    grants: readonly { readonly id: string; readonly url: string; readonly allowedTools: string[] }[];
    mcpServers: McpServer[];
    memoryId?: string;
    onProgress: NonNullable<TeachingDependencies['onProgress']>;
    signal?: AbortSignal;
    onTextDelta?: TeachingDependencies['onTextDelta'];
    onActivity?: TeachingDependencies['onActivity'];
    embedTexts?: StudyAgentOptions['embedTexts'];
    runEffect: TeachingDependencies['runEffect'];
    requireDispatch?: boolean;
    learnerScope?: string;
    prewarmCoordinator?: SessionCompactionPrewarmer;
    backgroundCompactor?: ContextCompactor | false;
    backgroundTransport?: CompletionTransport;
    backgroundDispatch?: <T>(send: () => Promise<T>) => Promise<T>;
    onRecallExposure?: (witnesses: readonly RecallExposure[]) => void;
    ledger: TurnWitnessLedger<TWitness, TAssessment, TRetention, TMemoryPacket>;
  },
  ports: {
    loadClassroomAdjust: () => Promise<readonly ObservedClassroomItem<TWitness>[]>;
    loadClassroomFocus?: (trial?: MkxTrial) => Promise<unknown>;
    getJitCounter: () => TCounter | undefined;
    prepareJit: (c: TCounter) => Promise<{
      basis: readonly TWitness[]; context: FirstTurnJitContext;
      sentPreferences?: readonly (TWitness & { text: string })[];
    } | undefined>;
    loadCurrentObject: () => Promise<{ view: unknown; basis: readonly TWitness[]; basisDigest: string } | undefined>;
    loadPreference: () => Promise<{ text: string; witness?: TWitness } | undefined>;
    loadLearningMemory: () => Promise<CompanionMemoryPacket<TWitness, TExpand> | undefined>;
    assembleContext?: () => Promise<((AssembledLearnerContext | { restored: true }) &
      Pick<TeachingCraftSignals, 'dialoguePacing'>) | undefined>;
    loadTeachingCraft?: (ctx: {
      historyLength: number;
      hasCurrentObject: boolean;
      hasContextMaterial: boolean;
      hasJitRefusal: boolean;
      hasJitEvidence: boolean;
      priorReferenceIds: readonly string[];
      focusId?: string | undefined;
    }) => Promise<TeachingCraftSignals | undefined>;
    expandLearningMemory: (e: TExpand, step: number) => Promise<CompanionMemoryPacket<TWitness, TExpand> | undefined>;
    withHistoryRead: <T>(
      fn: (r: {
        readPriorTurn: (
          id: string,
        ) => Promise<{ ref: TurnFactWitness['ref']; accessEpoch: TurnFactWitness['accessEpoch']; data: TTurn } | undefined>;
        readReply: (id: string, prev: TTurn) => Promise<TReply | undefined>;
        savedExternalWitnesses: (r: TReply) => Promise<readonly TWitness[]>;
        readAssessmentBasis: (s: TurnSlotInput) => Promise<TAssessment | undefined>;
        readRetentionBasis: (s: TurnSlotInput) => Promise<TRetention | undefined>;
        confirmExternalSend: (w: readonly TWitness[]) => Promise<void>;
      }) => Promise<T>,
    ) => Promise<T>;
    isAssessmentSlot: (s: string) => boolean;
    isRetentionSlot: (s: string) => boolean;
    proofKey: (w: TWitness) => string;
    readToolContract: (stepKey: string, tool: string, version: string) => Promise<string>;
    openWorkspace: (a: {
      prior: TWitness[];
      beliefTools: boolean;
      displayOnly: boolean;
      jitBasis?: readonly TWitness[];
      learningMemoryBasis?: readonly TWitness[];
    }) => TWorkspace;
    openTurnMemory: (a: { answer: string; beliefTools: boolean; workspace: TWorkspace | undefined }) => TMemory;
    recordLearningTracking: () => Promise<void>;
    openLearningTools: (a: {
      workspace: TWorkspace;
      turnMemory?: TMemory;
      manageBeliefs: boolean;
      methodTemplates: boolean;
      classroom?: boolean;
      allowMount?: boolean;
    }) => LearningTools;
    editHandoutBlocks?: (args: Record<string, unknown>, step?: number) => Promise<string>;
    parseClassroomReply: (raw: string) => { message: string; steps: string[] };
    isMemoryConflict: (error: unknown) => boolean;
  },
) {
  const {
    slotKey, slotType, submission, learningV1, memoryTurn, attachment, settings, grants, mcpServers,
    memoryId, onProgress, onTextDelta, onActivity, runEffect, ledger,
  } = params;
  const emptyFeedback = (result: Parameters<typeof assembleCompanionFeedback>[0]['result'], extra?: { attachment?: typeof attachment }) =>
    assembleCompanionFeedback({
      result, ...extra, generated: undefined, publishedFormalArtifact: false, historyNotice: '',
      writes: [], memoryManagement: false, workspaceReads: [], memoryId, settings,
    });
  let answer = submission.answer;
  if (!answer) throw new TeachingError('invalid_input', '请输入有效的学习问题。');
  const crisis = evaluateCrisisSupport(answer);
  if (crisis) {
    params.prewarmCoordinator?.invalidate(submission.sessionId, params.learnerScope);
    return emptyFeedback({ message: crisis.message, carePause: crisis.carePause });
  }
  const inquiryScope = attachment?.inquiry?.scope;
  const isolated = inquiryScope === 'selection-only';
  if (submission.turnOnly || isolated) {
    if (!attachment) throw new ChangedEvidence();
    const assembledContext = isolated ? undefined : await ports.assembleContext?.();
    if (assembledContext && 'restored' in assembledContext) throw new ChangedEvidence();
    await onProgress({ phase: 'thinking' });
    const result = await runCompanionTurn(
      answer, [], isolated ? attachment.text : composeCompanionMaterial({ attachment }),
      {
        turnId: slotKey, provider: settings, runEffect, onProgress,
        ...(isolated && { inquiryScope, toolCallBudget: 0 }),
        ...(params.signal && { signal: params.signal }),
        ...(assembledContext ? { assembledContext } : {}),
        ...(assembledContext?.dialoguePacing && { teachingCraft: { dialoguePacing: assembledContext.dialoguePacing } }),
        ...(onTextDelta ? { onTextDelta } : {}),
      },
    );
    return emptyFeedback(result, { attachment });
  }
  const classroom = submission.classroom;
  if (classroom?.mode === 'start' || classroom?.mode === 'adjust') answer = `${liveClassroomPrompt}\n${answer}`;
  let evidenceMessage = params.blindEvidence;
  let readLesson: StudyAgentOptions['readLesson'];
  let classroomQuotes: StudyAgentOptions['classroomQuotes'];
  if (classroom?.mode === 'chat' && ports.loadClassroomFocus) {
    const focus = await lessonFocus(ports.loadClassroomFocus);
    if (focus.data) {
      const selected = lessonQuotations(focus.data, slotKey);
      evidenceMessage = classroomFocusMessage(selected.data);
      classroomQuotes = selected.quotes;
    }
    readLesson = focus.read;
  }
  if (classroom?.mode === 'adjust')
    ({ question: answer, evidenceMessage, read: readLesson } = await classroomModelPrompt(
      answer, async () => ledger.trackClassroomAdjust(await ports.loadClassroomAdjust())));
  const jit =
    submission.jitContextVersion === 1
      ? await ports.prepareJit(validateFirstTurnJitConfig(submission, ports.getJitCounter(), grants))
      : undefined;
  if (submission.jitContextVersion === 1) {
    if (!jit) throw new ChangedEvidence();
    ledger.trackJitBasis(jit.basis);
  }
  const currentObject = !jit && submission.currentObject ? await ports.loadCurrentObject() : undefined;
  if (submission.currentObject && !jit) {
    if (!currentObject || currentObject.basisDigest !== submission.currentObject.basisDigest) throw new ChangedEvidence();
    if (classroom) ledger.trackClassroomSources(currentObject.basis);
  }
  const pref = submission.caseId === 'companion' && !jit ? await ports.loadPreference() : undefined;
  const learningMemory = submission.caseId === 'companion' && submission.workspaceRevision ? await ports.loadLearningMemory() : undefined;
  const context = submission.caseId === 'companion' ? await ports.assembleContext?.() : undefined;
  const assembledContext = context && 'blocks' in context ? context : undefined;
  const inherited = new Map<string, TWitness>();
  const history = await ports.withHistoryRead(reader =>
    walkCompanionHistory(
      {
        learnerScope: params.learnerScope,
        submission, settings, grants, preference: pref?.text, memoryId, slotType,
        learningMemoryDigest: learningMemory?.context ? learningMemory.receipt.digest : undefined,
        prewarmer: params.prewarmCoordinator,
      },
      {
        ...reader,
        isAssessmentSlot: ports.isAssessmentSlot, isRetentionSlot: ports.isRetentionSlot, proofKey: ports.proofKey,
        trackFact: ledger.trackFact, trackAssessment: ledger.trackAssessment, trackRetention: ledger.trackRetention,
        trackExternal: ledger.trackExternal, trackFeedback: ledger.trackFeedback,
      },
    ),
  );
  history.retain.forEach(keep => keep());
  history.priorBasis.forEach((w, k) => inherited.set(k, w));
  if (inherited.size) ledger.markWorkspaceDispatch();
  await onProgress({ phase: 'thinking' });
  let activeCompaction: SessionCompactionCheckpoint | undefined = history.reusedCompaction;
  if (!activeCompaction && history.overflowMessages.length > 0 && history.overflowThroughTurnId) {
    const budget = computeContextBudget(settings.capabilities);
    const maxSummaryTokens = Math.min(1_500, Math.max(256, Math.floor(budget.historyTokenBudget * 0.15)));
    const compact = createLlmContextCompactor({
      provider: settings,
      runEffect: (step, invoke) => runEffect({ ...step, compaction: true }, invoke),
      effectBaseIndex: 45_000,
      ...(params.requireDispatch ? { requireDispatch: true } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const llmText = await compact(history.overflowMessages, maxSummaryTokens, history.priorCompaction?.summary);
    const formatted = llmText?.trim() ? formatCommittedCompactionSummary(llmText) : '';
    activeCompaction = {
      summary: formatted || buildAnchoredDeterministicSummary(
        history.overflowMessages,
        Math.max(240, Math.floor(maxSummaryTokens * 2.5)),
        history.priorCompaction?.summary,
      ),
      compactedThroughTurnId: history.overflowThroughTurnId,
      strategy: formatted ? 'llm' : 'deterministic',
      authFingerprint: history.authFingerprint,
    };
  }
  const historyMessages: CompanionMessage[] = activeCompaction
    ? [{ role: 'user', content: activeCompaction.summary }, ...history.messages]
    : history.messages;
  const material = composeCompanionMaterial({ attachment });
  const hostCraft = await ports.loadTeachingCraft?.({
    historyLength: history.messages.length,
    focusId: history.focusId,
    hasCurrentObject: Boolean(currentObject || submission.currentObject),
    hasContextMaterial: Boolean(material?.trim() || learningMemory?.context?.trim() || evidenceMessage?.trim()),
    hasJitRefusal: Boolean(jit?.context.slots.pedagogy?.refusal),
    hasJitEvidence: Boolean(jit?.context.slots.anchor || jit?.context.slots.bridge || jit?.context.slots.misconception),
    priorReferenceIds: [...inherited.values()].map(w => w.id),
  });
  const teachingCraft = mergeTeachingCraft(params.teachingCraft, context?.dialoguePacing
    ? { ...hostCraft, dialoguePacing: context.dialoguePacing } : hostCraft);
  if (pref?.witness) inherited.set(`${pref.witness.id}:${pref.witness.rev}`, pref.witness);
  const hasTurnInput = ledger.inputs.get(slotKey)?.kind === 'fact';
  const beliefTools =
    !classroom &&
    (learningV1 ||
      Boolean(
        memoryTurn && learningMemory && hasTurnInput &&
          (await ports.readToolContract('belief-tools', 'save_belief', 'belief')) === 'belief',
      ));
  const manageBeliefs =
    !classroom && learningV1 &&
    (await ports.readToolContract('management-context', 'read_context', 'management')) === 'management';
  const isPrepareTurn = attachment?.mode === 'prepare' && !submission.parentId;
  const displayOnly = stopCompanionQuestions(teachingCraft);
  if (displayOnly && params.interaction?.boundPair && !params.interaction.answered) throw new ChangedEvidence();
  const workspace = (classroom ? (learningV1 || classroom.mode !== 'adjust') : submission.workspaceRevision)
    ? ports.openWorkspace({
        displayOnly,
        prior: [...inherited.values()],
        beliefTools,
        ...(jit ? { jitBasis: jit.basis } : {}),
        ...(learningMemory ? { learningMemoryBasis: learningMemory.receipt.basis } : {}),
      })
    : undefined;
  const conceptualPresentation =
    !workspace && !classroom && !isPrepareTurn && submission.agentVersion
      ? purePresentationWorkspace(ports.openWorkspace({ prior: [], beliefTools: false, displayOnly }))
      : undefined;
  const agentWorkspace = workspace ?? conceptualPresentation;
  const turnMemory =
    !classroom && memoryTurn && (learningMemory || jit || context) && hasTurnInput
      ? ports.openTurnMemory({ answer, beliefTools, workspace })
      : undefined;
  if (learningV1 && (!workspace || (!classroom && !turnMemory))) throw new ChangedEvidence();
  if (learningV1) await ports.recordLearningTracking();
  const methodTemplates =
    learningV1 &&
    submission.caseId === 'companion' &&
    !classroom &&
    (await ports.readToolContract('method-templates', 'save_method_template', 'method-template-v1')) === 'method-template-v1';
  const toolsV1 = learningV1 && workspace && (classroom || turnMemory)
    ? ports.openLearningTools({
        workspace,
        ...(turnMemory ? { turnMemory } : {}),
        manageBeliefs,
        methodTemplates,
        ...(classroom ? { classroom: true, allowMount: classroom.mode !== 'adjust' } : {}),
      })
    : undefined;
  let expandedMemory: CompanionMemoryPacket<TWitness, TExpand> | undefined;
  const openMemoryRegion = learningMemory
    ? createOpenMemoryRegionHandler({
        omitted: learningMemory.bundle.omitted,
        hasExpanded: () => Boolean(expandedMemory),
        expandRegion: async (e, step) => {
          expandedMemory = await ports.expandLearningMemory(e, step);
          if (!expandedMemory) throw new ChangedEvidence();
          return expandedMemory.context;
        },
      })
    : undefined;
  let standingDirectiveDraft: StandingDirectiveDraft | undefined;
  let reflection: ReflectionOffer | undefined;
  let feynman: FeynmanTurnMeta | undefined;
  let motif: MotifReport | undefined;
  let restoredCitations: string[] | undefined;
  const evidence = recalledEvidence(slotKey);
  const recall = evidence.sent;
  // Count delivered directives without advertising their ids in the citation menu.
  for (const { witness, excerpt, envelope, catalog } of companionRecallCitations(assembledContext, slotKey, true)) {
    if (catalog) continue;
    if (envelope.includes(excerpt)) evidence.stage(witness, [excerpt], envelope);
  }
  if (learningMemory?.context && !jit) {
    const body = learningMemory.context;
    exposeRecalledItems(learningMemory.bundle.data, learningMemory.receipt.sent, (w, texts, title) => {
      evidence.stage(w, texts ?? [], body, title);
    });
  }
  if (jit) {
    // The JIT rule can combine two sources under one locator. Only the assembler
    // knows which whole preferences survived its truncation.
    const rule = jit.context.slots.rules?.rule;
    if (rule) for (const { id, rev, epoch, type, text } of jit.sentPreferences ?? []) {
      if (type === 'companion.claim' && rule.text.includes(text)) {
        evidence.stage({ id, rev, epoch, type }, [text], JSON.stringify({ rules: { rule } }));
      }
    }
    const roots = [jit.context.slots.misconception, ...jit.context.slots.pedagogy?.playbooks ?? []];
    for (const w of jit.basis) for (const item of roots) {
      if (!item || item.truncated || item.ref !== w.id || item.rev !== w.rev) continue;
      const envelope = JSON.stringify({ ref: item.ref, rev: item.rev, text: item.text }).slice(0, -1);
      evidence.stage(w, [item.text], envelope);
    }
  }
  type SavedDelivery = readonly [string, Parameters<NonNullable<StudyAgentOptions['onMemoryDelivered']>>[0]];
  let restoredDeliveries: SavedDelivery[] = [];
  let readAgentState: (() => {
    readonly citations: readonly string[];
    readonly deliveries: readonly SavedDelivery[];
  }) | undefined;
  const jitSlots = jit?.context.slots;
  const noteDelivery = selectedNoteDelivery(jitSlots?.anchor, jitSlots?.bridge?.note);
  type SuspendedTurnState = {
    readonly noteMessages?: readonly number[];
    readonly memory?: unknown;
    readonly directive?: StandingDirectiveDraft;
    readonly reflection?: ReflectionOffer;
    readonly feynman?: FeynmanTurnMeta;
    readonly workspace?: unknown;
    readonly learningTools?: unknown;
    readonly citations?: readonly string[];
    readonly recall?: readonly TurnWorkspaceWitness[];
    readonly reads?: readonly TurnMemoryRead[];
    readonly deliveries?: readonly SavedDelivery[];
  };
  // Keep the pending checkpoint when pacing changes between submission and continuation.
  const interaction = !displayOnly || params.interaction?.answered ? params.interaction : undefined;
  const applyTurnState = (saved: unknown) => {
    if (!saved || typeof saved !== 'object') return;
    const {
      memory, directive, feynman: savedFeynman, workspace: savedWorkspace, learningTools: savedTools,
      citations, deliveries, noteMessages, recall: savedRecall, reads,
    } = saved as SuspendedTurnState;
    noteDelivery?.restore(noteMessages);
    if (memory !== undefined) turnMemory?.restore?.(memory);
    if (directive) standingDirectiveDraft = directive;
    reflection = (saved as SuspendedTurnState).reflection;
    if (savedFeynman) feynman = savedFeynman;
    if (savedWorkspace !== undefined) workspace?.restore?.(savedWorkspace);
    if (savedTools !== undefined) toolsV1?.restore?.(savedTools);
    evidence.restore(Array.isArray(savedRecall) ? savedRecall : []);
    if (Array.isArray(reads)) ledger.restoreMemoryReads(reads);
    restoredCitations = Array.isArray(citations) ? citations.filter((id): id is string => typeof id === 'string') : [];
    if (Array.isArray(deliveries)) {
      restoredDeliveries = deliveries.filter((entry): entry is SavedDelivery =>
        Array.isArray(entry) && typeof entry[0] === 'string' && Boolean(entry[1]) && typeof entry[1] === 'object');
    }
  };
  const captureTurnState = (): SuspendedTurnState | undefined => {
    const noteMessages = noteDelivery?.snapshot();
    const memory = turnMemory?.used() ? turnMemory.snapshot?.() : undefined;
    const savedWorkspace = workspace?.snapshot?.();
    const savedTools = toolsV1?.snapshot?.();
    const agent = readAgentState?.();
    const citations = agent?.citations ?? restoredCitations;
    const pending = agent?.deliveries ?? restoredDeliveries;
    const deliveries = pending.length ? pending : undefined;
    const reads = ledger.memoryReads();
    if (
      memory === undefined && !standingDirectiveDraft && !reflection && !feynman && savedWorkspace === undefined &&
      savedTools === undefined && !citations && !deliveries && !noteMessages && !recall.size
    ) return undefined;
    return {
      ...(noteMessages && { noteMessages }),
      ...(memory !== undefined && { memory }),
      ...(standingDirectiveDraft && { directive: standingDirectiveDraft }),
      ...(reflection && { reflection }),
      ...(feynman && { feynman }),
      ...(savedWorkspace !== undefined && { workspace: savedWorkspace }),
      ...(savedTools !== undefined && { learningTools: savedTools }),
      ...(citations && { citations }),
      ...(recall.size && { recall: [...recall.values()] }),
      ...(reads.length && { reads }),
      ...(deliveries && { deliveries }),
    };
  };
  if (interaction) {
    applyTurnState(await interaction.loadState?.());
    interaction.bindState?.(captureTurnState);
  }
  const publishedFormalArtifact = workspace?.publishedFormalArtifact();
  // Hold selected-note replies until evidence and authorization have been checked at publication.
  const suppressDelta = Boolean(
    jitSlots?.anchor?.noteRead ||
    (classroom && classroom.mode !== 'advance' && classroom.mode !== 'chat') ||
      publishedFormalArtifact ||
      turnMemory?.hasPending(),
  );
  const canFeynman = !submission.turnOnly && submission.caseId === 'companion' && !classroom &&
    attachment?.mode !== 'prepare' && submission.attachment?.mode !== 'prepare' &&
    !displayOnly;
  const motifAnchor = '【拆类比边界】\n';
  const canReportMotif = interaction && canFeynman && !attachment && !submission.attachment &&
    (answer.startsWith(motifAnchor) || history.messages.some(m => m.role === 'user' && m.content.startsWith(motifAnchor)));
  const canOffer = params.allowDirectiveDraft && canFeynman && Boolean(submission.agentVersion);
  const location = submission.textbookAsk;
  const words = location?.question ?? (location?.kind === 'ink_ask' ? submission.answer?.trim() : undefined);
  const submitted = submission.answer?.trim();
  const revision = location && ledger.draftBasis().find(w => w.id === slotKey);
  const canReflect = canFeynman && !attachment && !submission.attachment && revision && words && words.length <= 4000 &&
    (submitted === words || submitted?.endsWith('\n\n' + words));
  const { savedTurnState, ...result } = await runCompanionTurn(
    answer,
    historyMessages,
    material,
    {
      turnId: slotKey,
      ...(inquiryScope && { inquiryScope }),
      citationBasis: () => [
        ...ledger.draftBasis(), ...evidence.citationBasis(), ...workspace?.basis() ?? [],
        ...currentObject?.basis ?? [], ...jit?.basis ?? [],
      ],
      interaction,
      ...(interaction && {
        captureTurnState,
        initialReceipts: { draft: Boolean(standingDirectiveDraft), memory: Boolean(turnMemory?.hasPending()) },
        ...(restoredCitations && { initialCitations: restoredCitations }),
        initialDeliveries: restoredDeliveries,
        bindAgentState: fn => { readAgentState = fn; },
      }),
      mkxCanary:
        submission.caseId === 'companion' && (!classroom || classroom.mode === 'chat') && !publishedFormalArtifact &&
        attachment?.mode !== 'prepare' && submission.attachment?.mode !== 'prepare' &&
        (params.mkxCanary ?? process.env.MANGEKYO_COMPANION_MKX !== '0'),
      ...(canOffer && { offerDirective: (draft: StandingDirectiveDraft) => { standingDirectiveDraft = draft; } }),
      ...(canReflect && {
        reflectionTool: reflectionSpec({ sourceId: slotKey, sourceRev: revision.rev, accessEpoch: revision.epoch },
          words, offer => { reflection = offer; }),
      }),
      ...(canReportMotif && {
        motifAnswer: answer.startsWith(motifAnchor) ? answer.split('\n\n').slice(1).join('\n\n') : answer,
        recordMotif: (report: MotifReport) => { motif = report; },
      }),
      ...(canFeynman && { recordFeynman: (state: FeynmanTurnMeta) => { feynman = state; } }),
      ...(classroom?.mode === 'chat' && { classroomChat: true }),
      structuredLesson: Boolean(classroom && classroom.mode !== 'chat'),
      ...((classroom?.mode === 'start' || classroom?.mode === 'adjust') && {
        validateLesson: message => { parseClassroomTurnReply(classroom.mode, message, ports.parseClassroomReply); },
      }),
      provider: settings,
      runEffect,
      ...(params.signal ? { signal: params.signal } : {}),
      ...(learningMemory && isMetadataOnlyLearningMemory(learningMemory.bundle) ? { metadataOnlyLearningMemory: true } : {}),
      acceptMemorySend: evidence.accept,
      prepareMemorySend(messages) {
        evidence.prepare(messages);
        return toolsV1 ? ledger.prepareMemorySend(messages) : undefined;
      },
      ...(toolsV1 && { learningTools: {
        ...toolsV1,
        onDelivered(range) {
          toolsV1.onDelivered?.(range);
          if (range.start !== 0 || range.end !== range.output.length) return;
          ledger.exposeDeliveredRead(range.output, evidence.deliver);
        },
      } }),
      async onProgress(p) {
        const holdReply = suppressDelta || classroom || workspace?.publishedFormalArtifact() || turnMemory?.hasPending();
        if (shouldForwardCompanionProgress(p, Boolean(holdReply))) await onProgress(p);
      },
      ...(onTextDelta && !suppressDelta ? {
        onTextDelta: (delta: string) => turnMemory?.hasPending() ? undefined : onTextDelta(delta),
      } : {}),
      ...(onActivity && !suppressDelta ? { onActivity } : {}),
      ...(params.embedTexts ? { embedTexts: params.embedTexts } : {}),
      ...(history.historyNotice ? { historyNotice: history.historyNotice } : {}),
      ...(teachingCraft ? { teachingCraft } : {}),
      ...(evidenceMessage ? { classroomEvidence: evidenceMessage } : {}),
      ...(classroomQuotes?.size && { classroomQuotes }),
      ...(readLesson && { readLesson }),
      ...(jit ? { jitContext: jit.context, noteDelivery }
        : currentObject ? { currentLearningObject: JSON.stringify(currentObject.view) } : {}),
      ...(learningMemory?.context ? { learningMemory: learningMemory.context } : {}),
      ...(assembledContext ? { assembledContext } : {}),
      ...(turnMemory ? { memoryTools: turnMemory.execute, onMemoryDelivered: turnMemory.onDelivered, beliefTools } : {}),
      ...(openMemoryRegion ? { openMemoryRegion } : {}),
      ...(ports.editHandoutBlocks ? { editHandoutBlocks: ports.editHandoutBlocks } : {}),
      ...(classroom
        ? (toolsV1
            ? {}
            : { tools: { ...(workspace ? { workspace: { ...workspace, presentationOnly: true as const } } : {}) } })
        : submission.agentVersion
          ? {
              tools: {
                exaApiKey: settings.exaApiKey,
                mcpServers,
                ...(agentWorkspace ? { workspace: agentWorkspace } : {}),
                allowSearch: submission.allowSearch === true && settings.allowSearch,
              },
            }
          : {}),
    },
    isPrepareTurn,
    pref?.text,
  );
  if (savedTurnState !== undefined) applyTurnState(savedTurnState);
  const generated = parseClassroomTurnReply(classroom?.mode, result.message, ports.parseClassroomReply);
  const memoryWrites =
    (await turnMemory?.commit().catch(err => {
      if (ports.isMemoryConflict(err)) throw new ChangedEvidence();
      throw err;
    })) ?? [];
  // save_belief only stages a write. Recheck the command's actual receipts before publishing feedback.
  const reply = classroom || isPrepareTurn ? result.message : checkCompanionReceipts(result.message, {
    draft: Boolean(standingDirectiveDraft), memory: memoryWrites.length > 0,
  });
  const delivered = noteDelivery?.reads() ?? [];
  const workspaceReads = [
    ...(workspace?.reads() ?? []).filter(read => read.id !== noteDelivery?.id),
    ...(noteDelivery?.receipts(delivered) ?? []),
  ];
  const message = !jitSlots?.anchor?.noteRead || result.carePause || result.completion ? reply
    : selectedNoteReply(jitSlots, delivered, reply);
  const citedIds = new Set(extractCitedIds(message));
  const workspaceBasis = ledger.mergedWorkspaceBasis(workspace?.basis())?.filter(w => w.id !== slotKey);
  // The citation wire has no revision or access epoch. A second version in either
  // the workspace or the recall packet makes the reference ambiguous for both display and learning.
  const exposures = evidence.settle(message, [...workspaceBasis ?? [], ...ledger.draftBasis()]);
  params.onRecallExposure?.(exposures);
  const citedRecall = exposures
    .filter(w => citedIds.has(w.id))
    .filter(w => !workspaceBasis?.some(ref => ref.id === w.id && ref.rev === w.rev && ref.epoch === w.epoch))
    .map(({ quotation: _proof, ...witness }) => ({ ...witness, kind: 'memory', title: '过往学习' }));
  const feedback = assembleCompanionFeedback({
    result: {
      ...result, message,
      ...(standingDirectiveDraft && !result.carePause && !result.completion && { standingDirectiveDraft }),
      ...(canReflect && reflection && !result.carePause && !result.completion && { reflection }),
      ...(motif && !result.carePause && !result.completion && { motif }),
      ...(feynman && !result.carePause && !result.completion && { feynman }),
    },
    generated, publishedFormalArtifact: Boolean(workspace?.publishedFormalArtifact()), attachment,
    historyNotice: history.historyNotice,
    ...(activeCompaction && !result.carePause ? { contextCompaction: activeCompaction } : {}),
    learningMemoryDigest: learningMemory?.context ? learningMemory.receipt.digest : undefined,
    expandedMemoryDigest: expandedMemory?.receipt.digest,
    writes: [...(workspace?.writes() ?? []), ...memoryWrites],
    memoryManagement: Boolean(turnMemory?.used()),
    workspaceBasis: citedRecall.length ? [...workspaceBasis ?? [], ...citedRecall] : workspaceBasis,
    workspaceReads, jitAnchor: jitSlots?.anchor, jitBridge: jitSlots?.bridge,
    preference: pref?.text, memoryId, settings,
  });
  const blockPrewarm = Boolean(
    feedback.carePause ||
    feedback.memoryManagement ||
    history.cutOccurred ||
    history.sawCarePause ||
    expandedMemory,
  );
  if (blockPrewarm) {
    params.prewarmCoordinator?.invalidate(submission.sessionId, params.learnerScope);
  } else if (
    params.prewarmCoordinator &&
    !result.completion &&
    !submission.jitContextVersion &&
    submission.answer &&
    typeof feedback.message === 'string' &&
    feedback.message.trim()
  ) {
    const turnAnswer = submission.answer;
    const turnReply = feedback.message;
    const currentTurnTokens = estimateTokens(turnAnswer) + estimateTokens(turnReply) + 12;
    const plan = planNextTurnSessionCompaction({
      inBudgetTurns: history.inBudgetTurns,
      currentTurn: {
        turnId: slotKey,
        tokens: currentTurnTokens,
        messages: [
          { role: 'user', content: turnAnswer },
          { role: 'assistant', content: turnReply },
        ],
      },
      capabilities: settings.capabilities,
      priorCompaction: activeCompaction,
    });
    if (plan) {
      // Fail-closed: never connect directly to settings.baseUrl from the executor.
      const bgCompactor: ContextCompactor | undefined =
        params.backgroundCompactor === false || params.signal?.aborted
          ? undefined
          : typeof params.backgroundCompactor === 'function'
            ? params.backgroundCompactor
            : params.backgroundDispatch
              ? createLlmContextCompactor({
                  provider: settings,
                  requireDispatch: true,
                  timeoutMs: 10_000,
                  ...(params.backgroundTransport ? { transport: params.backgroundTransport } : {}),
                  runEffect: (_req, invoke) => invoke(`bg-compact-${slotKey}`, params.backgroundDispatch),
                })
              : !params.requireDispatch && params.backgroundTransport
                ? createLlmContextCompactor({
                    provider: settings,
                    timeoutMs: 10_000,
                    transport: params.backgroundTransport,
                  })
                : undefined;
      if (bgCompactor) {
        params.prewarmCoordinator.schedule({
          learnerScope: params.learnerScope,
          sessionId: submission.sessionId,
          anchorTurnId: slotKey,
          parentAnchorTurnId: submission.parentId ?? undefined,
          authFingerprint: history.authFingerprint,
          compactedThroughTurnId: plan.compactedThroughTurnId,
          priorCompactedThroughTurnId: plan.priorCompaction?.compactedThroughTurnId,
          messages: plan.overflowMessages,
          maxSummaryTokens: plan.maxSummaryTokens,
          previousSummary: plan.priorCompaction?.summary,
          compactor: bgCompactor,
          signal: params.signal,
        });
      }
    }
  }
  return feedback;
}
