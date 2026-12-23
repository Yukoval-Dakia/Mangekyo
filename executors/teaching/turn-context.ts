import type { FirstTurnJitSlots } from './first-turn-jit.ts';
import { createHash } from 'node:crypto';
import { computeContextBudget, estimateTokens } from '@mangekyo/executor-agent-platform';
import { providerEndpoint, TeachingError } from '@mangekyo/executor-llm-transport';
import { mcpRevision, resolveMcpGrants, sameRoute } from '@mangekyo/executor-llm-transport/consent';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { evaluateCrisisSupport } from './crisis-support.ts';
import type { CompanionMessage, TeachingDependencies, TeachingModelStep, TeachingProgress } from './index.ts';
import {
  computeSessionCompactionAuthFingerprint,
  type SessionCompactionPrewarmer,
} from './session-compaction-cache.ts';
import type { TeachingFeedback } from './session-feedback.ts';
import { learningToolError } from './tool-error.ts';
import { ChangedEvidence, WorkspaceAccessClosed } from './turn-errors.ts';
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
  const local = (p.learningV1 && step.provider === 'tool:run_sandbox') || step.provider.startsWith('turn:');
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
  feedback: Pick<TeachingFeedback, 'action' | 'completion'> & { writes?: readonly unknown[]; carePause?: unknown },
  sourceCount: number,
): string | undefined {
  if (feedback.action !== 'companion_reply' || feedback.completion === 'receipts_only' || feedback.carePause) return undefined;
  return feedback.writes?.length
    ? '本轮完成伴学回复并保存工作区变更。'
    : sourceCount > 0
      ? '本轮依据已授权的学习记录给出伴学回复。'
      : '本轮完成一次伴学回复。';
}

export function composeCompanionMaterial(p: {
  attachment?: { title: string; text: string } | undefined;
}): string | undefined {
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

const COMPANION_MEMO_TITLE = '本人保存的同伴备忘';

export type SessionCompactionCheckpoint = Readonly<{
  summary: string;
  compactedThroughTurnId: string;
  strategy: 'llm' | 'deterministic';
  authFingerprint: string;
}>;

export type CompanionTurnSlice = Readonly<{
  turnId: string;
  tokens: number;
  messages: readonly [CompanionMessage, CompanionMessage];
}>;

export type NextTurnSessionCompactionPlan = Readonly<{
  overflowMessages: readonly CompanionMessage[];
  compactedThroughTurnId: string;
  maxSummaryTokens: number;
  priorCompaction?: SessionCompactionCheckpoint;
}>;

export function sessionCompactionAuthFingerprint(params: {
  readonly learnerScope?: string | undefined;
  readonly submission: Pick<GuardableTurn, 'caseId' | 'workspaceRevision' | 'mcpRevision' | 'accountRevision'>;
  readonly settings: ProviderSettings;
  readonly grants: readonly McpGrant[];
  readonly learningMemoryDigest?: string | undefined;
  readonly memoryId?: string | undefined;
  readonly preference?: string | undefined;
}): string {
  const { learnerScope, submission, settings, grants, learningMemoryDigest, memoryId, preference } = params;
  const activeProfile = settings.providers.find(p => p.id === settings.activeProviderId);
  return computeSessionCompactionAuthFingerprint({
    learnerScope,
    caseId: submission.caseId,
    workspaceRevision: submission.workspaceRevision,
    mcpRevision: submission.mcpRevision,
    mcpGrants: grants,
    learningMemoryDigest,
    memoryId,
    preference,
    provider: {
      activeProviderId: settings.activeProviderId,
      protocol: settings.protocol,
      baseUrl: settings.baseUrl,
      model: settings.model,
      reasoningEffort: settings.reasoningEffort,
      accountRevision: submission.accountRevision ?? activeProfile?.credentialRevision,
    },
  });
}

export function planNextTurnSessionCompaction(params: {
  readonly inBudgetTurns: readonly CompanionTurnSlice[];
  readonly currentTurn: CompanionTurnSlice;
  readonly capabilities?: ProviderSettings['capabilities'];
  readonly priorCompaction?: SessionCompactionCheckpoint | undefined;
}): NextTurnSessionCompactionPlan | null {
  const budget = computeContextBudget(params.capabilities);
  const prewarmThreshold = Math.floor(budget.historyTokenBudget * 0.75);
  const turns = [...params.inBudgetTurns, params.currentTurn];
  const totalTokens = turns.reduce((sum, t) => sum + t.tokens, 0);
  if (totalTokens < prewarmThreshold || turns.length < 2) return null;
  const keepBudget = totalTokens > budget.historyTokenBudget ? budget.historyTokenBudget : prewarmThreshold;
  let keptTokens = 0;
  let keptCount = 0;
  let splitIdx = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    if (keptCount > 0 && keptTokens + turn.tokens > keepBudget) {
      splitIdx = i;
      break;
    }
    keptTokens += turn.tokens;
    keptCount += 1;
  }
  if (splitIdx < 0) return null;
  const overflowMessages = turns.slice(0, splitIdx + 1).flatMap(t => [...t.messages]);
  if (!overflowMessages.length) return null;
  const maxSummaryTokens = Math.min(1_500, Math.max(256, Math.floor(budget.historyTokenBudget * 0.15)));
  return {
    overflowMessages,
    compactedThroughTurnId: turns[splitIdx]!.turnId,
    maxSummaryTokens,
    ...(params.priorCompaction ? { priorCompaction: params.priorCompaction } : {}),
  };
}

