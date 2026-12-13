import { createHash } from 'node:crypto';
import { computeContextBudget, estimateTokens } from '@mangekyo/executor-agent-platform';
import { providerEndpoint, TeachingError } from '@mangekyo/executor-llm-transport';
import { mcpRevision, resolveMcpGrants, sameRoute } from '@mangekyo/executor-llm-transport/consent';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { evaluateCrisisSupport } from './crisis-support.ts';
import type { CompanionMessage, TeachingDependencies, TeachingModelStep, TeachingProgress } from './index.ts';
import type { TeachingFeedback } from './session-feedback.ts';
import { learningToolError } from './tool-error.ts';
import { ChangedEvidence } from './turn-errors.ts';
import type { TurnFactWitness, TurnSlotInput, TurnTrackedReply, TurnWorkspaceWitness } from './turn-witness.ts';

type McpGrant = { readonly id: string; readonly url: string; readonly allowedTools: string[] };
export type GuardableTurn = {
  readonly caseId: string;
  readonly currentObject?: { readonly id?: string; readonly basisDigest: string } | undefined;
  readonly turnOnly?: true;
  readonly sessionId: string;
  readonly parentId?: string | null | undefined;
  readonly answer?: string | null | undefined;
  readonly baseUrl: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly protocol?: string;
  readonly providerId?: string;
  readonly accountRevision?: string;
  readonly accountConfirmation?: unknown;
  readonly workspaceRevision?: string;
  readonly mcpGrants?: readonly McpGrant[];
  readonly mcpRevision?: string;
  readonly attachment?: { readonly id: string; readonly title: string; readonly text: string; readonly mode?: string };
  readonly jitContextVersion?: number;
  readonly jitCounterId?: string;
  readonly learningToolsVersion?: number;
  readonly agentVersion?: number;
  readonly allowSearch?: boolean;
};

function requireMcpAccess(grants: readonly McpGrant[], submissionMcpRevision: string | undefined, settings: ProviderSettings) {
  const servers = resolveMcpGrants(grants, settings);
  if (grants.length && submissionMcpRevision !== mcpRevision(grants, settings)) {
    throw new TeachingError('provider_configuration', 'MCP 服务凭证已变更，请重新选择工具并发送。');
  }
  return servers;
}

export function validateFirstTurnJitConfig<TCounter extends { id: string }>(
  submission: GuardableTurn,
  counter: TCounter | undefined,
  _grants: readonly McpGrant[],
): TCounter {
  if (
    !counter ||
    counter.id !== submission.jitCounterId ||
    submission.caseId !== 'companion' ||
    submission.parentId ||
    submission.attachment ||
    !submission.workspaceRevision ||
    !submission.accountRevision
  ) {
    throw new TeachingError('provider_configuration', '本轮首轮教学资料的计数配置已变更。');
  }
  return counter;
}

export function validateStepDispatchRules(p: {
  step: TeachingModelStep;
  learningV1: boolean;
  hasRetention: boolean;
  hasSelected: boolean;
  selectedUnchanged: boolean;
  settings: ProviderSettings;
  current: ProviderSettings;
  submission: GuardableTurn;
  hasJit: boolean;
  jitCounter?: { id: string; endpoint: string; model: string } | undefined;
  grants: readonly McpGrant[];
}) {
  const { step, settings, current, submission } = p;
  const nonModel = step.provider.startsWith('tool:') || step.provider.startsWith('turn:');
  const local = (p.learningV1 && step.provider === 'tool:run_calculation') || step.provider.startsWith('turn:');
  if (p.hasRetention && (step.model !== settings.model || (!nonModel && step.provider !== providerEndpoint(settings))))
    throw new ChangedEvidence();
  if (p.hasSelected && ((!local && step.provider !== providerEndpoint(settings)) || step.model !== settings.model || !p.selectedUnchanged))
    throw new ChangedEvidence();
  if (!sameRoute(submission, current)) throw new ChangedEvidence();
  if (
    step.jitContext &&
    !nonModel &&
    (!p.hasJit ||
      p.jitCounter?.id !== submission.jitCounterId ||
      p.jitCounter?.endpoint !== step.provider ||
      p.jitCounter?.model !== step.model)
  ) {
    throw new ChangedEvidence();
  }
  if (!nonModel && current.apiKey !== settings.apiKey) throw new ChangedEvidence();
  if (step.provider === 'tool:exa_search' && (!current.allowSearch || current.exaApiKey !== settings.exaApiKey))
    throw new ChangedEvidence();
  if (p.grants.length) requireMcpAccess(p.grants, submission.mcpRevision, current);
}

