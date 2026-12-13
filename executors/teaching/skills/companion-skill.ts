import {
  extractStreamingArtifactPreview, keepMountedArtifactAnchors, limitCompanionDiagrams, type InteractiveArtifactV2,
} from '@mangekyo/presentation-runtime';
import type { AssembledLearnerContext } from '@mangekyo/kernel';
import {
  AgentBudgets, globalTurnSteeringRegistry, runAgent, ToolRegistry,
  type AgentRunOptions, type AgentSpec, type AgentTurnMessage,
} from '@mangekyo/executor-agent-platform';
import { providerProtocol, TeachingError, type CompletionUsage } from '@mangekyo/executor-llm-transport';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { forwardProgress, mapAgentErrorToTeachingError } from '../authoring-shared.ts';
import {
  buildCompanionSpecs, companionSynonyms, planCompanionTurn, collectToolCitations, companionRecallCitations,
  ledgerFromRunEffect, mergeTeachingCraft,
  type CompanionMemoryHandle, type CompanionMemoryPacket, type CompanionMessage, type CompanionTurnHandle,
  type CompanionTurnOptions, type PreparedPythonAttempts, type StudyAgentOptions,
} from '../companion-tools.ts';
import { checkCompanionReceipts, pendingCompanionReceipt } from '../companion-receipts.ts';
import { evaluateCrisisSupport, type CarePauseSignal } from '../crisis-support.ts';
import type { FirstTurnJitContext } from '../first-turn-jit.ts';
import type { TeachingActivity, TeachingDependencies } from '../index.ts';
import {
  collectAllowedCitationIds, extractCitedIds, sanitizeInlineCitations, stripPendingCiteTail,
} from '@mangekyo/presentation-runtime/inline-citations';
import {
  motifReportSpec, type MotifReport, type FeynmanTurnMeta, type LearningTools, type StandingDirectiveDraft,
} from '../learning-tools.ts';
import { McpTurnConnections, type McpServer } from '../mcp-client.ts';
import {
  companionInlineCitationGuidance, companionText, DEFAULT_TEACHING_SKILL_REGISTRY, type TeachingCraftSignals,
} from '../teaching-skills.ts';
import {
  assembleCompanionFeedback, composeCompanionMaterial, createOpenMemoryRegionHandler, isMetadataOnlyLearningMemory,
  shouldForwardCompanionProgress, validateFirstTurnJitConfig, walkCompanionHistory,
  type GuardableTurn, type HistoryReply,
} from '../turn-context.ts';
import { ChangedEvidence } from '../turn-errors.ts';
import type {
  ObservedClassroomItem, TurnFactWitness, TurnMemoryPacket, TurnSlotBasis, TurnSlotInput, TurnWitnessLedger, TurnWorkspaceWitness,
} from '../turn-witness.ts';
import { createMountGuard } from '../mount-guard.ts';
import { projectWorkspaceContext } from '../workspace-context.ts';
import { classroomModelPrompt, parseClassroomTurnReply } from './classroom-skill.ts';

export type {
  CompanionMemoryHandle, CompanionMemoryPacket, CompanionMessage, CompanionTurnHandle,
  CompanionTurnOptions, PreparedPythonAttempts, StudyAgentOptions,
};
const nonCitationTools = new Set([
  'report_motif_counterexample',
  'exa_search', 'read_file', 'write_file', 'find_tools', 'run_sandbox', 'read_skill', 'read_skill_resource', 'report_feynman_progress',
]);
const PREVIEW_THROTTLE_MS = 120;
const PREVIEW_MAX_BYTES = 65_536;
export const companionSchoolCopilotGuidance = companionText('school-copilot');