export function assembleCompanionFeedback<TResult extends Record<string, unknown>, TWrite, TWitness extends TurnWorkspaceWitness>(p: {
  result: TResult;
  generated?: { message: string; steps: string[]; handout?: { readonly blocks: readonly unknown[] } } | undefined;
  publishedFormalArtifact: boolean;
  attachment?: { id: string; title: string; text: string } | undefined;
  historyNotice: string;
  learningMemoryDigest?: string | undefined;
  expandedMemoryDigest?: string | undefined;
  contextCompaction?: SessionCompactionCheckpoint | undefined;
  writes: TWrite[];
  memoryManagement: boolean;
  workspaceBasis?: TWitness[] | undefined;
  workspaceReads: readonly { id: string; title: string; text: string }[];
  jitAnchor?: FirstTurnJitSlots['anchor'];
  jitBridge?: FirstTurnJitSlots['bridge'];
  preference?: string | undefined;
  memoryId?: string | undefined;
  settings: Pick<ProviderSettings, 'model' | 'reasoningEffort'>;
}) {
  const anchor = p.jitAnchor?.version, mistake = p.jitBridge?.oldMistake;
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
    ...(p.contextCompaction ? { contextCompaction: p.contextCompaction } : {}),
    ...(p.writes.length ? { writes: p.writes } : {}),
    ...(p.memoryManagement ? { memoryManagement: true as const } : {}),
    ...(p.workspaceBasis?.length ? { workspaceBasis: p.workspaceBasis } : {}),
    evidenceIds: [] as string[],
    reads: [
      ...p.workspaceReads,
      ...(anchor && !p.jitAnchor?.noteRead ? [{ id: anchor.ref, title: '首轮版本锚点', text: anchor.text }] : []),
      ...(mistake ? [{ id: mistake.ref, title: '首轮同版旧错答', text: mistake.text }] : []),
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
    prewarmer,
    learnerScope,
  }: {
    submission: TTurn;
    deriver: string;
    methodName: string;
    learningToolsMethod: string;
    prewarmer?: SessionCompactionPrewarmer | undefined;
    learnerScope?: string | undefined;
  },
  ports: {
    loadPriorTurn: (id: string) => Promise<{ data: TTurn; teaching: boolean }>;
    requiresAccountConfirmation: (turn: TTurn) => boolean;
    resolveTask: (caseId: string, prepare: boolean) => TTask;
    checkAttachmentCurrent: (origin: TTurn) => Promise<boolean>;
    loadSettings: (task: TTask) => Promise<ProviderSettings>;
    workspaceRouteRevision: (settings: ProviderSettings) => Promise<string | undefined>;
  },
) {
  const invalidateSession = () => prewarmer?.invalidate(submission.sessionId, learnerScope);
  try {
    const original = submission.parentId
      ? await ports.loadPriorTurn(submission.sessionId)
      : { data: submission, teaching: true };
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
    const checkTurnAccount = submission.accountRevision
      ? async () => sameRoute(submission, await ports.loadSettings(task))
      : undefined;
    const checkWorkspaceRoute = async (current = settings) => {
      const revision = await ports.workspaceRouteRevision(current);
      if (revision === submission.workspaceRevision) return;
      invalidateSession();
      if (!revision) throw new WorkspaceAccessClosed();
      throw new ChangedEvidence();
    };
    if (submission.workspaceRevision) await checkWorkspaceRoute();
    const authorizeWorkspace = async () => {
      const current = await ports.loadSettings(task);
      if (!submission.workspaceRevision || !sameRoute(submission, current) || current.apiKey !== settings.apiKey) {
        invalidateSession();
        throw new ChangedEvidence();
      }
      await checkWorkspaceRoute(current);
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
  } catch (err) {
    invalidateSession();
    throw err;
  }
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

export type HistoryReply<TWitness extends TurnWorkspaceWitness> = TurnTrackedReply<TWitness> & {
  value: {
    action: string;
    message: string;
    memoryManagement?: true;
    carePause?: unknown;
    learningMemoryDigest?: string;
    contextCompaction?: SessionCompactionCheckpoint;
    workspaceBasis?: readonly TWitness[];
    reads: readonly { id: string; title?: string; text: string }[];
  };
};

function validSessionCompaction(
  value: unknown,
  expectedAuthFingerprint: string,
): SessionCompactionCheckpoint | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  if (
    typeof v.summary === 'string' && v.summary.trim().length > 0 &&
    typeof v.compactedThroughTurnId === 'string' && v.compactedThroughTurnId.trim().length > 0 &&
    (v.strategy === 'llm' || v.strategy === 'deterministic') &&
    typeof v.authFingerprint === 'string' && v.authFingerprint === expectedAuthFingerprint
  ) {
    return {
      summary: v.summary.trim(),
      compactedThroughTurnId: v.compactedThroughTurnId,
      strategy: v.strategy,
      authFingerprint: v.authFingerprint,
    };
  }
  return undefined;
}

export type WalkCompanionHistoryResult<TWitness extends TurnWorkspaceWitness> = {
  messages: CompanionMessage[];
  historyNotice: string;
  retain: (() => void)[];
  priorBasis: Map<string, TWitness>;
  focusId: string | undefined;
  overflowMessages: CompanionMessage[];
  overflowThroughTurnId?: string;
  priorCompaction?: SessionCompactionCheckpoint;
  reusedCompaction?: SessionCompactionCheckpoint;
  historyTokens: number;
  inBudgetTurns: CompanionTurnSlice[];
  cutOccurred: boolean;
  sawCarePause: boolean;
  authFingerprint: string;
  prewarmedHit?: boolean;
};

export async function walkCompanionHistory<
  TTurn extends GuardableTurn,
  TWitness extends TurnWorkspaceWitness,
  TAssessment,
  TRetention,
  TReply extends HistoryReply<TWitness>,
>(
  params: {
    learnerScope?: string | undefined;
    submission: TTurn;
    settings: ProviderSettings;
    grants: readonly McpGrant[];
    preference?: string | undefined;
    memoryId?: string | undefined;
    learningMemoryDigest?: string | undefined;
    slotType: string;
    prewarmer?: SessionCompactionPrewarmer | undefined;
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
): Promise<WalkCompanionHistoryResult<TWitness>> {
  const {
    learnerScope, submission, settings, grants, preference, memoryId, learningMemoryDigest, slotType, prewarmer,
  } = params;
  const authFingerprint = sessionCompactionAuthFingerprint({
    learnerScope, submission, settings, grants, learningMemoryDigest, memoryId, preference,
  });
  const invalidate = () => prewarmer?.invalidate(submission.sessionId, learnerScope);
  let focusId: string | undefined;
  let historyNotice = '',
    previousId = submission.parentId,
    historyTokens = 0;
  let inOverflow = false,
    cutOccurred = false,
    sawCarePause = false,
    reachedCandidateCheckpoint = false;
  let candidateCompaction: SessionCompactionCheckpoint | undefined;
  let overflowThroughTurnId: string | undefined;
  const priorBasis = new Map<string, TWitness>(),
    retain: (() => void)[] = [],
    messages: CompanionMessage[] = [],
    inBudgetTurns: CompanionTurnSlice[] = [],
    allOverflowMessages: CompanionMessage[] = [],
    deltaOverflowMessages: CompanionMessage[] = [];
  const coveredReplies = new Set<string>(),
    seenTurns = new Set<string>(),
    inBudgetTurnIds = new Set<string>();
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

  try {
    for (let count = 0; previousId && !seenTurns.has(previousId); count++) {
      seenTurns.add(previousId);
      const prior = await ports.readPriorTurn(previousId);
      if (!prior) {
        historyNotice = '旧回复的依据已变更，本轮从当前消息继续。';
        cutOccurred = true;
        break;
      }
      const previous = prior.data,
        priorRetainIndex = retain.length;
      const stopWithCut = (notice?: string) => {
        if (notice) historyNotice = notice;
        cutOccurred = true;
        if (inOverflow) retain.splice(priorRetainIndex);
      };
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
        stopWithCut('工作区授权已变更，本轮省略了使用旧授权的对话。');
        break;
      }
      if (
        previous.mcpGrants?.length &&
        (!previous.mcpRevision ||
          previous.mcpRevision !== submission.mcpRevision ||
          JSON.stringify(previous.mcpGrants) !== JSON.stringify(grants))
      ) {
        stopWithCut('本轮的工具授权已变化，旧工具回复已省略。');
        break;
      }
      const reply = await ports.readReply(previousId, previous);
      if (!reply) {
        stopWithCut('旧回复的依据已变更，本轮从当前消息继续。');
        break;
      }
      const { value: response, manifest } = reply;
      if (response.carePause || evaluateCrisisSupport(previous.answer)) {
        retain.splice(priorRetainIndex);
        sawCarePause = true;
        if (inOverflow) {
          cutOccurred = true;
          break;
        }
        previousId = previous.parentId;
        continue;
      }
      if (response.memoryManagement) {
        stopWithCut('记忆管理已结束，本轮使用当前获准的记忆。');
        break;
      }
      if (response.action === 'memory_claim') {
        previousId = previous.parentId;
        continue;
      }
      const turnTokens = estimateTokens(previous.answer) + estimateTokens(response.message) + 12;
      const enteringOverflow =
        !inOverflow &&
        messages.length > 0 &&
        historyTokens + turnTokens > ctxBudget.historyTokenBudget;
      if (enteringOverflow) {
        if (sawCarePause) {
          retain.splice(priorRetainIndex);
          cutOccurred = true;
          break;
        }
        inOverflow = true;
      }
      if (!inOverflow) historyTokens += turnTokens;

      const priorMemoChanged = response.reads.some(item => {
        if (item.title === COMPANION_MEMO_TITLE) {
          return !memoryId || item.id !== memoryId || item.text !== preference;
        }
        return Boolean(memoryId && item.id === memoryId && item.text !== preference);
      });
      if (priorMemoChanged) {
        stopWithCut();
        break;
      }
      const retrievalChanged = response.learningMemoryDigest && response.learningMemoryDigest !== learningMemoryDigest;
      const previousInputs = manifest.inputs;
      const assessmentSlots = previousInputs.filter(
        (i): i is TurnSlotInput => i.kind === 'slot' && ports.isAssessmentSlot(i.slotType),
      );
      const retentionSlots = previousInputs.filter(
        (i): i is TurnSlotInput => i.kind === 'slot' && ports.isRetentionSlot(i.slotType),
      );
      const external = await ports.savedExternalWitnesses(reply);
      if (response.workspaceBasis?.length || assessmentSlots.length || retentionSlots.length || external.length) {
        if (!submission.workspaceRevision || previous.workspaceRevision !== submission.workspaceRevision) {
          stopWithCut('工作区授权已变更，本轮省略了使用旧授权的对话。');
          break;
        }
        const witnesses: TWitness[] = [...(response.workspaceBasis ?? []), ...external];
        await retainSlots(assessmentSlots, ports.readAssessmentBasis, ports.trackAssessment);
        await retainSlots(retentionSlots, ports.readRetentionBasis, ports.trackRetention);
        try {
          await ports.confirmExternalSend(witnesses);
        } catch {
          stopWithCut('选源或接收人授权已变化，本轮省略了旧回复。');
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
      if (retrievalChanged) {
        stopWithCut('记忆范围或依据已变更，本轮从当前学习记录继续。');
        break;
      }
      if (!coveredReplies.has(reply.id)) retain.push(() => ports.trackFeedback(prior.ref.id, reply));
      for (const input of previousInputs) {
        if (input.kind === 'slot' && input.slotType === slotType && input.mode === 'following') {
          coveredReplies.add(input.derivationId);
        }
      }
      const request: CompanionMessage = { role: 'user', content: previous.answer };
      const assistantMsg: CompanionMessage = { role: 'assistant', content: response.message };
      if (!inOverflow) {
        if (!candidateCompaction && !sawCarePause) {
          candidateCompaction = validSessionCompaction(response.contextCompaction, authFingerprint);
        }
        inBudgetTurnIds.add(previousId);
        if (count === 0 && response.action === 'companion_reply') {
          const refs = response.workspaceBasis?.filter(
            w => w.type === 'activity.workbookAttempt' || w.type === 'content.asset',
          );
          focusId = previous.currentObject?.id ?? (refs?.length === 1 ? refs[0]!.id : undefined);
        }
        inBudgetTurns.unshift({ turnId: previousId, tokens: turnTokens, messages: [request, assistantMsg] });
        messages.unshift(request, assistantMsg);
      } else {
        if (!overflowThroughTurnId) overflowThroughTurnId = previousId;
        allOverflowMessages.unshift(request, assistantMsg);
        if (candidateCompaction && previousId === candidateCompaction.compactedThroughTurnId) {
          reachedCandidateCheckpoint = true;
        } else if (!reachedCandidateCheckpoint) {
          deltaOverflowMessages.unshift(request, assistantMsg);
        }
        if (!candidateCompaction && !sawCarePause) {
          candidateCompaction = validSessionCompaction(response.contextCompaction, authFingerprint);
        }
      }
      previousId = previous.parentId;
    }

    if (cutOccurred || sawCarePause) {
      invalidate();
    } else {
      prewarmer?.pruneMismatchedAuth(submission.sessionId, authFingerprint, learnerScope);
    }

    const baseMeta = {
      historyTokens,
      inBudgetTurns,
      cutOccurred,
      sawCarePause,
      authFingerprint,
    };

    if (!inOverflow) {
      return {
        messages,
        historyNotice,
        retain,
        priorBasis,
        focusId,
        overflowMessages: [] as CompanionMessage[],
        ...baseMeta,
      };
    }
    const checkpointValid = Boolean(
      candidateCompaction &&
      candidateCompaction.authFingerprint === authFingerprint &&
      reachedCandidateCheckpoint &&
      !cutOccurred &&
      !sawCarePause &&
      !inBudgetTurnIds.has(candidateCompaction.compactedThroughTurnId),
    );
    if (checkpointValid && candidateCompaction) {
      if (!historyNotice) historyNotice = '较早的对话已压缩为上下文摘要，可按需重新检索历史记录。';
      if (deltaOverflowMessages.length === 0) {
        return {
          messages,
          historyNotice,
          retain,
          priorBasis,
          focusId,
          overflowMessages: [] as CompanionMessage[],
          reusedCompaction: candidateCompaction,
          priorCompaction: candidateCompaction,
          ...baseMeta,
        };
      }
      if (prewarmer && submission.parentId && overflowThroughTurnId) {
        const prewarmed = await prewarmer.take({
          learnerScope,
          sessionId: submission.sessionId,
          anchorTurnId: submission.parentId,
          authFingerprint,
          compactedThroughTurnId: overflowThroughTurnId,
          priorCompactedThroughTurnId: candidateCompaction.compactedThroughTurnId,
          overflowMessages: deltaOverflowMessages,
        });
        if (prewarmed) {
          return {
            messages,
            historyNotice,
            retain,
            priorBasis,
            focusId,
            overflowMessages: [] as CompanionMessage[],
            reusedCompaction: prewarmed,
            priorCompaction: candidateCompaction,
            prewarmedHit: true,
            ...baseMeta,
          };
        }
      }
      return {
        messages,
        historyNotice,
        retain,
        priorBasis,
        focusId,
        overflowMessages: deltaOverflowMessages,
        ...(overflowThroughTurnId ? { overflowThroughTurnId } : {}),
        priorCompaction: candidateCompaction,
        ...baseMeta,
      };
    }
    if (
      prewarmer &&
      !cutOccurred &&
      !sawCarePause &&
      allOverflowMessages.length > 0 &&
      overflowThroughTurnId &&
      submission.parentId
    ) {
      const prewarmed = await prewarmer.take({
        learnerScope,
        sessionId: submission.sessionId,
        anchorTurnId: submission.parentId,
        authFingerprint,
        compactedThroughTurnId: overflowThroughTurnId,
        overflowMessages: allOverflowMessages,
      });
      if (prewarmed) {
        if (!historyNotice) historyNotice = '较早的对话已压缩为上下文摘要，可按需重新检索历史记录。';
        return {
          messages,
          historyNotice,
          retain,
          priorBasis,
          focusId,
          overflowMessages: [] as CompanionMessage[],
          reusedCompaction: prewarmed,
          prewarmedHit: true,
          ...baseMeta,
        };
      }
    }
    if (allOverflowMessages.length > 0 && !historyNotice) {
      historyNotice = '较早的对话已压缩为上下文摘要，可按需重新检索历史记录。';
    }
    return {
      messages,
      historyNotice,
      retain,
      priorBasis,
      focusId,
      overflowMessages: allOverflowMessages,
      ...(allOverflowMessages.length > 0 && overflowThroughTurnId ? { overflowThroughTurnId } : {}),
      ...baseMeta,
    };
  } catch (err) {
    invalidate();
    throw err;
  }
}
