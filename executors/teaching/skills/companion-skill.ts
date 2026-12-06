import type { AssembledLearnerContext } from '@mangekyo/kernel';
import {
  extractJsonObject,
  globalTurnSteeringRegistry,
  runAgent,
  ToolRegistry,
  type AgentSpec,
  type AgentTurnMessage,
} from '@mangekyo/executor-agent-platform';
import { providerProtocol, TeachingError, type CompletionUsage } from '@mangekyo/executor-llm-transport';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { forwardProgress, mapAgentErrorToTeachingError } from '../authoring-shared.ts';
import {
  buildCompanionSpecs,
  buildCompanionTurnMessages,
  collectToolCitations,
  ledgerFromRunEffect,
  mergeTeachingCraft,
  type CompanionMemoryHandle,
  type CompanionMemoryPacket,
  type CompanionMessage,
  type CompanionTurnHandle,
  type CompanionTurnOptions,
  type PreparedPythonAttempts,
  type StudyAgentOptions,
} from '../companion-tools.ts';
import { evaluateCrisisSupport, type CarePauseSignal } from '../crisis-support.ts';
import { type FirstTurnJitContext } from '../first-turn-jit.ts';
import type { TeachingActivity, TeachingDependencies } from '../index.ts';
import { collectAllowedCitationIds, sanitizeInlineCitations, stripIncompleteCiteSuffix } from '../inline-citations.ts';
import type { LearningTools } from '../learning-tools.ts';
import { McpTurnConnections, type McpServer } from '../mcp-client.ts';
import { prepareAgentLesson, studyKit, type StudyKit } from '../study-kit.ts';
import { companionInlineCitationGuidance, teachCompanionMarker, type TeachingCraftSignals } from '../teaching-skills.ts';
import {
  assembleCompanionFeedback,
  composeCompanionMaterial,
  createOpenMemoryRegionHandler,
  isMetadataOnlyLearningMemory,
  shouldForwardCompanionProgress,
  validateFirstTurnJitConfig,
  walkCompanionHistory,
  type GuardableTurn,
  type HistoryReply,
} from '../turn-context.ts';
import { ChangedEvidence } from '../turn-errors.ts';
import type {
  ObservedClassroomItem,
  TurnFactWitness,
  TurnMemoryPacket,
  TurnSlotBasis,
  TurnSlotInput,
  TurnWitnessLedger,
  TurnWorkspaceWitness,
} from '../turn-witness.ts';
import { projectWorkspaceContext } from '../workspace-context.ts';
import { classroomModelPrompt, parseClassroomTurnReply } from './classroom-skill.ts';
export type {
  CompanionMemoryHandle,
  CompanionMemoryPacket,
  CompanionMessage,
  CompanionTurnHandle,
  CompanionTurnOptions,
  PreparedPythonAttempts,
  StudyAgentOptions,
};
const nonCitationTools = new Set(['exa_search', 'python', 'read_file', 'write_file', 'find_tools', 'run_calculation']);