export function companionForegroundSummary(
  feedback: Pick<TeachingFeedback, 'action' | 'completion' | 'studyKit'> & { writes?: readonly unknown[]; carePause?: unknown },
  sourceCount: number,
): string | undefined {
  if (feedback.action !== 'companion_reply' || feedback.completion === 'receipts_only' || feedback.carePause) return undefined;
  return feedback.studyKit
    ? '本轮完成讲义和练习。'
    : feedback.writes?.length
      ? '本轮完成伴学回复并保存工作区变更。'
      : sourceCount > 0
        ? '本轮依据已授权的学习记录给出伴学回复。'
        : '本轮完成一次伴学回复。';
}

export function composeCompanionMaterial(p: {
  caseId: string;
  ridingLesson: { title: string; distanceKm: number; movingMinutes: number; stoppedMinutes: number };
  averageSpeed: (distanceKm: number, minutes: number) => number;
  attachment?: { title: string; text: string } | undefined;
}): string | undefined {
  if (p.caseId === 'riding') {
    const { title, distanceKm, movingMinutes, stoppedMinutes } = p.ridingLesson;
    const movingAvg = p.averageSpeed(distanceKm, movingMinutes);
    const totalAvg = p.averageSpeed(distanceKm, movingMinutes + stoppedMinutes);
    return (
      `《${title}》：全程 ${distanceKm} 公里，移动 ${movingMinutes} 分钟，停车 ${stoppedMinutes} 分钟。` +
      `移动均速 ${movingAvg} 公里/小时，全程均速 ${totalAvg} 公里/小时。`
    );
  }
  return p.attachment ? `《${p.attachment.title}》\n${p.attachment.text}` : undefined;
}

export const isMetadataOnlyLearningMemory = (bundle: { data: Record<string, unknown>; omitted: readonly { reason: string }[] }): boolean =>
  Object.entries(bundle.data).every(
    ([region, entries]) =>
      region === 'keypoints' &&
      Array.isArray(entries) &&
      entries.every(entry => Array.isArray(entry?.keypoints) && entry.keypoints.length === 0),
  ) && bundle.omitted.every(item => item.reason === 'unknown');

export function createOpenMemoryRegionHandler<TExpand extends { region: string; start: unknown; basisDigest: string }>(params: {
  omitted: readonly ({ reason: 'budget'; expand: TExpand } | { reason: string })[];
  hasExpanded: () => boolean;
  expandRegion: (expand: TExpand, step: number) => Promise<string>;
}) {
  if (!params.omitted.some(item => item.reason === 'budget')) return undefined;
  return async (input: Record<string, unknown>, step: number) => {
    if (params.hasExpanded()) return JSON.stringify(learningToolError('budget_or_limit', 'region', '本轮已使用一次记忆区域展开。'));
    const omitted = params.omitted.find(
      (item): item is { reason: 'budget'; expand: TExpand } =>
        item.reason === 'budget' &&
        'expand' in item &&
        item.expand.region === input.region &&
        item.expand.start === input.start &&
        item.expand.basisDigest === input.basisDigest,
    );
    return omitted
      ? params.expandRegion(omitted.expand, step)
      : JSON.stringify(learningToolError('not_found', 'region', '请使用本轮提供的展开位置。'));
  };
}

export const shouldForwardCompanionProgress = (progress: TeachingProgress, suppressedReply: boolean): boolean =>
  progress.phase !== 'replying' || !suppressedReply;