function compactStreamingPreview(view: InteractiveArtifactV2): InteractiveArtifactV2 {
  if (Buffer.byteLength(JSON.stringify(view), 'utf8') <= PREVIEW_MAX_BYTES) return view;
  const slim: InteractiveArtifactV2 = {
    ...view,
    sections: view.sections.map(sec => ({
      ...sec,
      nodes: sec.nodes.map(n =>
        n.kind === 'micro_canvas' ? { kind: 'text' as const, id: n.id, text: n.fallback || '正在流式生成交互画布…' } : n,
      ),
    })),
  };
  if (Buffer.byteLength(JSON.stringify(slim), 'utf8') <= PREVIEW_MAX_BYTES) return slim;
  return {
    version: 2, id: view.id, revision: view.revision, title: view.title, fallback: view.fallback, streamingState: 'streaming',
    ...(view.simpleSummary ? { simpleSummary: view.simpleSummary } : {}),
    sections: [{
      id: 'streaming-init', title: '正在构建图解', layout: 'stack',
      nodes: [{ kind: 'text', id: 'streaming-hint', text: view.simpleSummary || view.fallback }],
    }],
  };
}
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
    if (msg.role === 'tool' && askIds.has(msg.tool_call_id) && typeof msg.content === 'string') {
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
  options: StudyAgentOptions & { discoverTools?: boolean; metadataOnlyMessage?: AgentTurnMessage; useMkx?: boolean },
  streamReply = false,
) {
  const connections = new McpTurnConnections();
  try {
    const workspace = options.tools?.workspace;
    const previews = new Map<string, string>();
    const deliveries = new Map<string, Parameters<NonNullable<StudyAgentOptions['onMemoryDelivered']>>[0]>(
      options.initialDeliveries ?? [],
    );
    const allowedCitationIds = new Set<string>(options.initialCitations ?? []);
    const receipts = { draft: Boolean(options.initialReceipts?.draft), memory: Boolean(options.initialReceipts?.memory) };
    if (streamReply) {
      for (const { witness } of companionRecallCitations(options.assembledContext, options.turnId)) allowedCitationIds.add(witness.id);
    }
    const hasCitationTools = Boolean((workspace && !workspace.presentationOnly) || options.learningTools || options.memoryTools);
    for (const src of [
      options.jitContext ? JSON.stringify(options.jitContext) : undefined,
      options.learningMemory,
      options.currentLearningObject,
      options.classroomEvidence,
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
    let liveMessages: readonly AgentTurnMessage[] = messages;
    const built = await buildCompanionSpecs({
      ...options,
      connections,
      privateSources: () => messages.flatMap(m => typeof m.content === 'string' && m.role !== 'system' ? [m.content] : []),
      learnerTexts: () => extractLearnerUtterances(liveMessages),
      onResultMeta(callId, name, isError, content, preview, delivery) {
        if (!nonCitationTools.has(name) && !name.startsWith('mcp_') && !isError) collectToolCitations(allowedCitationIds, content, preview);
        if (preview) previews.set(callId, preview);
        if (delivery) deliveries.set(callId, delivery);
      },
    });
    const { residentHints } = built;
    const specs = options.interaction ? [...built.specs, options.interaction.tool] : built.specs;
    if (options.recordMotif) specs.push(motifReportSpec(options.recordMotif, learnerQuote => {
      const probes = new Map<string, string>();
      extractLearnerUtterances(liveMessages, probes);
      const checkId = probes.get(learnerQuote);
      if (checkId) return { learnerQuote, checkId };
      if (options.motifAnswer?.trim() === learnerQuote) return { learnerQuote };
      return undefined;
    }));
    const skills = built.skills ?? options.skillRegistry ?? (options.interaction ? DEFAULT_TEACHING_SKILL_REGISTRY : undefined);
    const registry = new ToolRegistry({
      synonyms: companionSynonyms, specs,
      toolSurface: {
        kind: specs.some(spec => spec.discoverable) ? 'progressive' : 'resident',
        archive: Boolean(options.tools || options.learningTools),
      },
      ...(options.embedTexts ? { embedTexts: options.embedTexts } : {}),
      ...(residentHints ? { residentHints, maxEmptyFindTools: 2 } : {}),
    });
    const mountGuard = createMountGuard(registry, options.useMkx);
    for (const id of options.initialMounted ?? []) mountGuard.mounted.add(id);
    options.bindAgentState?.(() => ({
      citations: [...allowedCitationIds],
      mounted: [...mountGuard.mounted],
      deliveries: [...deliveries],
    }));
    const cleanReply = (text: string) => {
      // JIT, read results and write receipts can independently reintroduce the current turn.
      if (options.turnId) allowedCitationIds.delete(options.turnId);
      const cited = sanitizeInlineCitations(text, allowedCitationIds);
      return streamReply ? keepMountedArtifactAnchors(cited, mountGuard.mounted) : cited;
    };
    const { toolCallBudget } = options;
    let lastUsage: CompletionUsage | undefined;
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
        beforeToolCall: input => {
          liveMessages = input.state.messages;
          return mountGuard.beforeToolCall?.(input);
        },
        afterModelCall: ({ telemetry }) => options.onRound?.(telemetry),
      },
      transformToolResult: mountGuard.transformToolResult,
      cacheTtl: '1h',
      ...(workspace || options.learningTools ? AgentBudgets.full : AgentBudgets.brief),
      ...(toolCallBudget !== undefined ? { toolCallBudget, maxRounds: Math.floor(toolCallBudget) + 1 } : {}),
      ...(options.maxCompletionTokens !== undefined ? { maxTokens: options.maxCompletionTokens } : {}),
      verifyModelFamily: true,
      parallelToolCalls: Boolean(options.learningTools || (workspace?.executeRead && providerProtocol(options.provider) !== 'anthropic')),
      buildInitialMessages: m => m,
      ...(registry.definitions().length ? { tools: () => registry } : {}),
      transformContext: ctx => projectWorkspaceContext(ctx, { get: m => previews.get(m.tool_call_id) }, 60_000),
      transformStreamText: v => cleanReply(stripPendingCiteTail(v)),
      onModelAccepted(ctx) {
        if (!confirmDelivery) return;
        for (const m of ctx) {
          if (m.role !== 'tool') continue;
          const d = deliveries.get(m.tool_call_id);
          if (d) {
            confirmDelivery(d);
            deliveries.delete(m.tool_call_id);
          }
        }
      },
      finalize(state) {
        if (state.lastTruncated) throw new TeachingError('provider_incomplete', '模型回复被长度限制截断，请缩小范围或继续提问。');
        const writes = options.learningTools?.writes() ?? workspace?.writes();
        for (const w of writes ?? []) collectAllowedCitationIds(w.id, allowedCitationIds);
        const msg = state.lastText ? cleanReply(state.lastText).trim() : '';
        const savedTurnState = options.captureTurnState?.();
        const meta = {
          ...(state.reportedModel ? { reportedModel: state.reportedModel } : {}),
          ...(lastUsage ? { usage: lastUsage } : {}),
          ...(savedTurnState !== undefined ? { savedTurnState } : {}),
        };
        if (!msg && writes?.length)
          return {
            message: '已为你完成这次保存。之后可以在「我」页面随时查看、修改或撤回。',
            completion: 'receipts_only',
            trace: state.trace,
            ...meta,
          };
        if (!msg || msg.length > 12_000) throw new TeachingError('provider_response', '模型没有返回可用的答复。');
        const reply = options.useMkx || options.tools?.workspace?.presentationOnly ? limitCompanionDiagrams(msg) : msg;
        const message = streamReply ? checkCompanionReceipts(reply, receipts) : reply;
        return { message, ...meta, ...(state.trace.length ? { trace: state.trace } : {}) };
      },
    };
    const emit = (a: TeachingActivity) => {
      if (streamReply && options.onActivity) return options.onActivity(a);
    };
    const previewState = new Map<string, { lastAt: number; lastSig: string }>();
    const runOptions: AgentRunOptions = {
      provider: options.provider,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.turnId ? { turnId: options.turnId, steeringRegistry: globalTurnSteeringRegistry } : {}),
      effectLedger: ledgerFromRunEffect(
        options.runEffect,
        { jitContext: Boolean(options.jitContext), learningMemory: Boolean(options.learningMemory) },
        u => {
          lastUsage = u;
        },
      ),
      requireDispatch: Boolean(options.jitContext),
      legacyReadOrder: !options.learningTools,
      ...(options.turnTimeoutMs !== undefined ? { turnTimeoutMs: options.turnTimeoutMs } : {}),
      useRecoveryGuard: Boolean(options.learningTools),
      sink: {
        ...forwardProgress(options.onProgress),
        ...(streamReply && options.onTextDelta ? { onTextDelta: options.onTextDelta } : {}),
        onThinking: delta => emit({ kind: 'thinking', delta }),
        onToolStart: info => emit({ kind: 'tool', step: { ...info, status: 'running' } }),
        onToolCallDelta: info => {
          if (!streamReply || !options.onActivity || info.name !== 'mount_artifact' || mountGuard.exhausted()) return;
          const now = Date.now();
          const prev = previewState.get(info.id);
          if (prev && now - prev.lastAt < PREVIEW_THROTTLE_MS) return;
          const preview = extractStreamingArtifactPreview(info.arguments);
          if (!preview) return;
          const bounded = compactStreamingPreview(preview);
          const sig = JSON.stringify(bounded);
          if (prev?.lastSig === sig) return;
          previewState.set(info.id, { lastAt: now, lastSig: sig });
          return emit({ kind: 'artifact_preview', id: info.id, view: bounded });
        },
        onToolEnd: info => {
          if (info.status === 'done' && info.name === 'propose_standing_directive') receipts.draft = true;
          if (info.status === 'done' && info.name === 'save_belief') receipts.memory = true;
          return emit({ kind: 'tool', step: info });
        },
      },
    };
    if (!options.interaction) return (await runAgent(spec, messages, runOptions)).output;
    const outcome = await runAgent(spec, messages, {
      ...runOptions, checkpointStore: options.interaction.store, maxSuspensions: 2,
    });
    if (outcome.kind === 'suspended') throw new InteractionSuspended();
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
  trace?: string[];
  completion?: 'receipts_only';
  carePause?: CarePauseSignal;
  savedTurnState?: unknown;
}> {
  if (typeof question !== 'string' || !question.trim() || question.length > 4000)
    throw new TeachingError('invalid_input', '请输入有效的学习问题。');
  const crisis = evaluateCrisisSupport(question);
  if (crisis) return { message: crisis.message, carePause: crisis.carePause };
  const { messages: turnMsgs, useMkx } = planCompanionTurn(question, publicHistory, material, dependencies, prepare, preference);
  // Never publish an unverified acknowledgement before the write receipt arrives.
  let pending = '', released = 0;
  const result = await runCompanionAgent(turnMsgs, {
    ...dependencies, useMkx, discoverTools: true,
    async onProgress(progress) {
      if (progress.phase !== 'replying' || !pendingCompanionReceipt(progress.message)) await dependencies.onProgress?.(progress);
    },
    ...(dependencies.onTextDelta && { async onTextDelta(delta: string) {
      pending += delta;
      if (pendingCompanionReceipt(pending)) return;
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
    learningV1: boolean;
    mkxCanary?: boolean;
    allowDirectiveDraft?: boolean;
    memoryTurn?: string;
    teachingCraft?: TeachingCraftSignals;
    attachment?: { readonly id: string; readonly title: string; readonly text: string; readonly mode?: string };
    settings: ProviderSettings;
    grants: readonly { readonly id: string; readonly url: string; readonly allowedTools: string[] }[];
    mcpServers: McpServer[];
    memoryId?: string;
    ridingLesson: { title: string; distanceKm: number; movingMinutes: number; stoppedMinutes: number };
    averageSpeed: (d: number, m: number) => number;
    onProgress: NonNullable<TeachingDependencies['onProgress']>;
    signal?: AbortSignal;
    onTextDelta?: TeachingDependencies['onTextDelta'];
    onActivity?: TeachingDependencies['onActivity'];
    embedTexts?: StudyAgentOptions['embedTexts'];
    runEffect: TeachingDependencies['runEffect'];
    ledger: TurnWitnessLedger<TWitness, TAssessment, TRetention, TMemoryPacket>;
  },
  ports: {
    loadClassroomAdjust: () => Promise<readonly ObservedClassroomItem<TWitness>[]>;
    getJitCounter: () => TCounter | undefined;
    prepareJit: (c: TCounter) => Promise<{ basis: readonly TWitness[]; context: FirstTurnJitContext } | undefined>;
    loadCurrentObject: () => Promise<{ view: unknown; basis: readonly TWitness[]; basisDigest: string } | undefined>;
    loadPreference: () => Promise<{ text: string; witness?: TWitness } | undefined>;
    loadLearningMemory: () => Promise<CompanionMemoryPacket<TWitness, TExpand> | undefined>;
    assembleContext?: () => Promise<(AssembledLearnerContext & Pick<TeachingCraftSignals, 'dialoguePacing'>) | undefined>;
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
      jitBasis?: readonly TWitness[];
      learningMemoryBasis?: readonly TWitness[];
    }) => TWorkspace;
    openTurnMemory: (a: { answer: string; beliefTools: boolean; workspace: TWorkspace | undefined }) => TMemory;
    recordLearningTracking: () => Promise<void>;
    openLearningTools: (a: {
      workspace: TWorkspace;
      turnMemory: TMemory;
      manageBeliefs: boolean;
      methodTemplates: boolean;
    }) => LearningTools;
    editHandoutBlocks?: (args: Record<string, unknown>) => Promise<string>;
    parseClassroomReply: (raw: string) => { message: string; steps: string[] };
    isMemoryConflict: (error: unknown) => boolean;
  },
) {
  const {
    slotKey, slotType, submission, learningV1, memoryTurn, attachment, settings, grants, mcpServers,
    memoryId, ridingLesson, averageSpeed, onProgress, onTextDelta, onActivity, runEffect, ledger,
  } = params;
  const emptyFeedback = (result: Parameters<typeof assembleCompanionFeedback>[0]['result'], extra?: { attachment?: typeof attachment }) =>
    assembleCompanionFeedback({
      result, ...extra, generated: undefined, publishedFormalArtifact: false, historyNotice: '',
      writes: [], memoryManagement: false, workspaceReads: [], memoryId, settings,
    });
  let answer = submission.answer;
  if (!answer) throw new TeachingError('invalid_input', '请输入有效的学习问题。');
  const crisis = evaluateCrisisSupport(answer);
  if (crisis) return emptyFeedback({ message: crisis.message, carePause: crisis.carePause });
  if (submission.turnOnly) {
    if (!attachment) throw new ChangedEvidence();
    const assembledContext = await ports.assembleContext?.();
    await onProgress({ phase: 'thinking' });
    const result = await runCompanionTurn(
      answer, [], composeCompanionMaterial({ caseId: submission.caseId, ridingLesson, averageSpeed, attachment }),
      {
        turnId: slotKey, provider: settings, runEffect, onProgress,
        ...(assembledContext ? { assembledContext } : {}),
        ...(assembledContext?.dialoguePacing && { teachingCraft: { dialoguePacing: assembledContext.dialoguePacing } }),
        ...(onTextDelta ? { onTextDelta } : {}),
      },
    );
    return emptyFeedback(result, { attachment });
  }
  const classroom = submission.classroom;
  let evidenceMessage: string | undefined;
  if (classroom?.mode === 'adjust')
    ({ question: answer, evidenceMessage } = classroomModelPrompt(answer, ledger.trackClassroomAdjust(await ports.loadClassroomAdjust())));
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
  const assembledContext = submission.caseId === 'companion' ? await ports.assembleContext?.() : undefined;
  const inherited = new Map<string, TWitness>();
  const history = await ports.withHistoryRead(reader =>
    walkCompanionHistory(
      {
        submission, settings, grants, preference: pref?.text, memoryId, slotType,
        learningMemoryDigest: learningMemory?.context ? learningMemory.receipt.digest : undefined,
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
  const material = composeCompanionMaterial({ caseId: submission.caseId, ridingLesson, averageSpeed, attachment });
  const hostCraft = await ports.loadTeachingCraft?.({
    historyLength: history.messages.length,
    focusId: history.focusId,
    hasCurrentObject: Boolean(currentObject || submission.currentObject),
    hasContextMaterial: Boolean(material?.trim() || learningMemory?.context?.trim() || evidenceMessage?.trim()),
    hasJitRefusal: Boolean(jit?.context.slots.pedagogy?.refusal),
    hasJitEvidence: Boolean(jit?.context.slots.anchor || jit?.context.slots.bridge || jit?.context.slots.misconception),
    priorReferenceIds: [...inherited.values()].map(w => w.id),
  });
  const teachingCraft = mergeTeachingCraft(params.teachingCraft, assembledContext?.dialoguePacing
    ? { ...hostCraft, dialoguePacing: assembledContext.dialoguePacing } : hostCraft);
  if (pref?.witness) inherited.set(`${pref.witness.id}:${pref.witness.rev}`, pref.witness);
  const hasTurnInput = ledger.inputs.get(slotKey)?.kind === 'fact';
  const beliefTools =
    learningV1 ||
    Boolean(
      memoryTurn && learningMemory && hasTurnInput && (await ports.readToolContract('belief-tools', 'save_belief', 'belief')) === 'belief',
    );
  const manageBeliefs = learningV1 && (await ports.readToolContract('management-context', 'read_context', 'management')) === 'management';
  const isPrepareTurn = attachment?.mode === 'prepare' && !submission.parentId;
  const workspace = (classroom ? classroom.mode !== 'adjust' : submission.workspaceRevision)
    ? ports.openWorkspace({
        prior: [...inherited.values()],
        beliefTools,
        ...(jit ? { jitBasis: jit.basis } : {}),
        ...(learningMemory ? { learningMemoryBasis: learningMemory.receipt.basis } : {}),
      })
    : undefined;
  const conceptualPresentation =
    !workspace && !classroom && !isPrepareTurn && submission.agentVersion
      ? purePresentationWorkspace(ports.openWorkspace({ prior: [], beliefTools: false }))
      : undefined;
  const agentWorkspace = workspace ?? conceptualPresentation;
  const turnMemory =
    memoryTurn && (learningMemory || jit || Boolean(assembledContext)) && hasTurnInput
      ? ports.openTurnMemory({ answer, beliefTools, workspace })
      : undefined;
  if (learningV1 && (!workspace || !turnMemory)) throw new ChangedEvidence();
  if (learningV1) await ports.recordLearningTracking();
  const methodTemplates =
    learningV1 &&
    submission.caseId === 'companion' &&
    !classroom &&
    (await ports.readToolContract('method-templates', 'save_method_template', 'method-template-v1')) === 'method-template-v1';
  const toolsV1 =
    learningV1 && workspace && turnMemory ? ports.openLearningTools({ workspace, turnMemory, manageBeliefs, methodTemplates }) : undefined;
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
  let feynman: FeynmanTurnMeta | undefined;
  let motif: MotifReport | undefined;
  let restoredCitations: string[] = [];
  let restoredMounted: string[] = [];
  type SavedDelivery = readonly [string, Parameters<NonNullable<StudyAgentOptions['onMemoryDelivered']>>[0]];
  let restoredDeliveries: SavedDelivery[] = [];
  let readAgentState: (() => {
    readonly citations: readonly string[];
    readonly mounted: readonly string[];
    readonly deliveries: readonly SavedDelivery[];
  }) | undefined;
  type SuspendedTurnState = {
    readonly memory?: unknown;
    readonly directive?: StandingDirectiveDraft;
    readonly feynman?: FeynmanTurnMeta;
    readonly workspace?: unknown;
    readonly learningTools?: unknown;
    readonly citations?: readonly string[];
    readonly mounted?: readonly string[];
    readonly deliveries?: readonly SavedDelivery[];
  };
  const interaction = !teachingCraft?.sealedAssessment && !teachingCraft?.carePaused && !teachingCraft?.hasActiveRefusal &&
    teachingCraft?.dialoguePacing !== 'stop_grilling_anchor' ? params.interaction : undefined;
  const applyTurnState = (saved: unknown) => {
    if (!saved || typeof saved !== 'object') return;
    const {
      memory, directive, feynman: savedFeynman, workspace: savedWorkspace, learningTools: savedTools, citations, mounted, deliveries,
    } = saved as SuspendedTurnState;
    if (memory !== undefined) turnMemory?.restore?.(memory);
    if (directive) standingDirectiveDraft = directive;
    if (savedFeynman) feynman = savedFeynman;
    if (savedWorkspace !== undefined) workspace?.restore?.(savedWorkspace);
    if (savedTools !== undefined) toolsV1?.restore?.(savedTools);
    if (Array.isArray(citations)) restoredCitations = citations.filter((id): id is string => typeof id === 'string');
    if (Array.isArray(mounted)) restoredMounted = mounted.filter((id): id is string => typeof id === 'string');
    if (Array.isArray(deliveries)) {
      restoredDeliveries = deliveries.filter((entry): entry is SavedDelivery =>
        Array.isArray(entry) && typeof entry[0] === 'string' && Boolean(entry[1]) && typeof entry[1] === 'object');
    }
  };
  const captureTurnState = (): SuspendedTurnState | undefined => {
    const memory = turnMemory?.used() ? turnMemory.snapshot?.() : undefined;
    const savedWorkspace = workspace?.snapshot?.();
    const savedTools = toolsV1?.snapshot?.();
    const agent = readAgentState?.();
    const citations = agent?.citations.length ? agent.citations : restoredCitations.length ? restoredCitations : undefined;
    const mounted = agent?.mounted.length ? agent.mounted : restoredMounted.length ? restoredMounted : undefined;
    const deliveries = agent?.deliveries.length ? agent.deliveries : restoredDeliveries.length ? restoredDeliveries : undefined;
    if (
      memory === undefined && !standingDirectiveDraft && !feynman && savedWorkspace === undefined &&
      savedTools === undefined && !citations && !mounted && !deliveries
    ) return undefined;
    return {
      ...(memory !== undefined && { memory }),
      ...(standingDirectiveDraft && { directive: standingDirectiveDraft }),
      ...(feynman && { feynman }),
      ...(savedWorkspace !== undefined && { workspace: savedWorkspace }),
      ...(savedTools !== undefined && { learningTools: savedTools }),
      ...(citations && { citations }),
      ...(mounted && { mounted }),
      ...(deliveries && { deliveries }),
    };
  };
  if (interaction) {
    applyTurnState(await interaction.loadState?.());
    interaction.bindState?.(captureTurnState);
  }
  const publishedFormalArtifact = workspace?.publishedFormalArtifact();
  const suppressDelta = Boolean(
    (classroom && classroom.mode !== 'advance' && classroom.mode !== 'chat') ||
      publishedFormalArtifact ||
      turnMemory?.hasPending(),
  );
  const canFeynman = !submission.turnOnly && submission.caseId === 'companion' && !classroom &&
    attachment?.mode !== 'prepare' && submission.attachment?.mode !== 'prepare' &&
    !teachingCraft?.carePaused && !teachingCraft?.sealedAssessment && !teachingCraft?.hasActiveRefusal;
  const motifAnchor = '【拆类比边界】\n';
  const canReportMotif = interaction && canFeynman && !attachment && !submission.attachment &&
    (answer.startsWith(motifAnchor) || history.messages.some(m => m.role === 'user' && m.content.startsWith(motifAnchor)));
  const canOffer = params.allowDirectiveDraft && canFeynman && Boolean(submission.agentVersion);
  const { savedTurnState, ...result } = await runCompanionTurn(
    answer,
    history.messages,
    material,
    {
      turnId: slotKey,
      interaction,
      ...(interaction && {
        captureTurnState,
        initialReceipts: { draft: Boolean(standingDirectiveDraft), memory: Boolean(turnMemory?.hasPending()) },
        initialCitations: restoredCitations,
        initialMounted: restoredMounted,
        initialDeliveries: restoredDeliveries,
        bindAgentState: fn => { readAgentState = fn; },
      }),
      mkxCanary: submission.caseId === 'companion' && !classroom && !publishedFormalArtifact &&
        attachment?.mode !== 'prepare' && submission.attachment?.mode !== 'prepare' &&
        (params.mkxCanary ?? process.env.MANGEKYO_COMPANION_MKX === '1'),
      ...(canOffer && { offerDirective: (draft: StandingDirectiveDraft) => { standingDirectiveDraft = draft; } }),
      ...(canReportMotif && {
        motifAnswer: answer.startsWith(motifAnchor) ? answer.split('\n\n').slice(1).join('\n\n') : answer,
        recordMotif: (report: MotifReport) => { motif = report; },
      }),
      ...(canFeynman && { recordFeynman: (state: FeynmanTurnMeta) => { feynman = state; } }),
      ...(classroom?.mode === 'chat' && { classroomChat: true }),
      structuredLesson: Boolean(classroom && classroom.mode !== 'chat'),
      provider: settings,
      runEffect,
      ...(params.signal ? { signal: params.signal } : {}),
      ...(learningMemory && isMetadataOnlyLearningMemory(learningMemory.bundle) ? { metadataOnlyLearningMemory: true } : {}),
      ...(toolsV1 ? { learningTools: toolsV1 } : {}),
      async onProgress(p) {
        if (shouldForwardCompanionProgress(p, Boolean(classroom || workspace?.publishedFormalArtifact() || turnMemory?.hasPending())))
          await onProgress(p);
      },
      ...(onTextDelta && !suppressDelta ? {
        onTextDelta: (delta: string) => turnMemory?.hasPending() ? undefined : onTextDelta(delta),
      } : {}),
      ...(onActivity && !suppressDelta ? { onActivity } : {}),
      ...(params.embedTexts ? { embedTexts: params.embedTexts } : {}),
      ...(history.historyNotice ? { historyNotice: history.historyNotice } : {}),
      ...(teachingCraft ? { teachingCraft } : {}),
      ...(evidenceMessage ? { classroomEvidence: evidenceMessage } : {}),
      ...(jit ? { jitContext: jit.context } : currentObject ? { currentLearningObject: JSON.stringify(currentObject.view) } : {}),
      ...(learningMemory?.context ? { learningMemory: learningMemory.context } : {}),
      ...(assembledContext ? { assembledContext } : {}),
      ...(turnMemory ? { memoryTools: turnMemory.execute, onMemoryDelivered: turnMemory.onDelivered, beliefTools } : {}),
      ...(openMemoryRegion ? { openMemoryRegion } : {}),
      ...(ports.editHandoutBlocks ? { editHandoutBlocks: ports.editHandoutBlocks } : {}),
      ...(classroom
        ? { tools: { ...(workspace ? { workspace: { ...workspace, presentationOnly: true as const } } : {}) } }
        : submission.agentVersion
          ? {
              tools: {
                exaApiKey: settings.exaApiKey,
                checkPublicQuery: true,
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
  const message = classroom || isPrepareTurn ? result.message : checkCompanionReceipts(result.message, {
    draft: Boolean(standingDirectiveDraft), memory: memoryWrites.length > 0,
  });
  const citedIds = new Set(extractCitedIds(message));
  const citedRecall = companionRecallCitations(assembledContext, slotKey)
    .filter(({ witness }) => citedIds.has(witness.id))
    .map(({ witness }) => ({ ...witness, kind: 'memory', title: '过往学习' }));
  const workspaceBasis = ledger.mergedWorkspaceBasis(workspace?.basis())?.filter(w => w.id !== slotKey);
  return assembleCompanionFeedback({
    result: {
      ...result, message,
      ...(standingDirectiveDraft && !result.carePause && !result.completion && { standingDirectiveDraft }),
      ...(motif && !result.carePause && !result.completion && { motif }),
      ...(feynman && !result.carePause && !result.completion && { feynman }),
    },
    generated, publishedFormalArtifact: Boolean(workspace?.publishedFormalArtifact()), attachment,
    historyNotice: history.historyNotice,
    learningMemoryDigest: learningMemory?.context ? learningMemory.receipt.digest : undefined,
    expandedMemoryDigest: expandedMemory?.receipt.digest,
    writes: [...(workspace?.writes() ?? []), ...memoryWrites],
    memoryManagement: Boolean(turnMemory?.used()),
    workspaceBasis: citedRecall.length
      ? [...workspaceBasis?.filter(w => !citedRecall.some(ref => ref.id === w.id && ref.rev === w.rev)) ?? [], ...citedRecall]
      : workspaceBasis,
    workspaceReads: workspace?.reads() ?? [],
    jitAnchor: jit?.context.slots.anchor?.version, jitBridge: jit?.context.slots.bridge?.oldMistake,
    preference: pref?.text, memoryId, settings,
  });
}
