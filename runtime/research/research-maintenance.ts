import { randomUUID } from 'node:crypto';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { compressChapterEmergencyCard, runRetroactiveReinterpretation } from '../../executors/teaching/skills/living-mine-skill.ts';
import { proposeKnowledgeMaintenanceWithAgent } from '../../executors/teaching/skills/maintenance-skill.ts';
import { gardenQuestionMetadataWithModel } from '../../executors/teaching/skills/question-meta-garden-skill.ts';
import { verifyAuthoredQuestionDraft } from '../../executors/teaching/skills/question-verifier-skill.ts';
import { authorTextbookWithModel } from '../../executors/teaching/skills/textbook-author-skill.ts';
import {
  commandId, createAuthorizedFactReader, factId, isFactNotFound, listFactIds, readLatestCompletedEffect, stableId,
  type CommandHooks, type Db, type FactId, type FactSnapshot, type Json, type JsonObject, type LearnerId,
  type ReadTransaction, type SlotRef,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { EffectIdentityMismatch, expireResearchAnalysis, readActiveEffectStatus, recordCompletedEffect, runEffect } from '../../kernel/src/work/effects.ts';
import { turnAllowsBackgroundUnderstanding } from '../../modules/activity/values.ts';
import { workbookAttemptType } from '../../modules/activity/workbook-values.ts';
import { researchPurpose } from '../../modules/companion/research.ts';
import { checkQuestionTeachingSources, parseAsset, questionPrompt, questionSolutionFields } from '../../modules/content/asset.ts';
import { parseKnowledgeEdge, verifyKnowledgeEdge } from '../../modules/content/knowledge-edge.ts';
import { buildAuthoredQuestionCommands } from '../../modules/content/question-authoring.ts';
import { parseQuestionMetaDraft, questionMetaDraftId, questionVerificationKey, questionVerificationType, readQuestionState } from '../../modules/content/question-state.ts';
import { buildAuthoredTextbookCommands, buildCompanionTextbookRevisionProposal, type AuthoringWitnessInput } from '../../modules/content/textbook-authoring.ts';
import { textbookPageFrom, textbookPageType } from '../../modules/content/textbook-page.ts';
import { buildConceptAuthoringContext } from '../../modules/learner/authoring-context.ts';
import { goalType, studyGoal } from '../../modules/plan/goal-values.ts';
import {
  buildMaintenanceContext, chooseTextbookMaintenanceTarget, DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS,
  DEFAULT_MAINTENANCE_MIN_INTERVAL_MS, extractMaintenanceInputFromFlow, isMaintenanceCircuitOpen,
  planMaintenanceActions, textbookMaintenanceTopics,
  type MaintenanceConceptUse, type MaintenanceEventTrigger, type TextbookMaintenanceTarget,
} from '../../modules/plan/maintenance-policy.ts';
import { buildQuestionMetaGardeningProposal, selectQuestionsForMetaGardening, type QuestionGardeningCandidate } from '../../modules/plan/question-meta-gardening.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { confirmedEndpointCall, RequestError, resolveAuthorizedProvider, type EndpointFailure } from '../host-core/endpoint-kit.ts';
import { storageRead, studioHost } from '../host-core/identity.ts';
import { authoringWitnesses, loadAuthorizedRecordFlowSnapshot } from '../host-core/record-flow.ts';
import { applyFactWrites } from '../../kernel/src/commands/writes.ts';
import { lockLearner } from '../../kernel/src/db/learner.ts';
import { listMemoryHolds } from '../../modules/companion/memory-keypoints.ts';
import { createLearnerContextAssembler } from '../knowledge/learner-context.ts';
import { readCurrentQuestionVerification } from '../knowledge/iqdb-verification.ts';
import { currentResearchSettings, initialResearchSettings } from './research-sources.ts';
import type { LiftRecomputeResult } from './playbook-lift-runner.ts';

export const MAINTENANCE_LABEL = 'knowledge-maintenance-v1';
export const MAINTENANCE_CALL_LABEL = 'knowledge-maintenance-call-v1';

export const skipMaintenance = (reason: string, extra?: { readonly basisDigest?: string; readonly failureCodes?: readonly string[] }) => ({
  ran: false as const, reason, proposedEdges: 0, prepNoteId: null, proposedTextbookUpdates: 0,
  authoredTextbookPages: 0, authoredQuestions: 0, gardenedQuestionMeta: 0, compressedEmergencyCards: 0, reinterpretedAttempts: 0,
  ...(extra?.basisDigest ? { basisDigest: extra.basisDigest } : {}),
  ...(extra?.failureCodes?.length ? { failureCodes: extra.failureCodes } : {}),
});

export function classifyMaintenanceEventFromChanges(changes: readonly { readonly factType: string; readonly kind: string }[]): MaintenanceEventTrigger | null {
  let matched: MaintenanceEventTrigger | null = null;
  for (const change of changes) {
    if (change.kind === 'retract') continue;
    if (change.factType === goalType || change.factType === 'plan.goal') return 'goal_established';
    if (change.factType === 'capture.source' || change.factType === 'activity.textMaterial') matched ??= 'material_ingested';
    else if (change.factType === workbookAttemptType) matched ??= 'paper_submitted';
    else if (change.factType === 'activity.classroom' || change.factType === 'activity.classroomSession') matched ??= 'classroom_ended';
    else if (change.factType === 'plan.rule') matched ??= 'campaign_shifted';
  }
  return matched;
}

export type MaintenanceModelOutcome =
  | { outcome: 'ok'; value: Json }
  | { outcome: 'unavailable'; code: string; message: string }
  | { outcome: 'failed'; code: string; message: string };

/** Foreground teaching/class sessions occupy pending/ready/waiting work rows under teaching slots or activity derivers. */
export async function scanForegroundActive(tx: ReadTransaction): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM work WHERE learner_id=$1 AND state IN ('pending','ready','waiting')
       AND (slot_type IN ('activity.teachingFeedback','activity.studyFeedback') OR deriver LIKE 'activity/%') LIMIT 1`,
    [tx.learner],
  );
  return rows.length > 0;
}

/** Query all active sticky-protected fact ids for the current learner. */
export async function scanStickyFactIds(tx: ReadTransaction): Promise<Set<string>> {
  const { rows } = await tx.query<{ id: string }>(
    'SELECT id FROM facts WHERE learner_id=$1 AND sticky=TRUE AND retracted_rev IS NULL',
    [tx.learner],
  );
  return new Set(rows.map(row => row.id));
}

export type MaintenanceCompressionCandidate = {
  readonly candidateKey: string;
  readonly targetKind: 'chapter' | 'concept';
  readonly targetId: string;
  readonly targetTitle: string;
  readonly noteCount: number;
  readonly noteIds: readonly string[];
  readonly noteSummaries: readonly string[];
  readonly recommendedArtifact: 'emergency_card' | 'decision_tree';
  readonly hasUserAuthoredPage: boolean;
  readonly sticky: boolean;
};

type FlowSnapshotFact = {
  readonly ref: { readonly id: string; readonly rev: number };
  readonly type: string;
  readonly value: unknown;
  readonly purpose: readonly string[];
  readonly sticky?: boolean;
};

/** Gather compression candidates from an authorized flow snapshot with real sticky fact ids. */
export function gatherCompressionCandidates(
  snapshots: ReadonlyMap<string, FlowSnapshotFact>,
  purpose: string,
  stickyIds: ReadonlySet<string> = new Set(),
  minNotes = 3,
): MaintenanceCompressionCandidate[] {
  const notesByTarget = new Map<string, {
    targetKind: 'chapter' | 'concept';
    targetId: string;
    notes: { id: string; summary: string; sticky: boolean }[];
  }>();
  for (const fact of snapshots.values()) {
    if (fact.type !== 'activity.organizerNote' || (!fact.purpose.includes(purpose) && !fact.purpose.includes('all'))) continue;
    const data = fact.value as Record<string, unknown>;
    const source = data.source as { id?: string } | null | undefined;
    if (!source?.id) continue;
    const target = snapshots.get(source.id);
    const targetKind: 'chapter' | 'concept' = target?.type === 'content.textbookPage' ? 'chapter' : 'concept';
    const key = `${targetKind}:${source.id}`;
    let group = notesByTarget.get(key);
    if (!group) notesByTarget.set(key, group = { targetKind, targetId: source.id, notes: [] });
    group.notes.push({
      id: fact.ref.id,
      summary: String(data.markdown ?? data.title ?? fact.ref.id).slice(0, 240),
      sticky: stickyIds.has(fact.ref.id) || fact.sticky === true,
    });
  }
  const candidates: MaintenanceCompressionCandidate[] = [];
  for (const [candidateKey, group] of notesByTarget) {
    if (group.notes.length < minNotes) continue;
    const sorted = [...group.notes].sort((l, r) => (l.id < r.id ? -1 : l.id > r.id ? 1 : 0));
    const target = snapshots.get(group.targetId);
    const targetData = (target?.value ?? {}) as Record<string, unknown>;
    const tags = Array.isArray(targetData.tags) ? targetData.tags : [];
    const hasUserAuthoredPage =
      group.targetKind === 'chapter' &&
      target?.type === 'content.textbookPage' &&
      !tags.includes('studio:companion-generated');
    candidates.push({
      candidateKey,
      targetKind: group.targetKind,
      targetId: group.targetId,
      targetTitle: String(targetData.title ?? group.targetId),
      noteCount: sorted.length,
      noteIds: sorted.map(note => note.id),
      noteSummaries: sorted.map(note => note.summary),
      recommendedArtifact: group.targetKind === 'concept' && sorted.length >= 5 ? 'decision_tree' : 'emergency_card',
      hasUserAuthoredPage: hasUserAuthoredPage === true,
      sticky: stickyIds.has(group.targetId) || target?.sticky === true || sorted.some(note => note.sticky),
    });
  }
  candidates.sort((l, r) => r.noteCount - l.noteCount || (l.candidateKey < r.candidateKey ? -1 : 1));
  return candidates;
}

export type ReinterpretationEvidence = {
  readonly pattern: { readonly id: string; readonly label: string; readonly errorStage: string; readonly errorStageLabel: string };
  readonly attempts: readonly {
    readonly attemptId: string;
    readonly questionId?: string;
    readonly verdict?: string;
    readonly errorStage?: string;
    readonly sticky?: boolean;
    readonly lockedStickySlots?: readonly string[];
  }[];
};

export function gatherReinterpretationEvidence(
  snapshots: ReadonlyMap<string, FlowSnapshotFact>,
  purpose: string,
  stickyIds: ReadonlySet<string> = new Set(),
  minAttempts = 3,
): ReinterpretationEvidence | null {
  const byStage = new Map<string, { attemptId: string; questionId?: string; verdict?: string; errorStage?: string }[]>();
  for (const fact of snapshots.values()) {
    if (fact.type !== 'activity.workbookAttempt' || (!fact.purpose.includes(purpose) && !fact.purpose.includes('all'))) continue;
    if (stickyIds.has(fact.ref.id) || fact.sticky === true) continue;
    const data = fact.value as Record<string, unknown>;
    const rawFeedback = data.feedback;
    const feedbackItems = Array.isArray(rawFeedback)
      ? rawFeedback as Record<string, unknown>[]
      : rawFeedback && typeof rawFeedback === 'object'
        ? [rawFeedback as Record<string, unknown>]
        : [];
    const wrong = feedbackItems.find(item => item?.result === 'incorrect');
    if (!wrong) continue;
    const stage = typeof wrong.errorStage === 'string' && wrong.errorStage.trim() ? wrong.errorStage : 'unknown';
    let list = byStage.get(stage);
    if (!list) byStage.set(stage, list = []);
    if (list.length >= 12) continue;
    const paper = data.paper as Record<string, unknown> | undefined;
    const firstQuestion = Array.isArray(paper?.questions) ? paper.questions[0] as Record<string, unknown> | undefined : undefined;
    list.push({
      attemptId: fact.ref.id,
      ...(typeof firstQuestion?.sourceQuestionRef === 'object' &&
        firstQuestion.sourceQuestionRef !== null &&
        typeof (firstQuestion.sourceQuestionRef as { id?: unknown }).id === 'string'
        ? { questionId: (firstQuestion.sourceQuestionRef as { id: string }).id }
        : {}),
      verdict: 'incorrect',
      errorStage: stage,
    });
  }
  const [stage, attempts] = [...byStage.entries()]
    .filter(([, list]) => list.length >= minAttempts)
    .sort((l, r) => r[1].length - l[1].length || (l[0] < r[0] ? -1 : 1))[0] ?? [];
  if (!stage || !attempts) return null;
  return {
    pattern: { id: `error-stage:${stage}`, label: `高频错因阶段：${stage}`, errorStage: stage, errorStageLabel: stage },
    attempts: attempts.map(attempt => ({ ...attempt, errorStage: stage })),
  };
}

export function compressionCandidateAllowed(candidate: MaintenanceCompressionCandidate): boolean {
  return !candidate.sticky && !candidate.hasUserAuthoredPage;
}

export type LivingMineMaintenanceAddons = {
  readonly compressedEmergencyCards: number;
  readonly reinterpretedAttempts: number;
  readonly liveOverlayProposals: readonly Record<string, unknown>[];
};

type CompressLike = (
  input: MaintenanceCompressionCandidate,
  options: { readonly requestId: string },
) => Promise<{ readonly draft: unknown; readonly undo_token?: string; readonly usage?: unknown }>;

type ReinterpretLike = (
  input: ReinterpretationEvidence,
  options: { readonly requestId: string },
) => Promise<{
  readonly proposals: readonly {
    readonly targetLayer: string;
    readonly mutatesFrozenAttempt: boolean;
    readonly preservesSticky: boolean;
  }[];
}>;

type PricedInvoke = (
  step: string,
  input: Json,
  invoke: (providerEffectId: string) => Promise<Json>,
) => Promise<{ readonly outcome: string; readonly value?: Json } | undefined>;

export async function runLivingMineMaintenanceAddons(input: {
  readonly snapshots: ReadonlyMap<string, FlowSnapshotFact>;
  readonly stickyIds: ReadonlySet<string>;
  readonly purpose: string;
  readonly teachingIds: ReadonlySet<string>;
  readonly witnesses: (ids: Iterable<string>) => readonly AuthoringWitnessInput[];
  readonly executeCommand: (key: string, type: string, commandInput: Json) => Promise<{ readonly state: string }>;
  readonly modelCall: PricedInvoke;
  readonly compress?: CompressLike | undefined;
  readonly reinterpret?: ReinterpretLike | undefined;
  readonly nowMs: number;
  readonly compressionPurpose: 'storage' | 'teaching';
  readonly buildCommands: (options: {
    readonly requestId: string;
    readonly context: Parameters<typeof buildAuthoredTextbookCommands>[0]['context'];
    readonly draft: Parameters<typeof buildAuthoredTextbookCommands>[0]['draft'];
    readonly purpose: 'storage' | 'teaching';
  }) => Promise<{ readonly commands: readonly { readonly key: string; readonly type: string; readonly input: Json }[] }>;
}): Promise<LivingMineMaintenanceAddons> {
  let compressedEmergencyCards = 0;
  let reinterpretedAttempts = 0;
  const liveOverlayProposals: Record<string, unknown>[] = [];
  const candidates = gatherCompressionCandidates(input.snapshots, input.purpose, input.stickyIds)
    .filter(compressionCandidateAllowed)
    .slice(0, 1);
  if (input.compress) {
    for (const candidate of candidates) {
      try {
        const key = stableId('knowledge-maintenance-compress', candidate.candidateKey, ...candidate.noteIds);
        const effect = await input.modelCall(
          `compress:${key}`,
          { candidate: candidate.candidateKey },
          providerEffectId => input.compress!(candidate, { requestId: providerEffectId }) as Promise<Json>,
        );
        if (effect?.outcome !== 'ok') continue;
        const card = effect.value as { draft: Parameters<typeof buildAuthoredTextbookCommands>[0]['draft'] };
        const witnesses = input.witnesses([...candidate.noteIds, candidate.targetId]);
        if (!witnesses.length) continue;
        const built = await input.buildCommands({
          requestId: key,
          context: {
            hasSufficientBasis: true,
            topic: candidate.targetTitle,
            witnesses,
            ...(candidate.targetKind === 'concept' ? { conceptId: candidate.targetId } : {}),
          },
          draft: card.draft,
          purpose: input.compressionPurpose,
        });
        for (const cmd of built.commands) {
          const result = await input.executeCommand(stableId(key, cmd.key), cmd.type, cmd.input);
          if (cmd.type === 'content.createTextbookPage' && result.state === 'done') compressedEmergencyCards += 1;
        }
      } catch {
        /* Single-card compression failure skips safely: companion pages are append-only drafts. */
      }
    }
  }
  const evidence = gatherReinterpretationEvidence(input.snapshots, input.purpose, input.stickyIds);
  if (evidence && input.reinterpret) {
    try {
      const key = stableId('knowledge-maintenance-reinterpret', evidence.pattern.id, ...evidence.attempts.map(a => a.attemptId).sort());
      const effect = await input.modelCall(
        `reinterpret:${key}`,
        { pattern: evidence.pattern.id },
        providerEffectId => input.reinterpret!(evidence, { requestId: providerEffectId }) as Promise<Json>,
      );
      if (effect?.outcome === 'ok') {
        const retro = effect.value as { proposals: readonly Record<string, unknown>[] };
        for (const proposal of retro.proposals) {
          if (proposal.targetLayer !== 'live_overlay' || proposal.mutatesFrozenAttempt !== false || proposal.preservesSticky !== true) continue;
          reinterpretedAttempts += 1;
          liveOverlayProposals.push(proposal);
        }
      }
    } catch {
      /* Retroactive reinterpretation failure skips safely: frozen attempts are never touched. */
    }
  }
  return { compressedEmergencyCards, reinterpretedAttempts, liveOverlayProposals };
}

export function extractAttemptItemDurations(snapshots: Iterable<FactSnapshot>, questionId: FactId): number[] {
  const durations: number[] = [];
  for (const attempt of snapshots) {
    if (attempt.type !== 'activity.workbookAttempt') continue;
    const data = attempt.value as Record<string, unknown>;
    const paper = data.paper as Record<string, unknown> | undefined;
    const paperQuestions = Array.isArray(paper?.questions)
      ? paper.questions.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      : [];
    const itemIds = paperQuestions
      .filter(item => item.sourceQuestionRef && (item.sourceQuestionRef as Record<string, unknown>).id === questionId)
      .map(item => item.id)
      .filter((id): id is string => typeof id === 'string');
    const pacing = data.pacing as Record<string, unknown> | undefined;
    const items = Array.isArray(pacing?.items) ? (pacing.items as Record<string, unknown>[]) : [];
    for (const item of items) {
      if (itemIds.includes(String(item.questionId)) && typeof item.effectiveDurationMs === 'number') {
        durations.push(item.effectiveDurationMs);
      }
    }
    if (!items.length && itemIds.length && typeof data.effectiveDurationMs === 'number') {
      durations.push(data.effectiveDurationMs / Math.max(1, paperQuestions.length));
    }
  }
  return durations;
}

async function shouldSkipNeedsReview(
  readVerification: (slot: SlotRef, opts: { mode: 'following' }) => Promise<{ outcome?: unknown } | undefined>,
  learner: LearnerId,
  slotType: string,
  key: string,
): Promise<boolean> {
  const verification = await readVerification({ learner, type: slotType, key }, { mode: 'following' }).catch(() => undefined);
  const outcome = verification?.outcome as { kind?: string; value?: { status?: string } } | undefined;
  return outcome?.kind === 'value' && outcome.value?.status === 'needs-review';
}

type MaintenanceDeps = {
  content: LoadedModule;
  activity: LoadedModule;
  learner?: LoadedModule;
  carePause: { paused: (tx: ReadTransaction, now?: number) => Promise<boolean> };
  loadProvider?: () => Promise<ProviderSettings>;
  agent?: typeof proposeKnowledgeMaintenanceWithAgent;
  verifyQuestion?: typeof verifyAuthoredQuestionDraft;
  gardenMeta?: typeof gardenQuestionMetadataWithModel;
  compressEmergencyCard?: typeof compressChapterEmergencyCard;
  reinterpretAttempts?: typeof runRetroactiveReinterpretation;
  authorTextbook?: typeof authorTextbookWithModel;
  silentGardening?: (at: Date) => Promise<unknown>;
  now?: () => Date;
  afterFactsChanged?: CommandHooks['onFactsChanged'] | undefined;
  scheduleTrigger?: (eventTrigger: MaintenanceEventTrigger) => void;
  eventDebounceMs?: number;
  runLift?: (asOf: string, signal: AbortSignal) => Promise<readonly LiftRecomputeResult[]>;
};

export function openKnowledgeMaintenance(db: Db, deps: MaintenanceDeps) {
  const host = studioHost(db);
  const now = deps.now ?? (() => new Date());
  const agent = deps.agent ?? proposeKnowledgeMaintenanceWithAgent;
  const verifyQuestion = deps.verifyQuestion ?? verifyAuthoredQuestionDraft;
  const gardenMeta = deps.gardenMeta ?? gardenQuestionMetadataWithModel;
  const authorTextbook = deps.authorTextbook ?? authorTextbookWithModel;
  const compressCard = deps.compressEmergencyCard ?? compressChapterEmergencyCard;
  const reinterpret = deps.reinterpretAttempts ?? runRetroactiveReinterpretation;
  const modules = [deps.content, deps.activity, ...(deps.learner ? [deps.learner] : [])];
  const hooks = createStudioCommandHooks(deps.afterFactsChanged ? { afterFactsChanged: deps.afterFactsChanged } : {});
  const handle = host.boundHandler(modules, hooks);
  let inFlight = false;
  let preparing: TextbookMaintenanceTarget | undefined;
  let providerStamp: string | undefined;
  let pendingTriggerTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingTriggerKind: MaintenanceEventTrigger | undefined;

  const resolve = (force: boolean) => resolveAuthorizedProvider({ task: 'background', background: !force, loadProvider: deps.loadProvider });
  const stamp = (resolution: Awaited<ReturnType<typeof resolve>>) => resolution && JSON.stringify([
    resolution.workspaceRevision,
    resolution.provider.activeProviderId,
    resolution.provider.baseUrl,
    resolution.provider.model,
  ]);

  const currentGoal = async (tx: ReadTransaction) => {
    const [id] = await listFactIds(tx, { types: [goalType], order: 'created_desc', limit: 1, includeRetracted: true });
    const fact = id && await storageRead(tx).fact(id, { mode: 'following' }).catch(() => undefined);
    const goal = fact && studyGoal(fact.value);
    return fact && goal && goal.status === 'active' && goal.text ? { id: fact.ref.id, rev: fact.ref.rev, text: goal.text } : undefined;
  };

  const live = async (tx: ReadTransaction, force: boolean, at: number, revision?: number) => {
    if (await deps.carePause.paused(tx, at)) throw new RequestError(409, '正在安心暂停。', 'care_paused');
    if (force) return;
    if (await scanForegroundActive(tx)) throw new RequestError(409, '正在为前台学习让路。', 'yielded_to_foreground');
    const settings = await currentResearchSettings(tx);
    if (settings?.enabled === false || (revision !== undefined && revision !== (settings?.revision ?? 0))) {
      throw new RequestError(409, '后台设置已变更。', 'research_disabled');
    }
  };

  const recheckFacts = async (tx: ReadTransaction, facts: Iterable<FactSnapshot>, maySend: (fact: FactSnapshot) => boolean) => {
    const read = createAuthorizedFactReader(tx, 'teaching', maySend);
    for (const original of facts) {
      const current = await read.fact(original.ref.id, { mode: 'following' });
      if (current.ref.rev !== original.ref.rev || current.accessEpoch !== original.accessEpoch) {
        throw new RequestError(409, '学习依据已变更。', 'basis_stale');
      }
      if (current.type === 'content.knowledgeEdge') {
        await verifyKnowledgeEdge({ learner: tx.learner, read }, parseKnowledgeEdge(current.value));
      } else {
        await checkQuestionTeachingSources(read, {
          basis: [{ id: current.ref.id, rev: current.ref.rev, epoch: current.accessEpoch, type: current.type }],
        });
      }
    }
  };

  const run = async (options: {
    force?: boolean;
    now?: () => Date;
    signal?: AbortSignal;
    eventTrigger?: MaintenanceEventTrigger;
  } = {}) => {
    const clock = options.now ?? now;
    const force = options.force === true;
    const signal = options.signal;
    const eventTrigger = options.eventTrigger;
    const nowMs = clock().getTime();
    const readPurpose = 'teaching';
    const currentDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
    }).format(new Date(nowMs));

    if (signal?.aborted) return skipMaintenance('yielded_to_foreground');
    await host.tx(async tx =>
      expireResearchAnalysis(tx, nowMs, (await currentResearchSettings(tx))?.retentionDays ?? initialResearchSettings().retentionDays),
    );
    await deps.silentGardening?.(clock());

    const resolution = await resolve(force);
    providerStamp = stamp(resolution);
    if (!resolution) return skipMaintenance('model_unavailable');
    const { provider, maySend } = resolution;

    const prepared = await host.snapshot(async tx => {
      if (signal?.aborted) return skipMaintenance('yielded_to_foreground');
      if (await deps.carePause.paused(tx, nowMs)) return skipMaintenance('care_paused');
      if (!force && await scanForegroundActive(tx)) return skipMaintenance('yielded_to_foreground');
      const settings = force ? null : await currentResearchSettings(tx);
      if (settings?.enabled === false) return skipMaintenance('research_disabled');
      const include = async (txInner: ReadTransaction, fact: FactSnapshot) => {
        if (!force && (
          (fact.type === 'activity.studyTurn' && !turnAllowsBackgroundUnderstanding(fact)) ||
          (fact.type === workbookAttemptType && !fact.purpose.includes(researchPurpose))
        )) return false;
        const read = createAuthorizedFactReader(txInner, 'teaching', maySend);
        if (fact.type === 'content.knowledgeEdge') {
          await verifyKnowledgeEdge({ learner: txInner.learner, read }, parseKnowledgeEdge(fact.value));
        }
        await checkQuestionTeachingSources(read, {
          basis: [{ id: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, type: fact.type }],
        });
        return true;
      };
      const [{ snap, snapshots }, stickyIds] = await Promise.all([
        loadAuthorizedRecordFlowSnapshot(tx, { purpose: readPurpose, maySend, include }),
        scanStickyFactIds(tx),
      ]);
      const conceptUses = new Map<string, MaintenanceConceptUse>();
      const accessEpochs = new Map<string, string>();
      const teachingIds = new Set<string>();
      for (const [id, s] of snapshots) {
        conceptUses.set(id, { id, rev: s.ref.rev, accessEpoch: s.accessEpoch });
        accessEpochs.set(id, s.accessEpoch);
        if (s.purpose.includes('teaching') || s.purpose.includes('all')) teachingIds.add(id);
      }
      const last = await readLatestCompletedEffect(tx, MAINTENANCE_LABEL);
      const lastRes = last?.result as { ranAtMs?: number; basisDigest?: string; zeroOutputStreak?: number; failureCodes?: readonly string[] } | undefined;
      const flow = extractMaintenanceInputFromFlow(snap, {
        currentDate, nowMs, lastRunAtMs: lastRes?.ranAtMs ?? null, lastRunTick: last?.endedTick ?? null, accessEpochs,
      });
      const goal = await currentGoal(tx);
      const shelfEmpty = !(await listFactIds(tx, { types: [textbookPageType], purpose: 'storage', limit: 1 })).length;
      const textbookTarget = force ? undefined : chooseTextbookMaintenanceTarget(snap, flow, shelfEmpty, goal);
      const pace = settings?.pace ?? 'standard';
      const buildInput = {
        ...flow,
        ...(textbookTarget ? { textbookTarget } : {}),
        ...(lastRes?.basisDigest ? { lastBasisDigest: lastRes.basisDigest } : {}),
        ...(typeof lastRes?.zeroOutputStreak === 'number' ? { zeroOutputStreak: lastRes.zeroOutputStreak } : {}),
        ...(lastRes?.failureCodes?.[0] ? { lastFailureCode: lastRes.failureCodes[0] } : {}),
        ...(eventTrigger ? { eventTrigger } : {}),
      };
      if (!force && isMaintenanceCircuitOpen(buildInput)) {
        return skipMaintenance('circuit_breaker_open', {
          ...(lastRes?.basisDigest ? { basisDigest: lastRes.basisDigest } : {}),
          ...(lastRes?.failureCodes?.length ? { failureCodes: lastRes.failureCodes } : {}),
        });
      }
      const context = buildMaintenanceContext(
        buildInput,
        force
          ? { minIntervalMs: 0, idleCooldownMs: 0, force: true }
          : {
              minIntervalMs: DEFAULT_MAINTENANCE_MIN_INTERVAL_MS * (pace === 'gentle' ? 2 : 1),
              idleCooldownMs: DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS * (pace === 'gentle' ? 2 : pace === 'active' ? 1 / 2 : 1),
            },
      );
      if (!context) return skipMaintenance('no_maintenance_needed');

      const teachingRead = createAuthorizedFactReader(tx, readPurpose, maySend);
      const gardenCandidates: QuestionGardeningCandidate[] = [];
      const readVer = readCurrentQuestionVerification(tx);
      for (const question of snapshots.values()) {
        if (question.type !== 'content.asset' || (force ? !teachingIds.has(question.ref.id) : !question.purpose.includes(readPurpose))) continue;
        try {
          const asset = parseAsset(question.value);
          if (asset.kind !== 'question' || !questionPrompt(asset).trim()) continue;
          const { state } = await readQuestionState(teachingRead, question.ref.id);
          if (state.restrictions.length > 0 || state.arithmeticPractice) continue;
          if (await shouldSkipNeedsReview(
            readVer,
            tx.learner,
            questionVerificationType,
            questionVerificationKey({ id: question.ref.id, rev: question.ref.rev, recheck: state.recheck }),
          )) continue;
          const metadata = await teachingRead.fact(await questionMetaDraftId(question.ref), { mode: 'following' })
            .catch(err => (isFactNotFound(err) ? undefined : Promise.reject(err)));
          const metaDraft = metadata ? parseQuestionMetaDraft(metadata.value) : undefined;
          const durations = extractAttemptItemDurations(snapshots.values(), question.ref.id);
          gardenCandidates.push({
            id: question.ref.id,
            rev: question.ref.rev,
            accessEpoch: question.accessEpoch,
            purpose: question.purpose,
            title: asset.title,
            prompt: questionPrompt(asset),
            ...(metaDraft ? { metaDraft, metaRev: metadata!.ref.rev } : {}),
            ...(durations.length ? { attemptDurationsMs: durations } : {}),
            ...questionSolutionFields(asset),
          });
        } catch {
          /* skip unreadable question */
        }
      }
      return {
        ran: true as const, context, goal, lastBasisDigest: lastRes?.basisDigest ?? null,
        lastZeroOutputStreak: typeof lastRes?.zeroOutputStreak === 'number' ? lastRes.zeroOutputStreak : 0,
        conceptUses, teachingIds, snapshots, stickyIds, gardenCandidates, snap, settingsRevision: settings?.revision ?? 0,
      };
    });

    if (prepared.ran === false) return prepared;
    const {
      context, goal, lastBasisDigest, lastZeroOutputStreak,
      conceptUses, teachingIds, snapshots, stickyIds, gardenCandidates, snap, settingsRevision,
    } = prepared;
    const gardenUsage = { inputTokens: 0, outputTokens: 0, durationMs: 0 };
    const failureCodes: string[] = [];
    const runKey = `${currentDate}:${nowMs}:${randomUUID()}`;

    const modelCall = async (
      step: string,
      input: Json,
      invokeModel: (providerEffectId: string) => Promise<Json>,
    ): Promise<MaintenanceModelOutcome | undefined> => {
      const authorize = async (tx: ReadTransaction) => {
        if (signal?.aborted) throw new RequestError(409, '正在为前台学习让路。', 'yielded_to_foreground');
        await live(tx, force, clock().getTime(), settingsRevision);
        if (providerStamp !== stamp(await resolve(force))) {
          throw new RequestError(409, '模型接收方已变更。', 'provider_not_authorized');
        }
        await recheckFacts(tx, snapshots.values(), maySend);
      };
      let value: Json | undefined;
      const failure: { current?: EndpointFailure } = {};
      try {
        const ownerId = force ? `maintenance:${runKey}` : `maintenance:idle:${Math.floor(clock().getTime() / 300_000)}`;
        const target = preparing;
        const status = target
          ? {
              expiresAtMs: Date.now() + 90_000,
              data: {
                ...target,
                title: '',
                witnesses: authoringWitnesses(snapshots, [...target.conceptIds, ...target.sourceIds]).map(({ id, rev, accessEpoch }) => ({
                  id,
                  rev: rev!,
                  accessEpoch: accessEpoch!,
                })),
              },
            }
          : undefined;
        const effect = await runEffect(
          db,
          { learner: host.learner, ownerKind: 'session', ownerId, stepKey: step, label: MAINTENANCE_CALL_LABEL, input, ...(status ? { status } : {}) },
          async (id, checkDispatch) => {
            value = await confirmedEndpointCall(
              db,
              checkDispatch,
              snapshots.values(),
              maySend,
              () => invokeModel(id),
              failure,
              host.learner,
              readPurpose,
              authorize,
            ).catch((error: { responseCode?: string; code?: string }) => {
              failure.current = { status: 502, message: '后台模型调用未完成。', code: error.responseCode ?? error.code ?? 'model_failed' };
              return undefined;
            });
            return { completed: value !== undefined, code: failure.current?.code ?? null, recordedAtMs: clock().getTime() };
          },
          authorize,
        );
        if (effect.kind === 'done' && value !== undefined) return { outcome: 'ok', value };
      } catch (error) {
        if (error instanceof EffectIdentityMismatch) return undefined;
        failure.current ??= {
          status: 409,
          message: '学习依据或后台状态已变更。',
          code: error instanceof RequestError ? error.responseCode ?? 'basis_stale' : 'basis_stale',
        };
      }
      const code = failure.current?.code ?? 'effect_outcome_unknown';
      return {
        outcome: ['model_unavailable', 'provider_unavailable', 'provider_configuration'].includes(code) ? 'unavailable' : 'failed',
        code,
        message: failure.current?.message ?? '后台模型未给出确定回执。',
      };
    };

    if (context.textbookTarget) preparing = context.textbookTarget;
    const agentEffect = await modelCall(
      'agent',
      { trigger: context.trigger, force, currentDate },
      effectId => agent(context, { provider, requestId: effectId, ...(signal ? { signal } : {}) }) as Promise<Json>,
    );
    if (!agentEffect) return skipMaintenance('effect_outcome_unknown');
    if (agentEffect.outcome !== 'ok') {
      if (!force) return skipMaintenance(agentEffect.code);
      const unavail = agentEffect.outcome === 'unavailable';
      throw new RequestError(unavail ? 503 : 502, agentEffect.message, unavail ? 'model_unavailable' : agentEffect.code);
    }

    const result = agentEffect.value as Awaited<ReturnType<typeof agent>>;
    const plan = planMaintenanceActions(result.proposal, context, {
      conceptUses,
      pageUses: conceptUses,
      purpose: force ? 'teaching' : 'storage',
    });

    let proposedEdges = 0;
    let prepNoteId: string | null = null;
    let proposedTextbookUpdates = 0;
    let authoredTextbookPages = 0;
    let authoredQuestions = 0;
    let gardenedQuestionMeta = 0;

    const snapshotsForIds = (ids: Iterable<string>): FactSnapshot[] => {
      const selected: FactSnapshot[] = [];
      const seen = new Set<string>();
      for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        const found = snapshots.get(id);
        if (!found) throw new RequestError(409, '学习依据已变更。', 'basis_stale');
        selected.push(found);
      }
      return selected;
    };

    for (const edge of plan.edgeProposals) {
      const edgePurpose = force || (
        teachingIds.has(edge.fromId) &&
        teachingIds.has(edge.toId) &&
        edge.payload.edge.sourceUses.every(u => teachingIds.has(u.id))
      ) ? 'teaching' : 'storage';
      try {
        const edgeSnapshots = snapshotsForIds([
          edge.fromId,
          edge.toId,
          ...edge.payload.edge.sourceUses.map(u => u.id),
        ]);
        const saved = await host.lockedTx(async tx => {
          await live(tx, force, clock().getTime(), settingsRevision);
          await recheckFacts(tx, edgeSnapshots, maySend);
          return host.boundHandler(modules, hooks, tx)({
            actor: 'companion',
            purpose: readPurpose,
            type: edge.commandType,
            id: commandId(stableId('knowledge-maintenance', edge.dedupKey)),
            input: { id: factId(stableId('knowledge-maintenance-edge', edge.dedupKey)), ...edge.payload, purpose: edgePurpose },
          });
        });
        if (saved.state === 'proposed') proposedEdges += 1;
      } catch {
        /* ignore individual edge conflict */
      }
    }

    if (plan.prepNote) {
      const prepNote = plan.prepNote;
      const candidatePrepId = factId(stableId('knowledge-maintenance-prep', prepNote.dedupKey));
      const prepPurpose = force || prepNote.basis.every(u => teachingIds.has(u.id)) ? 'teaching' : 'storage';
      try {
        const prepSnapshots = prepNote.basis.length
          ? snapshotsForIds(prepNote.basis.map(u => u.id))
          : [...snapshots.values()];
        const saved = await host.lockedTx(async tx => {
          await live(tx, force, clock().getTime(), settingsRevision);
          await recheckFacts(tx, prepSnapshots, maySend);
          return host.boundHandler(modules, hooks, tx)({
            actor: 'companion',
            purpose: readPurpose,
            type: 'activity.saveWorkspaceEntry',
            id: commandId(stableId('knowledge-maintenance-prep-cmd', prepNote.dedupKey)),
            input: {
              id: candidatePrepId,
              purpose: prepPurpose,
              entry: {
                kind: 'page',
                title: prepNote.title,
                body: `${prepNote.summary}\n\n${prepNote.actionSteps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`.trim(),
                tags: ['maintenance', 'prep-note'],
                links: [],
              },
              basis: prepNote.basis.map(u => ({ id: u.id, rev: u.rev, epoch: u.accessEpoch })),
            },
          });
        });
        if (saved.state === 'done') prepNoteId = candidatePrepId;
      } catch {
        /* ignore duplicate prep note */
      }
    }

    for (const update of plan.textbookUpdates) {
      if (!force && context.textbookTarget?.pageId !== update.pageId) continue;
      const state = await host.lockedTx(async tx => {
        const target = context.textbookTarget;
        await live(tx, !target, clock().getTime());
        await recheckFacts(tx, snapshots.values(), () => true);
        const page = snapshots.get(update.pageId);
        if (!page || page.type !== textbookPageType) return;
        const protectedPage = !target || (await tx.query(
          `SELECT 1 FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND (author='learner' OR sticky) LIMIT 1`,
          [tx.learner, page.ref.id],
        )).rowCount;
        const basisIds = target
          ? [...target.conceptIds, ...target.sourceIds]
          : update.basis.map(use => use.id).filter(id => id !== update.pageId);
        const proposal = await buildCompanionTextbookRevisionProposal(
          { id: page.ref.id, rev: page.ref.rev, ...textbookPageFrom(page) },
          { ...update, basis: authoringWitnesses(snapshots, basisIds) },
        );
        const receipt = await host.boundHandler(modules, hooks, tx)({
          actor: 'companion',
          purpose: 'teaching',
          type: protectedPage ? proposal.type : 'content.reviseTextbookDraft',
          id: commandId(stableId('knowledge-maintenance-tb', proposal.key)),
          input: { ...proposal.input, ...(target ? { updateSource: target.reason } : {}) },
        });
        return receipt.state === 'done' || receipt.state === 'proposed' ? receipt.state : undefined;
      }).catch(() => undefined);
      if (state) proposedTextbookUpdates += 1;
    }

    const creation = plan.textbookCreations[0];
    if (creation) {
      const authorEffect = await modelCall(
        `author-textbook:${creation.dedupKey}`,
        { creation: creation.dedupKey, title: creation.title, conceptIds: creation.conceptIds, startedAtMs: nowMs },
        async effectId => {
          const conceptId = creation.conceptIds[0];
          const { heldFactIds, assembledContext } = await host.snapshot(async tx => ({
            heldFactIds: await listMemoryHolds(tx),
            assembledContext: await createLearnerContextAssembler(tx).assemble({
              surface: 'faculty_orchestrator',
              privacyProfile: 'standard',
              purposeMask: ['background-research'],
              query: creation.title,
              ...(conceptId ? { anchorIds: [conceptId] } : {}),
              recipientCheck: async () => true,
              now: new Date(nowMs).toISOString(),
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
              blindRehearsal: true,
            }),
          }));
          const goalBasis =
            context.trigger === 'empty_textbook_bootstrap' && goal
              ? { id: goal.id, title: creation.title, text: goal.text }
              : undefined;
          const authoringCtx = buildConceptAuthoringContext(
            { topic: creation.title, ...(conceptId ? { conceptId } : {}), mode: creation.mode },
            snap,
            { heldFactIds, assembledContext, ...(goalBasis ? { goalBasis, bootstrapSkeleton: true } : {}) },
          );
          if (!authoringCtx.hasSufficientBasis) {
            failureCodes.push(`author_basis_${authoringCtx.emptyReason ?? 'insufficient'}`);
            return null;
          }
          const authored = await authorTextbook(authoringCtx, {
            mode: creation.mode,
            provider,
            requestId: effectId,
            ...(signal ? { signal } : {}),
          });
          const witnessIds = [...new Set([
            ...creation.conceptIds,
            ...creation.target.sourceIds,
            ...authoringCtx.witnessFactIds,
            ...authoringCtx.sourceSnippets.map(source => source.id),
          ])];
          return { draft: authored.draft as unknown as Json, witnesses: witnessIds };
        },
      );
      if (authorEffect?.outcome !== 'ok') {
        failureCodes.push(authorEffect?.code ?? 'author_effect_unknown');
      } else if (!authorEffect.value) {
        if (!failureCodes.some(code => code.startsWith('author_basis_'))) {
          failureCodes.push('author_empty_result');
        }
      } else {
        const authored = authorEffect.value as { draft: Parameters<typeof buildAuthoredTextbookCommands>[0]['draft']; witnesses: readonly string[] };
        const resolvedWitnesses = authoringWitnesses(snapshots, authored.witnesses);
        const teachingBasis = resolvedWitnesses.length > 0 && resolvedWitnesses.every(witness => teachingIds.has(witness.id));
        try {
          const commands = (await buildAuthoredTextbookCommands({
            requestId: stableId('background-textbook', creation.dedupKey),
            draft: authored.draft,
            purpose: force || teachingBasis ? 'teaching' : 'storage',
            context: {
              hasSufficientBasis: true,
              topic: creation.title,
              conceptIds: creation.conceptIds,
              ...(creation.conceptIds[0] ? { conceptId: creation.conceptIds[0] } : {}),
              witnesses: resolvedWitnesses,
            },
          })).commands;
          const at = clock().getTime();
          const publishOutcome = await host.lockedTx(async tx => {
            if (signal?.aborted) throw new RequestError(409, '正在为前台学习让路。', 'yielded_to_foreground');
            await live(tx, false, at);
            await recheckFacts(tx, snapshots.values(), () => true);
            const current = creation.target.goalId ? await currentGoal(tx) : undefined;
            if (creation.target.goalId && (current?.id !== creation.target.goalId || current?.rev !== creation.target.goalRevision)) {
              return 'goal_changed' as const;
            }
            const day = new Date(at);
            day.setHours(0, 0, 0, 0);
            const label = 'background-textbook-created-v1';
            const goalKey = stableId('textbook-goal', creation.target.goalId ?? creation.target.conceptIds[0]!);
            const { rows } = await tx.query<{ goal: string }>(
              `SELECT result->>'goal' AS goal FROM effects WHERE learner_id=$1 AND label=$2 AND (result->>'at')::bigint >= $3`,
              [tx.learner, label, day.getTime()],
            );
            if (rows.length >= 3 || rows.some(entry => entry.goal === goalKey)) return 'daily_cap_or_duplicate' as const;
            const [create, ...edges] = commands;
            if (!create || create.type !== 'content.createTextbookPage') return 'missing_create_command' as const;
            const { page, ...input } = create.input as JsonObject;
            const id = commandId(stableId('knowledge-maintenance-tbc', creation.dedupKey));
            const receipt = await host.boundHandler(modules, hooks, tx)({
              actor: 'companion',
              purpose: 'teaching',
              type: create.type,
              id,
              input: { ...input, page: { ...(page as JsonObject), updateSource: creation.target.reason }, authoredEdges: edges.map(edge => edge.input) },
            });
            if (receipt.state !== 'done') return `receipt_${receipt.state}` as const;
            await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
              ownerKind: 'session',
              ownerId: id,
              stepKey: 'create',
              label,
              input: {},
              result: { goal: goalKey, at },
            }));
            return 'published' as const;
          });
          if (publishOutcome === 'published') authoredTextbookPages += 1;
          else failureCodes.push(`textbook_publish_${publishOutcome}`);
        } catch (error) {
          const code = error instanceof RequestError && error.responseCode
            ? error.responseCode
            : error instanceof Error
              ? error.name
              : 'unknown';
          failureCodes.push(`textbook_publish_error:${code}`);
        }
      }
    }
    preparing = undefined;

    for (const draft of plan.questionDrafts) {
      const qPurpose = force ? 'teaching' : readPurpose;
      if (!authoringWitnesses(snapshots, [draft.conceptId]).length) continue;
      const verificationEffect = await modelCall(
        `verify:${draft.dedupKey}`,
        { draft: draft.dedupKey },
        effectId => verifyQuestion({ title: draft.prompt.slice(0, 80), prompt: draft.prompt, answer: draft.answer }, { provider, requestId: effectId }) as unknown as Promise<Json>,
      );
      if (verificationEffect?.outcome !== 'ok') continue;
      const verification = verificationEffect.value as Awaited<ReturnType<typeof verifyQuestion>>;
      if (verification.status !== 'verified') continue;
      try {
        const commands = (await buildAuthoredQuestionCommands({
          requestId: draft.dedupKey,
          mode: 'concept_gap',
          purpose: force ? 'teaching' : 'storage',
          drafts: [{ ...draft, conceptIds: [draft.conceptId], variantRationale: draft.rationale, verification }],
          witnesses: authoringWitnesses(snapshots, [draft.conceptId]),
          conceptIds: [draft.conceptId],
        })).commands;
        for (const cmd of commands) {
          const res = await handle({
            actor: 'companion',
            purpose: cmd.type === 'content.saveQuestion' ? readPurpose : qPurpose,
            id: commandId(stableId('knowledge-maintenance-q', draft.dedupKey, cmd.key)),
            type: cmd.type,
            input: cmd.input,
          });
          if (cmd.type === 'content.saveQuestion' && res.state === 'done') authoredQuestions += 1;
        }
      } catch {
        /* ignore single authored question failure */
      }
    }

    const addons = authoredTextbookPages || proposedTextbookUpdates || context.textbookTarget
      ? { compressedEmergencyCards: 0, reinterpretedAttempts: 0, liveOverlayProposals: [] }
      : await runLivingMineMaintenanceAddons({
          snapshots,
          stickyIds,
          purpose: readPurpose,
          teachingIds,
          nowMs,
          witnesses: ids => authoringWitnesses(snapshots, ids),
          modelCall,
          executeCommand: (key, type, input) => handle({ actor: 'companion', purpose: readPurpose, type, id: commandId(key), input }),
          compress: (candidate, opts) => compressCard(candidate, { provider, requestId: opts.requestId }),
          compressionPurpose: force ? 'teaching' : 'storage',
          reinterpret: (evidence, opts) => reinterpret(evidence, { provider, requestId: opts.requestId }),
          buildCommands: buildAuthoredTextbookCommands,
        });

    if (addons.liveOverlayProposals.length > 0) {
      await host.tx(async tx => {
        await lockLearner(tx, tx.learner);
        await tx.withLearnerWrite(async tick => {
          for (const [idx, proposal] of addons.liveOverlayProposals.entries()) {
            const propId = factId(stableId('live-overlay-proposal', runKey, String(idx), JSON.stringify(proposal)));
            const exists = await tx.query<{ id: string }>('SELECT id FROM facts WHERE learner_id=$1 AND id=$2', [tx.learner, propId]);
            if (exists.rows.length) continue;
            await applyFactWrites(
              tx,
              tick,
              [{
                kind: 'create',
                id: propId,
                factType: 'companion.liveOverlayProposal',
                data: { ...proposal, runKey, createdAt: new Date(nowMs).toISOString() } as unknown as Json,
                purpose: ['storage', readPurpose],
              }],
              { actor: 'companion', purpose: readPurpose, commandId: commandId(stableId('live-overlay-cmd', runKey, String(idx))) },
              type => ({ type, schema: { parse: (v: Json) => v } }),
            );
          }
        });
      }).catch(() => undefined);
    }

    for (const selected of selectQuestionsForMetaGardening(gardenCandidates, { requireTeaching: force, limit: 2 })) {
      try {
        const candidate = selected.candidate;
        const sourceAsset = parseAsset(snapshots.get(candidate.id)!.value);
        if (sourceAsset.kind !== 'question') continue;
        const sol = questionSolutionFields(sourceAsset);
        const key = stableId('knowledge-maintenance-garden', candidate.id, String(candidate.rev), String(candidate.metaRev ?? 0));
        const eff = await modelCall(
          `garden:${key}`,
          { questionId: candidate.id, rev: candidate.rev, metaRev: candidate.metaRev ?? 0 },
          requestId => gardenMeta({
            questionId: candidate.id,
            title: candidate.title,
            prompt: candidate.prompt,
            ...(sol.answer ? { answer: sol.answer } : {}),
            ...(sol.rubric ? { explanation: sol.rubric } : {}),
            gaps: selected.gaps,
            lockedStickyFields: selected.lockedStickyFields,
            sourceRef: JSON.stringify({ v: 1, fact: { id: candidate.id, rev: candidate.rev, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' } }),
          }, { provider, requestId }) as Promise<Json>,
        );
        if (eff?.outcome !== 'ok') continue;
        const suggestion = eff.value as Awaited<ReturnType<typeof gardenMeta>>;
        const prop = buildQuestionMetaGardeningProposal(
          candidate,
          suggestion.draft,
          ...(candidate.metaRev === undefined ? [] : [{ expectedMetaRev: candidate.metaRev }]),
        );
        const res = prop
          ? await handle({
              actor: 'companion',
              purpose: readPurpose,
              type: 'content.proposeQuestionMeta',
              id: commandId(stableId(key, prop.key)),
              input: prop.input,
            })
          : undefined;
        gardenUsage.inputTokens += suggestion.usage.inputTokens ?? 0;
        gardenUsage.outputTokens += suggestion.usage.outputTokens ?? 0;
        gardenUsage.durationMs += suggestion.usage.durationMs;
        if (res?.state === 'proposed') gardenedQuestionMeta += 1;
      } catch {
        /* ignore single meta gardening failure */
      }
    }

    const totalOutputs =
      proposedEdges + (prepNoteId ? 1 : 0) + proposedTextbookUpdates + authoredTextbookPages +
      authoredQuestions + gardenedQuestionMeta + addons.compressedEmergencyCards +
      addons.reinterpretedAttempts + addons.liveOverlayProposals.length;
    const zeroOutputStreak = totalOutputs > 0 ? 0 : lastBasisDigest === context.basisDigest ? lastZeroOutputStreak + 1 : 1;
    const { model, reportedModel, inputTokens, outputTokens, durationMs } = result.usage;
    await host.tx(tx => tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: `maintenance:${runKey}`, stepKey: MAINTENANCE_LABEL, label: MAINTENANCE_LABEL,
      providerEffectId: `maintenance:${runKey}`,
      input: { trigger: context.trigger, force, currentDate, ...(eventTrigger ? { eventTrigger } : {}) },
      result: {
        model, ...(reportedModel ? { reportedModel } : {}),
        ...(gardenUsage.inputTokens ? { inputTokens: (inputTokens ?? 0) + gardenUsage.inputTokens } : inputTokens !== undefined ? { inputTokens } : {}),
        ...(gardenUsage.outputTokens ? { outputTokens: (outputTokens ?? 0) + gardenUsage.outputTokens } : outputTokens !== undefined ? { outputTokens } : {}),
        durationMs: durationMs + gardenUsage.durationMs, route: 'knowledge-maintenance', ranAtMs: nowMs,
        basisDigest: context.basisDigest, zeroOutputStreak, failureCodes,
        ...(failureCodes[0] ? { failureReason: failureCodes[0] } : {}), ...(eventTrigger ? { eventTrigger } : {}),
        proposedEdges, prepNoteId, proposedTextbookUpdates, authoredTextbookPages, authoredQuestions, gardenedQuestionMeta,
        compressedEmergencyCards: addons.compressedEmergencyCards, reinterpretedAttempts: addons.reinterpretedAttempts,
        liveOverlayProposals: addons.liveOverlayProposals,
      } as Json,
    })));

    return {
      ran: true as const, reason: context.trigger, basisDigest: context.basisDigest, zeroOutputStreak, failureCodes,
      rationale: plan.rationale, proposedEdges, prepNoteId, proposedTextbookUpdates, authoredTextbookPages, authoredQuestions,
      gardenedQuestionMeta, compressedEmergencyCards: addons.compressedEmergencyCards, reinterpretedAttempts: addons.reinterpretedAttempts,
    };
  };

  const runGuarded = (options?: Parameters<typeof run>[0]) =>
    inFlight
      ? Promise.resolve(skipMaintenance('in_progress'))
      : ((inFlight = true), run(options).finally(() => {
          inFlight = false;
          preparing = providerStamp = undefined;
        }));

  const triggerForEvent = (eventKind: MaintenanceEventTrigger): void => {
    if (pendingTriggerKind !== 'goal_established') pendingTriggerKind = eventKind;
    if (pendingTriggerTimer) clearTimeout(pendingTriggerTimer);
    const delayMs = deps.eventDebounceMs ?? (pendingTriggerKind === 'goal_established' ? 2_000 : 4_000);
    pendingTriggerTimer = setTimeout(() => {
      const kind = pendingTriggerKind ?? eventKind;
      pendingTriggerTimer = undefined;
      pendingTriggerKind = undefined;
      if (deps.scheduleTrigger) deps.scheduleTrigger(kind);
      else void runGuarded({ force: false, eventTrigger: kind }).catch(() => undefined);
    }, delayMs);
    pendingTriggerTimer.unref?.();
  };

  return {
    run: runGuarded,
    async reviewLift(signal: AbortSignal) {
      signal.throwIfAborted();
      const at = now();
      const allowed = await host.snapshot(async tx =>
        (await currentResearchSettings(tx))?.enabled === true &&
        !await deps.carePause.paused(tx, at.getTime()) && !await scanForegroundActive(tx));
      if (!allowed) return null;
      const results = (await deps.runLift?.(at.toISOString(), signal)) ?? [];
      return signal.aborted ? null : results;
    },
    triggerForEvent,
    notifyFactsChanged: (changes: readonly { readonly factType: string; readonly kind: string }[]) => {
      const kind = classifyMaintenanceEventFromChanges(changes);
      if (kind) triggerForEvent(kind);
      return kind;
    },
    dispose: () => {
      if (pendingTriggerTimer) clearTimeout(pendingTriggerTimer);
      pendingTriggerTimer = undefined;
      pendingTriggerKind = undefined;
    },
    shelf: (empty: boolean) => host.snapshot(async tx => {
      const enabled = (await currentResearchSettings(tx))?.enabled ?? true;
      const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'teaching' });
      const flow = extractMaintenanceInputFromFlow(snap, { nowMs: now().getTime(), currentDate: '' });
      const goal = await currentGoal(tx);
      const concepts = textbookMaintenanceTopics(flow, goal);
      const status = await readActiveEffectStatus(tx, MAINTENANCE_CALL_LABEL, Date.now()) as unknown as
        | (TextbookMaintenanceTarget & { witnesses: ReturnType<typeof authoringWitnesses> })
        | undefined;
      const current = status?.witnesses.every(
        witness => snapshots.get(witness.id)?.ref.rev === witness.rev && snapshots.get(witness.id)?.accessEpoch === witness.accessEpoch,
      );
      const target = current ? status : undefined;
      const title = target && snap.factsById.get(target.conceptIds[0]!) && concepts.find(concept => concept.id === target.conceptIds[0])?.title;
      const visible = enabled && title && (!target?.goalId || (target.goalId === goal?.id && target.goalRevision === goal?.rev)) && !await deps.carePause.paused(tx);
      return {
        enabled,
        hasLearningBasis: Boolean(
          goal ||
          concepts.length ||
          snap.factsById.size ||
          (await listFactIds(tx, { types: ['activity.textMaterial', 'capture.source'], purpose: 'storage', limit: 1 })).length,
        ),
        recommendedTopics: empty ? concepts.slice(0, 4).map(({ id, title: conceptTitle }) => ({ id, title: conceptTitle })) : [],
        preparing: visible ? { title, reason: target!.reason } : null,
      };
    }),
  };
}