export function assembleCompanionFeedback<TResult extends Record<string, unknown>, TWrite, TWitness extends TurnWorkspaceWitness>(p: {
  result: TResult;
  generated?: { message: string; steps: string[]; handout?: { readonly blocks: readonly unknown[] } } | undefined;
  publishedFormalArtifact: boolean;
  attachment?: { id: string; title: string; text: string } | undefined;
  historyNotice: string;
  learningMemoryDigest?: string | undefined;
  expandedMemoryDigest?: string | undefined;
  writes: TWrite[];
  memoryManagement: boolean;
  workspaceBasis?: TWitness[] | undefined;
  workspaceReads: readonly { id: string; title: string; text: string }[];
  jitAnchor?: { ref: string; text: string } | undefined;
  jitBridge?: { ref: string; text: string } | undefined;
  preference?: string | undefined;
  memoryId?: string | undefined;
  settings: Pick<ProviderSettings, 'model' | 'reasoningEffort'>;
}) {
  return {
    ...p.result,
    ...(p.generated
      ? {
          message: p.generated.message,
          classroomPlan: p.generated.steps,
          ...(p.generated.handout ? { classroomHandout: p.generated.handout } : {}),
        }
      : {}),
    ...(p.publishedFormalArtifact ? { message: '断句题已发放。请先保存预测。', trace: [] } : {}),
    action: 'companion_reply' as const,
    rationale: p.attachment ? '本次请求随附了你选择的材料片段。' : p.historyNotice,
    ...(p.learningMemoryDigest
      ? {
          learningMemoryDigest: p.expandedMemoryDigest
            ? createHash('sha256').update(p.learningMemoryDigest).update(p.expandedMemoryDigest).digest('hex')
            : p.learningMemoryDigest,
        }
      : {}),
    ...(p.writes.length ? { writes: p.writes } : {}),
    ...(p.memoryManagement ? { memoryManagement: true as const } : {}),
    ...(p.workspaceBasis?.length ? { workspaceBasis: p.workspaceBasis } : {}),
    evidenceIds: [] as string[],
    reads: [
      ...p.workspaceReads,
      ...(p.jitAnchor ? [{ id: p.jitAnchor.ref, title: '首轮版本锚点', text: p.jitAnchor.text }] : []),
      ...(p.jitBridge ? [{ id: p.jitBridge.ref, title: '首轮同版旧错答', text: p.jitBridge.text }] : []),
      ...(p.attachment ? [{ id: p.attachment.id, title: p.attachment.title, text: p.attachment.text }] : []),
      ...(p.preference && p.memoryId ? [{ id: p.memoryId, title: '本人保存的同伴备忘', text: p.preference }] : []),
    ],
    model: p.settings.model,
    reasoningEffort: p.settings.reasoningEffort,
  };
}

export async function prepareTeachingTurn<TTurn extends GuardableTurn, TTask>(
  {
    submission,
    deriver,
    methodName,
    learningToolsMethod,
  }: { submission: TTurn; deriver: string; methodName: string; learningToolsMethod: string },
  ports: {
    loadPriorTurn: (id: string) => Promise<{ data: TTurn; teaching: boolean }>;
    requiresAccountConfirmation: (turn: TTurn) => boolean;
    resolveTask: (caseId: string, prepare: boolean) => TTask;
    checkAttachmentCurrent: (origin: TTurn) => Promise<boolean>;
    loadSettings: (task: TTask) => Promise<ProviderSettings>;
    workspaceRouteRevision: (settings: ProviderSettings) => Promise<string | undefined>;
  },
) {
  const original = submission.parentId ? await ports.loadPriorTurn(submission.sessionId) : { data: submission, teaching: true };
  const origin = original.data,
    learningV1 = submission.learningToolsVersion === 1;
  const guarded = ports.requiresAccountConfirmation(origin) || ports.requiresAccountConfirmation(submission);
  if (
    learningV1 !== (deriver === learningToolsMethod) ||
    (learningV1 && !guarded) ||
    guarded !== (deriver !== methodName) ||
    (guarded && (!origin.accountConfirmation || !submission.accountConfirmation))
  )
    throw new ChangedEvidence();
  const task = ports.resolveTask(submission.caseId, origin.attachment?.mode === 'prepare');
  let attachmentOrigin: TTurn | undefined;
  if (origin.attachment) {
    if (!origin.accountRevision || submission.accountRevision !== origin.accountRevision) {
      throw new TeachingError('provider_configuration', '请重新选择材料并确认发送账户。');
    }
    attachmentOrigin = origin;
    if (!(await ports.checkAttachmentCurrent(origin))) throw new ChangedEvidence();
  }
  const settings = await ports.loadSettings(task);
  if (!sameRoute(submission, settings))
    throw new TeachingError('provider_configuration', '本轮绑定的模型配置已变更，请切回原配置或新建对话。');
  const checkTurnAccount = submission.accountRevision ? async () => sameRoute(submission, await ports.loadSettings(task)) : undefined;
  const checkWorkspaceRoute = async (current = settings) => {
    if ((await ports.workspaceRouteRevision(current)) !== submission.workspaceRevision) {
      throw new TeachingError('provider_configuration', '这个模型的学习工作区访问已关闭。请开始新会话。');
    }
  };
  if (submission.workspaceRevision) await checkWorkspaceRoute();
  const authorizeWorkspace = async () => {
    const current = await ports.loadSettings(task);
    if (
      !submission.workspaceRevision ||
      !sameRoute(submission, current) ||
      current.apiKey !== settings.apiKey ||
      (await ports.workspaceRouteRevision(current)) !== submission.workspaceRevision
    )
      throw new ChangedEvidence();
  };
  const grants = submission.mcpGrants ?? [];
  const mcpServers = requireMcpAccess(grants, submission.mcpRevision, settings);
  if (submission.parentId) {
    const { data: previous } = await ports.loadPriorTurn(submission.parentId);
    if (!sameRoute(origin, settings) || !sameRoute(previous, settings)) {
      throw new TeachingError('provider_configuration', '此对话使用过不同端点，请新建对话。');
    }
  }
  return {
    original,
    origin,
    learningV1,
    task,
    attachmentOrigin,
    settings,
    checkTurnAccount,
    checkWorkspaceRoute,
    authorizeWorkspace,
    grants,
    mcpServers,
  };
}