export async function runCompanionAgent(
  initial: AgentTurnMessage[],
  options: StudyAgentOptions & { discoverTools?: boolean; metadataOnlyMessage?: AgentTurnMessage },
  streamReply = false,
) {
  const connections = new McpTurnConnections();
  try {
    const workspace = options.tools?.workspace;
    const previews = new Map<string, string>();
    const deliveries = new Map<string, Parameters<NonNullable<StudyAgentOptions['onMemoryDelivered']>>[0]>();
    const allowedCitationIds = new Set<string>();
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
    if (streamReply && hasCitationTools && !initial.some(m => m.role === 'system' && m.content.includes('[[cite:'))) {
      const insertAt = messages.findIndex(m => m.role !== 'system');
      messages.splice(insertAt === -1 ? messages.length : insertAt, 0, { role: 'system', content: companionInlineCitationGuidance });
    }
    const { specs, residentHints } = await buildCompanionSpecs({
      ...options,
      connections,
      getPrivateSources: () => messages.flatMap(m => (typeof m.content === 'string' && m.role !== 'system' ? [m.content] : [])),
      onResultMeta(callId, name, isError, content, preview, delivery) {
        if (!nonCitationTools.has(name) && !name.startsWith('mcp_') && !isError) collectToolCitations(allowedCitationIds, content, preview);
        if (preview) previews.set(callId, preview);
        if (delivery) deliveries.set(callId, delivery);
      },
    });
    const registry = new ToolRegistry({
      specs,
      includeFindTools: Boolean(options.learningTools || options.discoverTools),
      includeOpenResult: Boolean(options.tools || options.learningTools),
      ...(options.embedTexts ? { embedTexts: options.embedTexts } : {}),
      ...(residentHints ? { residentHints, maxEmptyFindTools: 2 } : {}),
      freezeDiscoveredTools: options.learningTools?.freezeDiscoveredTools === true || options.editHandoutBlocks !== undefined,
    });
    const maxToolCalls = options.toolCallBudget ?? (workspace || options.learningTools ? 12 : 6);
    let lastUsage: CompletionUsage | undefined;
    const confirmDelivery = options.learningTools?.onDelivered ?? options.onMemoryDelivered;
    const spec: AgentSpec<
      AgentTurnMessage[],
      { message: string; reportedModel?: string; usage?: CompletionUsage; trace?: string[]; completion?: 'receipts_only' }
    > = {
      id: 'companion',
      cacheTtl: '1h',
      maxRounds: Math.floor(maxToolCalls) + 1,
      toolCallBudget: maxToolCalls,
      stride: workspace || options.learningTools ? 16 : 8,
      ...(options.maxCompletionTokens !== undefined ? { maxTokens: options.maxCompletionTokens } : {}),
      verifyModelFamily: true,
      parallelToolCalls: Boolean(options.learningTools || (workspace?.executeRead && providerProtocol(options.provider) !== 'anthropic')),
      buildInitialMessages: m => m,
      ...(registry.definitions().length ? { tools: () => registry } : {}),
      transformContext: ctx => projectWorkspaceContext(ctx, { get: m => previews.get(m.tool_call_id) }, 60_000),
      transformStreamText: v => sanitizeInlineCitations(stripIncompleteCiteSuffix(v), allowedCitationIds),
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
        const msg = state.lastText ? sanitizeInlineCitations(state.lastText, allowedCitationIds).trim() : '';
        const meta = { ...(state.reportedModel ? { reportedModel: state.reportedModel } : {}), ...(lastUsage ? { usage: lastUsage } : {}) };
        if (!msg && writes?.length)
          return {
            message: '已为你完成这次保存。之后可以在「我」页面随时查看、修改或撤回。',
            completion: 'receipts_only',
            trace: state.trace,
            ...meta,
          };
        if (!msg || msg.length > 12_000) throw new TeachingError('provider_response', '模型没有返回可用的答复。');
        return { message: msg, ...meta, ...(state.trace.length ? { trace: state.trace } : {}) };
      },
    };
    const emit = (a: TeachingActivity) => {
      if (streamReply && options.onActivity) return options.onActivity(a);
    };
    return (
      await runAgent(spec, messages, {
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
          onToolEnd: info => emit({ kind: 'tool', step: info }),
        },
      })
    ).output;
  } catch (error) {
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
  studyKit?: StudyKit;
  trace?: string[];
  completion?: 'receipts_only';
  carePause?: CarePauseSignal;
}> {
  if (typeof question !== 'string' || !question.trim() || question.length > 4000)
    throw new TeachingError('invalid_input', '请输入有效的学习问题。');
  const crisis = evaluateCrisisSupport(question);
  if (crisis) return { message: crisis.message, carePause: crisis.carePause };
  const unified = Boolean(dependencies.learningTools);
  const turnMsgs = buildCompanionTurnMessages(question, publicHistory, material, dependencies, prepare, preference);
  const result = await runCompanionAgent(turnMsgs, prepare ? dependencies : { ...dependencies, discoverTools: true }, !prepare);
  if (!prepare) return result;
  let kit = studyKit(extractJsonObject(result.message));
  if (!kit && (dependencies.tools || unified)) {
    const rep = await runCompanionAgent(
      [
        { role: 'system', content: `${prepareAgentLesson} 修复下列草稿的字段或长度。保持原题内容，只返回有效 JSON。` },
        { role: 'user', content: result.message },
      ],
      {
        provider: dependencies.provider,
        ...(dependencies.signal ? { signal: dependencies.signal } : {}),
        ...(dependencies.jitContext ? { jitContext: dependencies.jitContext } : {}),
        runEffect: (s, c) => dependencies.runEffect({ ...s, index: 1000 + s.index }, c),
      },
    );
    kit = studyKit(extractJsonObject(rep.message));
  }
  if (!kit) throw new TeachingError('provider_response', '模型返回的讲义或题目格式不完整，本次未生成练习。');
  return { ...result, message: kit.lesson, studyKit: kit };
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
    learningV1: boolean;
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
    assembleContext?: () => Promise<AssembledLearnerContext | undefined>;
    loadTeachingCraft?: (ctx: {
      historyLength: number;
      hasCurrentObject: boolean;
      hasContextMaterial: boolean;
      hasJitRefusal: boolean;
      hasJitEvidence: boolean;
      priorReferenceIds: readonly string[];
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
    slotKey,
    slotType,
    submission,
    learningV1,
    memoryTurn,
    attachment,
    settings,
    grants,
    mcpServers,
    memoryId,
    ridingLesson,
    averageSpeed,
    onProgress,
    onTextDelta,
    onActivity,
    runEffect,
    ledger,
  } = params;
  let answer = submission.answer;
  const teachCompanion = submission.caseId === 'companion' && !submission.classroom && Boolean(answer?.startsWith(teachCompanionMarker));
  if (!answer) throw new TeachingError('invalid_input', '请输入有效的学习问题。');
  const crisis = evaluateCrisisSupport(answer);
  if (crisis)
    return assembleCompanionFeedback({
      result: { message: crisis.message, carePause: crisis.carePause },
      generated: undefined,
      publishedFormalArtifact: false,
      historyNotice: '',
      writes: [],
      memoryManagement: false,
      workspaceReads: [],
      memoryId,
      settings,
    });
  if (submission.turnOnly) {
    if (!attachment) throw new ChangedEvidence();
    const assembledContext = await ports.assembleContext?.();
    await onProgress({ phase: 'thinking' });
    const result = await runCompanionTurn(
      answer,
      [],
      composeCompanionMaterial({ caseId: submission.caseId, ridingLesson, averageSpeed, attachment }),
      {
        turnId: slotKey,
        provider: settings,
        runEffect,
        onProgress,
        ...(assembledContext ? { assembledContext } : {}),
        ...(onTextDelta ? { onTextDelta } : {}),
      },
    );
    return assembleCompanionFeedback({
      result,
      attachment,
      generated: undefined,
      publishedFormalArtifact: false,
      historyNotice: '',
      writes: [],
      memoryManagement: false,
      workspaceReads: [],
      memoryId,
      settings,
    });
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
        submission,
        settings,
        grants,
        preference: pref?.text,
        memoryId,
        learningMemoryDigest: learningMemory?.context ? learningMemory.receipt.digest : undefined,
        slotType,
      },
      {
        ...reader,
        isAssessmentSlot: ports.isAssessmentSlot,
        isRetentionSlot: ports.isRetentionSlot,
        proofKey: ports.proofKey,
        trackFact: ledger.trackFact,
        trackAssessment: ledger.trackAssessment,
        trackRetention: ledger.trackRetention,
        trackExternal: ledger.trackExternal,
        trackFeedback: ledger.trackFeedback,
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
    hasCurrentObject: Boolean(currentObject || submission.currentObject),
    hasContextMaterial: Boolean(material?.trim() || learningMemory?.context?.trim() || evidenceMessage?.trim()),
    hasJitRefusal: Boolean(jit?.context.slots.pedagogy?.refusal),
    hasJitEvidence: Boolean(jit?.context.slots.anchor || jit?.context.slots.bridge || jit?.context.slots.misconception),
    priorReferenceIds: [...inherited.values()].map(w => w.id),
  });
  const teachingCraft = mergeTeachingCraft(params.teachingCraft, hostCraft);
  if (pref?.witness) inherited.set(`${pref.witness.id}:${pref.witness.rev}`, pref.witness);
  const hasTurnInput = ledger.inputs.get(slotKey)?.kind === 'fact';
  const beliefTools =
    learningV1 ||
    Boolean(
      memoryTurn && learningMemory && hasTurnInput && (await ports.readToolContract('belief-tools', 'save_belief', 'belief')) === 'belief',
    );
  const manageBeliefs = learningV1 && (await ports.readToolContract('management-context', 'read_context', 'management')) === 'management';
  const workspace = (classroom ? classroom.mode !== 'adjust' : submission.workspaceRevision)
    ? ports.openWorkspace({
        prior: [...inherited.values()],
        beliefTools,
        ...(jit ? { jitBasis: jit.basis } : {}),
        ...(learningMemory ? { learningMemoryBasis: learningMemory.receipt.basis } : {}),
      })
    : undefined;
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
  const suppressDelta = Boolean(
    (classroom && classroom.mode !== 'advance' && classroom.mode !== 'chat') ||
      workspace?.publishedFormalArtifact() ||
      turnMemory?.hasPending(),
  );
  const result = await runCompanionTurn(
    answer,
    history.messages,
    material,
    {
      turnId: slotKey,
      provider: settings,
      runEffect,
      ...(params.signal ? { signal: params.signal } : {}),
      ...(teachCompanion ? { teachCompanion: true } : {}),
      ...(learningV1 && !classroom ? { trackPhaticReplies: true } : {}),
      ...(learningMemory && isMetadataOnlyLearningMemory(learningMemory.bundle) ? { metadataOnlyLearningMemory: true } : {}),
      ...(toolsV1 ? { learningTools: toolsV1 } : {}),
      async onProgress(p) {
        if (shouldForwardCompanionProgress(p, Boolean(classroom || workspace?.publishedFormalArtifact() || turnMemory?.hasPending())))
          await onProgress(p);
      },
      ...(onTextDelta && !suppressDelta ? { onTextDelta } : {}),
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
                ...(workspace ? { workspace: teachCompanion ? { ...workspace, presentationOnly: true as const } : workspace } : {}),
                allowSearch: submission.allowSearch === true && settings.allowSearch,
              },
            }
          : {}),
    },
    attachment?.mode === 'prepare' && !submission.parentId,
    pref?.text,
  );
  const generated = parseClassroomTurnReply(classroom?.mode, result.message, ports.parseClassroomReply);
  const memoryWrites =
    (await turnMemory?.commit().catch(err => {
      if (ports.isMemoryConflict(err)) throw new ChangedEvidence();
      throw err;
    })) ?? [];
  return assembleCompanionFeedback({
    result,
    generated,
    publishedFormalArtifact: Boolean(workspace?.publishedFormalArtifact()),
    attachment,
    historyNotice: history.historyNotice,
    learningMemoryDigest: learningMemory?.context ? learningMemory.receipt.digest : undefined,
    expandedMemoryDigest: expandedMemory?.receipt.digest,
    writes: [...(workspace?.writes() ?? []), ...memoryWrites],
    memoryManagement: Boolean(turnMemory?.used()),
    workspaceBasis: ledger.mergedWorkspaceBasis(workspace?.basis()),
    workspaceReads: workspace?.reads() ?? [],
    jitAnchor: jit?.context.slots.anchor?.version,
    jitBridge: jit?.context.slots.bridge?.oldMistake,
    preference: pref?.text,
    memoryId,
    settings,
  });
}