export function createTurnProgressHandler(params: {
  learningV1: boolean;
  recordReplyStarted: () => Promise<void>;
  publishProgress: (progress: TeachingProgress) => Promise<void>;
  warn?: (message: string) => void;
}): NonNullable<TeachingDependencies['onProgress']> {
  let recordedReplyProgress = false;
  return async progress => {
    try {
      if (params.learningV1 && progress.phase === 'replying' && !recordedReplyProgress) {
        await params.recordReplyStarted();
        recordedReplyProgress = true;
      }
      await params.publishProgress(progress);
    } catch (error) {
      if (error instanceof ChangedEvidence) throw error;
      (params.warn ?? console.warn)('本轮进度暂不可用。');
    }
  };
}

export type ProbeOutcome = 'skipped_probe' | 'confirmed' | 'stuck';
export type ProbeHistory = {
  parentProbe?: true;
  parentProbeInContext?: true;
  focusId?: string;
  parentReplyAtMs?: number;
  parentLength?: number;
  outcomes: ProbeOutcome[];
};

export type HistoryReply<TWitness extends TurnWorkspaceWitness> = TurnTrackedReply<TWitness> & {
  value: {
    action: string;
    message: string;
    memoryManagement?: true;
    epistemicProbe?: true;
    epistemicOutcome?: ProbeOutcome;
    repliedAtMs?: number;
    carePause?: unknown;
    learningMemoryDigest?: string;
    workspaceBasis?: readonly TWitness[];
    reads: readonly { id: string; text: string }[];
  };
};

export async function walkCompanionHistory<
  TTurn extends GuardableTurn,
  TWitness extends TurnWorkspaceWitness,
  TAssessment,
  TRetention,
  TReply extends HistoryReply<TWitness>,
>(
  params: {
    submission: TTurn;
    settings: ProviderSettings;
    grants: readonly McpGrant[];
    preference?: string | undefined;
    memoryId?: string | undefined;
    learningMemoryDigest?: string | undefined;
    slotType: string;
  },
  ports: {
    readPriorTurn: (
      id: string,
    ) => Promise<{ ref: TurnFactWitness['ref']; accessEpoch: TurnFactWitness['accessEpoch']; data: TTurn } | undefined>;
    readReply: (id: string, previous: TTurn) => Promise<TReply | undefined>;
    savedExternalWitnesses: (reply: TReply) => Promise<readonly TWitness[]>;
    isAssessmentSlot: (slotType: string) => boolean;
    isRetentionSlot: (slotType: string) => boolean;
    readAssessmentBasis: (slot: TurnSlotInput) => Promise<TAssessment | undefined>;
    readRetentionBasis: (slot: TurnSlotInput) => Promise<TRetention | undefined>;
    confirmExternalSend: (witnesses: readonly TWitness[]) => Promise<void>;
    proofKey: (witness: TWitness) => string;
    trackFact: (id: string, fact: TurnFactWitness) => void;
    trackAssessment: (basis: TAssessment) => void;
    trackRetention: (basis: TRetention) => void;
    trackExternal: (witness: TWitness) => void;
    trackFeedback: (id: string, reply: TReply) => void;
  },
) {
  const { submission, settings, grants, preference, memoryId, learningMemoryDigest, slotType } = params;
  const probeHistory: ProbeHistory = { outcomes: [] };
  const hintHistory: CompanionMessage[] = [];
  const pendingHint: CompanionMessage[] = [];
  let hintFocus = submission.currentObject?.basisDigest;
  let hintOpen = true;
  const closeHintChain = () => {
    if (!hintOpen) return;
    if (pendingHint.length) hintHistory.unshift(...pendingHint);
    pendingHint.length = 0;
    hintOpen = false;
  };
  let historyNotice = '',
    previousId = submission.parentId,
    historyTokens = 0;
  const priorBasis = new Map<string, TWitness>(),
    retain: (() => void)[] = [],
    messages: CompanionMessage[] = [];
  const coveredReplies = new Set<string>(),
    seenTurns = new Set<string>();
  const ctxBudget = computeContextBudget(settings.capabilities);
  const retainSlots = async <T>(
    slots: readonly TurnSlotInput[],
    read: (s: TurnSlotInput) => Promise<T | undefined>,
    track: (b: T) => void,
  ) => {
    for (const slot of slots) {
      const basis = await read(slot);
      if (!basis) throw new ChangedEvidence();
      retain.push(() => track(basis));
    }
  };

  for (let count = 0; previousId && !seenTurns.has(previousId); count++) {
    seenTurns.add(previousId);
    const prior = await ports.readPriorTurn(previousId);
    if (!prior) {
      historyNotice = '旧回复的依据已变更，本轮从当前消息继续。';
      break;
    }
    const previous = prior.data,
      priorRetainIndex = retain.length;
    retain.push(() => ports.trackFact(prior.ref.id, prior));
    if (
      previous.sessionId !== submission.sessionId ||
      previous.caseId !== submission.caseId ||
      !sameRoute(previous, settings) ||
      !previous.answer
    ) {
      throw new ChangedEvidence();
    }
    if (previous.workspaceRevision && previous.workspaceRevision !== submission.workspaceRevision) {
      historyNotice = '工作区授权已变更，本轮省略了使用旧授权的对话。';
      break;
    }
    if (
      previous.mcpGrants?.length &&
      (!previous.mcpRevision ||
        previous.mcpRevision !== submission.mcpRevision ||
        JSON.stringify(previous.mcpGrants) !== JSON.stringify(grants))
    ) {
      historyNotice = '本轮的工具授权已变化，旧工具回复已省略。';
      break;
    }
    const reply = await ports.readReply(previousId, previous);
    if (!reply) {
      historyNotice = '旧回复的依据已变更，本轮从当前消息继续。';
      break;
    }
    const { value: response, manifest } = reply;
    if (response.carePause || evaluateCrisisSupport(previous.answer)) {
      closeHintChain();
      retain.splice(priorRetainIndex, 1);
      previousId = previous.parentId;
      continue;
    }
    if (response.memoryManagement) {
      historyNotice = '记忆管理已结束，本轮使用当前获准的记忆。';
      break;
    }
    if (response.action === 'memory_claim') {
      closeHintChain();
      previousId = previous.parentId;
      continue;
    }
    historyTokens += estimateTokens(previous.answer) + estimateTokens(response.message) + 12;
    if (count > 0 && historyTokens > ctxBudget.historyTokenBudget) {
      if (!historyNotice) historyNotice = '较早的对话已超出当前模型上下文预算，可按需重新检索历史记录。';
      break;
    }
    const priorMemory = memoryId ? response.reads.find(item => item.id === memoryId) : undefined;
    if (priorMemory && priorMemory.text !== preference) break;
    const retrievalChanged = response.learningMemoryDigest && response.learningMemoryDigest !== learningMemoryDigest;
    const previousInputs = manifest.inputs;
    const assessmentSlots = previousInputs.filter((i): i is TurnSlotInput => i.kind === 'slot' && ports.isAssessmentSlot(i.slotType));
    const retentionSlots = previousInputs.filter((i): i is TurnSlotInput => i.kind === 'slot' && ports.isRetentionSlot(i.slotType));
    const external = await ports.savedExternalWitnesses(reply);
    if (response.workspaceBasis?.length || assessmentSlots.length || retentionSlots.length || external.length) {
      if (!submission.workspaceRevision || previous.workspaceRevision !== submission.workspaceRevision) {
        historyNotice = '工作区授权已变更，本轮省略了使用旧授权的对话。';
        break;
      }
      const witnesses: TWitness[] = [...(response.workspaceBasis ?? []), ...external];
      await retainSlots(assessmentSlots, ports.readAssessmentBasis, ports.trackAssessment);
      await retainSlots(retentionSlots, ports.readRetentionBasis, ports.trackRetention);
      try {
        await ports.confirmExternalSend(witnesses);
      } catch {
        historyNotice = '选源或接收人授权已变化，本轮省略了旧回复。';
        break;
      }
      retain.push(() => witnesses.forEach(ports.trackExternal));
      if (!retrievalChanged) for (const witness of witnesses) {
        const normalized =
          'image' in witness && (witness as { image?: unknown }).image === true
            ? ({ ...witness, writeBasis: true as const } as TWitness)
            : witness;
        const key = ports.proofKey(normalized),
          newer = priorBasis.get(key);
        if (!newer || (normalized.jitBasis && !newer.jitBasis) || (normalized.writeBasis && !newer.writeBasis)) {
          priorBasis.set(key, { ...newer, ...normalized });
        }
      }
    }
    // readReply already revalidated the complete teaching manifest. A retrieval change below
    // bars replaying old text, but does not revoke these same-focus, local control signals.
    const sameFocus = !hintFocus || !previous.currentObject || hintFocus === previous.currentObject.basisDigest;
    if (hintOpen && sameFocus && response.action === 'companion_reply') {
      if (!probeHistory.focusId && previous.currentObject?.id) probeHistory.focusId = previous.currentObject.id;
      if (count === 0) {
        const refs = response.workspaceBasis?.filter(w => w.type === 'activity.workbookAttempt' || w.type === 'content.asset');
        if (!probeHistory.focusId && refs?.length === 1) probeHistory.focusId = refs[0]!.id;
        if (response.epistemicProbe) {
          probeHistory.parentProbe = true;
          if (!retrievalChanged) probeHistory.parentProbeInContext = true;
        }
        if (response.repliedAtMs !== undefined) {
          probeHistory.parentReplyAtMs = response.repliedAtMs;
          probeHistory.parentLength = response.message.trim().length;
        }
      }
      if (response.epistemicOutcome && probeHistory.outcomes.length < 12)
        probeHistory.outcomes.push(response.epistemicOutcome);
    }
    if (retrievalChanged) {
      // Do not put prior memory or workspace text back in the prompt when retrieval changed.
      if (sameFocus && (response.epistemicOutcome || (count === 0 && (probeHistory.parentProbe || probeHistory.parentReplyAtMs))))
        retain.push(() => ports.trackFeedback(prior.ref.id, reply));
      historyNotice = '记忆范围或依据已变更，本轮从当前学习记录继续。';
      break;
    }
    if (!coveredReplies.has(reply.id)) retain.push(() => ports.trackFeedback(prior.ref.id, reply));
    for (const input of previousInputs) {
      if (input.kind === 'slot' && input.slotType === slotType && input.mode === 'following') coveredReplies.add(input.derivationId);
    }
    const request: CompanionMessage = { role: 'user', content: previous.answer };
    // A follow-up need not reattach the object. Buffer unattached turns until an earlier focus confirms or resets them.
    if (hintOpen) {
      const priorFocus = previous.currentObject?.basisDigest;
      if (!priorFocus) pendingHint.unshift(request);
      else if (!hintFocus || priorFocus === hintFocus) {
        hintFocus = priorFocus;
        hintHistory.unshift(request, ...pendingHint);
        pendingHint.length = 0;
      } else {
        pendingHint.length = 0;
        hintOpen = false;
      }
    }
    messages.unshift(request, { role: 'assistant', content: response.message });
    previousId = previous.parentId;
  }
  closeHintChain();
  return { messages, historyNotice, retain, priorBasis, hintHistory, probeHistory };
}
