import { randomUUID } from 'node:crypto';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import {
  compressChapterEmergencyCard, runRetroactiveReinterpretation,
  type ChapterEmergencyCardInput, type RetroactiveReinterpretationInput,
} from '@mangekyo/teaching/skills/living-mine-skill';
import { proposeKnowledgeMaintenanceWithAgent } from '@mangekyo/teaching/skills/maintenance-skill';
import { gardenQuestionMetadataWithModel } from '@mangekyo/teaching/skills/question-meta-garden-skill';
import { verifyAuthoredQuestionDraft } from '@mangekyo/teaching/skills/question-verifier-skill';
import { authorTextbookWithModel } from '@mangekyo/teaching/skills/textbook-author-skill';
import { withActivityProgressPulse } from '@mangekyo/temporal';
import { readRecordedCommand } from '@mangekyo/kernel/host-api';
import { isUneditedCompanionDraft } from '@mangekyo/kernel/host-api';
import {
  commandId, createAuthorizedFactReader, factId, isFactNotFound, listEffectRows, listFactIds, listLiveFactRows,
  listWorkRows, stableId, type CommandHooks, type Db, type DbTransaction, type FactId,
  type FactSnapshot, type Json, type JsonObject, type LearnerId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import {
  EffectIdentityMismatch, expireResearchAnalysis, readActiveEffectStatus, recordCompletedEffect, runEffect,
} from '@mangekyo/kernel/host-api';
import { turnAllowsBackgroundUnderstanding } from '@mangekyo/module-activity/views/study-values';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { buildAuthoredQuestionCommands } from '@mangekyo/module-content/views/question-authoring';
import {
  buildAuthoredTextbookCommands, buildCompanionTextbookRevisionProposal, type AuthoringWitnessInput,
} from '@mangekyo/module-content/views/textbook-authoring';
import {
  checkQuestionTeachingSources, parseAsset, questionPrompt, questionSolutionFields,
} from '@mangekyo/module-content/views/asset-contract';
import { parseKnowledgeEdge, verifyKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import {
  parseQuestionMetaDraft, questionMetaDraftId, questionVerificationKey, questionVerificationType, readQuestionState,
} from '@mangekyo/module-content/views/question-state';
import { textbookPageFrom, textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { buildAuthoringBasis } from '@mangekyo/module-learner/views/authoring-basis';
import { goalType, studyGoal } from '@mangekyo/module-plan/views/goal-values';
import {
  buildMaintenanceContext, chooseTextbookMaintenanceTarget, DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS,
  DEFAULT_MAINTENANCE_MIN_INTERVAL_MS, extractMaintenanceInputFromFlow, isMaintenanceCircuitOpen, planMaintenanceActions,
  textbookMaintenanceTopics, type MaintenanceConceptUse, type MaintenanceEventTrigger, type MaintenanceTrigger,
  type TextbookMaintenanceTarget,
} from '@mangekyo/module-plan/views/maintenance-policy';
import {
  buildQuestionMetaGardeningProposal, selectQuestionsForMetaGardening, type QuestionGardeningCandidate,
} from '@mangekyo/module-plan/views/question-meta-gardening';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { confirmedEndpointCall, RequestError, resolveAuthorizedProvider, type EndpointFailure } from '../core/endpoint-kit.ts';
import { storageRead, studioHost, studioModule } from '../core/identity.ts';
import { authoringWitnesses, loadAuthorizedRecordFlowSnapshot } from '../core/record-flow.ts';
import { readCurrentQuestionVerification } from '../knowledge/iqdb.ts';
import { createLearnerContextAssembler } from '../knowledge/learner-context.ts';
import type { LiftRecomputeResult } from './playbook-lift-runner.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { isRecord, purposeAllows, recheckFactBasis } from './research-shared.ts';
import { currentResearchSettings, initialResearchSettings } from '../knowledge/research-settings.ts';

export const MAINTENANCE_LABEL = 'knowledge-maintenance-v1';
export const MAINTENANCE_CALL_LABEL = 'knowledge-maintenance-call-v1';
const UNAVAILABLE_CODES = new Set(['model_unavailable', 'provider_unavailable', 'provider_configuration']);
const GATE_MESSAGES: Record<string, string> = {
  care_paused: '正在安心暂停。',
  yielded_to_foreground: '正在为前台学习让路。',
  research_disabled: '后台设置已变更。',
};
const ZERO_COUNTS = {
  proposedEdges: 0, prepNoteId: null as string | null, proposedTextbookUpdates: 0,
  authoredTextbookPages: 0, authoredQuestions: 0, gardenedQuestionMeta: 0,
};
const EMPTY_ADDONS: LivingMineMaintenanceAddons = {
  compressedEmergencyCards: 0, liveOverlayProposals: [],
};

export const skipMaintenance = (reason: string, extra?: { readonly basisDigest?: string; readonly failureCodes?: readonly string[] }) => ({
  ran: false as const, reason, ...ZERO_COUNTS, compressedEmergencyCards: 0, reinterpretedAttempts: 0,
  ...(extra?.basisDigest ? { basisDigest: extra.basisDigest } : {}),
  ...(extra?.failureCodes?.length ? { failureCodes: extra.failureCodes } : {}),
});

export function classifyMaintenanceEventFromChanges(
  changes: readonly { readonly factType: string; readonly kind: string }[],
): MaintenanceEventTrigger | null {
  let matched: MaintenanceEventTrigger | null = null;
  for (const c of changes) {
    if (c.kind === 'retract') continue;
    if (c.factType === goalType || c.factType === 'plan.goal') return 'goal_established';
    if (c.factType === 'capture.source' || c.factType === 'activity.textMaterial') matched ??= 'material_ingested';
    else if (c.factType === workbookAttemptType) matched ??= 'paper_submitted';
    else if (c.factType === 'activity.classroom' || c.factType === 'activity.classroomSession') matched ??= 'classroom_ended';
    else if (c.factType === 'plan.rule') matched ??= 'campaign_shifted';
  }
  return matched;
}

export type MaintenanceModelOutcome = { outcome: 'ok'; value: Json } | { outcome: 'unavailable' | 'failed'; code: string; message: string };
export type MaintenanceCompressionCandidate = Required<
  Pick<
    ChapterEmergencyCardInput,
    | 'candidateKey' | 'targetKind' | 'targetId' | 'targetTitle' | 'noteCount'
    | 'noteIds' | 'noteSummaries' | 'recommendedArtifact' | 'hasUserAuthoredPage' | 'sticky'
  >
>;
export type ReinterpretationEvidence = RetroactiveReinterpretationInput;
export type LivingMineMaintenanceAddons = {
  readonly compressedEmergencyCards: number;
  readonly liveOverlayProposals: readonly Record<string, unknown>[];
};
type FlowSnapshotFact = {
  readonly ref: { readonly id: string; readonly rev: number }; readonly type: string;
  readonly value: unknown; readonly purpose: readonly string[]; readonly sticky?: boolean;
};
type TextbookBuildArg = Parameters<typeof buildAuthoredTextbookCommands>[0];
type GardenCandidateWithSol = QuestionGardeningCandidate & ReturnType<typeof questionSolutionFields>;
type ReinterpretProposal = { readonly targetLayer: string; readonly mutatesFrozenAttempt: boolean; readonly preservesSticky: boolean };
type ModelCallFn = (step: string, input: Json, invoke: (id: string) => Promise<Json>) => Promise<MaintenanceModelOutcome | undefined>;
type LastEffectRes = {
  ranAtMs?: number; basisDigest?: string; zeroOutputStreak?: number;
  failureCodes?: readonly string[]; trigger?: MaintenanceTrigger;
};
const VALID_TRIGGERS = new Set<MaintenanceTrigger>(['new_signal', 'idle_cruise', 'empty_textbook_bootstrap']);

function summarizeMaintenanceHistory(
  rows: readonly { readonly endedTick: string | null; readonly input: unknown; readonly result: unknown }[],
  currentDate: string,
  timeZone: string,
) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone });
  const latest = rows[0];
  const lastRes = latest?.result as LastEffectRes | undefined;
  const lastTrigger = lastRes?.trigger && VALID_TRIGGERS.has(lastRes.trigger) ? lastRes.trigger : null;
  let runsToday = 0, idleRunsToday = 0, consecutiveIdleRuns = 0, countingIdle = true;
  for (const row of rows) {
    const res = row.result as LastEffectRes | undefined;
    const forced = Boolean((row.input as { force?: boolean } | null)?.force);
    const trigger = res?.trigger && VALID_TRIGGERS.has(res.trigger) ? res.trigger : null;
    if (countingIdle && trigger === 'idle_cruise') consecutiveIdleRuns += 1;
    else countingIdle = false;
    if (typeof res?.ranAtMs === 'number' && fmt.format(new Date(res.ranAtMs)) === currentDate) {
      if (!forced) runsToday += 1;
      if (trigger === 'idle_cruise') idleRunsToday += 1;
    }
  }
  return { latest, lastRes, lastTrigger, runsToday, idleRunsToday, consecutiveIdleRuns };
}

const isStickyFact = (stickyIds: ReadonlySet<string>, id: string, fact?: FlowSnapshotFact) => stickyIds.has(id) || fact?.sticky === true;
const sumTokens = (base: number | undefined, extra: number) => (extra ? (base ?? 0) + extra : base);
const publishErrorCode = (error: unknown) =>
  error instanceof RequestError && error.responseCode ? error.responseCode : error instanceof Error ? error.name : 'unknown';

export async function scanForegroundActive(tx: ReadTransaction): Promise<boolean> {
  const states = ['pending', 'ready', 'waiting'] as const;
  return (
    (await listWorkRows(tx, { states, slotTypes: ['activity.teachingFeedback', 'activity.studyFeedback'], limit: 1 })).length > 0 ||
    (await listWorkRows(tx, { states, deriverPrefix: 'activity/', limit: 1 })).length > 0
  );
}

export const scanStickyFactIds = async (tx: ReadTransaction): Promise<Set<string>> =>
  new Set((await listLiveFactRows(tx, { stickyOnly: true })).map(r => r.id));

export function gatherCompressionCandidates(
  snapshots: ReadonlyMap<string, FlowSnapshotFact>,
  purpose: string,
  stickyIds: ReadonlySet<string> = new Set(),
  minNotes = 3,
): MaintenanceCompressionCandidate[] {
  const byTarget = new Map<string, { id: string; summary: string; sticky: boolean }[]>();
  for (const fact of snapshots.values()) {
    if (fact.type !== 'activity.organizerNote' || !purposeAllows(fact.purpose, purpose)) continue;
    const data = fact.value as Record<string, unknown>;
    const sourceId = isRecord(data.source) && typeof data.source.id === 'string' ? data.source.id : undefined;
    if (!sourceId) continue;
    let notes = byTarget.get(sourceId);
    if (!notes) byTarget.set(sourceId, (notes = []));
    notes.push({
      id: fact.ref.id,
      summary: String(data.markdown ?? data.title ?? fact.ref.id).slice(0, 240),
      sticky: isStickyFact(stickyIds, fact.ref.id, fact),
    });
  }
  return [...byTarget.entries()]
    .filter(([, n]) => n.length >= minNotes)
    .map(([targetId, notes]): MaintenanceCompressionCandidate => {
      const sorted = [...notes].sort((l, r) => l.id.localeCompare(r.id));
      const target = snapshots.get(targetId);
      const targetKind = target?.type === textbookPageType ? 'chapter' : 'concept';
      const data = isRecord(target?.value) ? target.value : {};
      return {
        candidateKey: `${targetKind}:${targetId}`, targetKind, targetId, targetTitle: String(data.title ?? targetId),
        noteCount: sorted.length, noteIds: sorted.map(n => n.id), noteSummaries: sorted.map(n => n.summary),
        recommendedArtifact: targetKind === 'concept' && sorted.length >= 5 ? 'decision_tree' : 'emergency_card',
        hasUserAuthoredPage:
          targetKind === 'chapter' && target?.type === textbookPageType &&
          !(Array.isArray(data.tags) && data.tags.includes('studio:companion-generated')),
        sticky: isStickyFact(stickyIds, targetId, target) || sorted.some(n => n.sticky),
      };
    })
    .sort((l, r) => r.noteCount - l.noteCount || l.candidateKey.localeCompare(r.candidateKey));
}

export function gatherReinterpretationEvidence(
  snapshots: ReadonlyMap<string, FlowSnapshotFact>,
  purpose: string,
  stickyIds: ReadonlySet<string> = new Set(),
  minAttempts = 3,
): ReinterpretationEvidence | null {
  const byStage = new Map<string, { attemptId: string; questionId?: string; verdict: string; errorStage: string }[]>();
  for (const fact of snapshots.values()) {
    if (fact.type !== workbookAttemptType || !purposeAllows(fact.purpose, purpose) || isStickyFact(stickyIds, fact.ref.id, fact)) continue;
    const data = fact.value as Record<string, unknown>;
    const fb = Array.isArray(data.feedback) ? data.feedback : isRecord(data.feedback) ? [data.feedback] : [];
    const wrong = (fb as Record<string, unknown>[]).find(item => item?.result === 'incorrect');
    if (!wrong) continue;
    const stage = typeof wrong.errorStage === 'string' && wrong.errorStage.trim() ? wrong.errorStage : 'unknown';
    let list = byStage.get(stage);
    if (!list) byStage.set(stage, (list = []));
    if (list.length >= 12) continue;
    const refId =
      isRecord(data.paper) && Array.isArray(data.paper.questions)
        ? (data.paper.questions[0] as { sourceQuestionRef?: { id?: unknown } } | undefined)?.sourceQuestionRef?.id
        : undefined;
    list.push({
      attemptId: fact.ref.id, ...(typeof refId === 'string' ? { questionId: refId } : {}),
      verdict: 'incorrect', errorStage: stage,
    });
  }
  const best = [...byStage.entries()]
    .filter(([, l]) => l.length >= minAttempts)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))[0];
  return best
    ? {
        pattern: { id: `error-stage:${best[0]}`, label: `高频错因阶段：${best[0]}`, errorStage: best[0], errorStageLabel: best[0] },
        attempts: best[1],
      }
    : null;
}

export const compressionCandidateAllowed = (c: MaintenanceCompressionCandidate): boolean => !c.sticky && !c.hasUserAuthoredPage;

export async function runLivingMineMaintenanceAddons(input: {
  readonly snapshots: ReadonlyMap<string, FlowSnapshotFact>;
  readonly stickyIds: ReadonlySet<string>;
  readonly purpose: string;
  readonly teachingIds: ReadonlySet<string>;
  readonly witnesses: (ids: Iterable<string>) => readonly AuthoringWitnessInput[];
  readonly executeCommand: (key: string, type: string, commandInput: Json) => Promise<{ readonly state: string }>;
  readonly modelCall: (
    step: string, body: Json, invoke: (id: string) => Promise<Json>,
  ) => Promise<{ readonly outcome: string; readonly value?: Json } | undefined>;
  readonly compress?: (c: MaintenanceCompressionCandidate, opts: { readonly requestId: string }) => Promise<{ readonly draft: unknown }>;
  readonly reinterpret?: (
    e: ReinterpretationEvidence, opts: { readonly requestId: string },
  ) => Promise<{ readonly proposals: readonly ReinterpretProposal[] }>;
  readonly nowMs: number;
  readonly compressionPurpose: 'storage' | 'teaching';
  readonly buildCommands: typeof buildAuthoredTextbookCommands;
}): Promise<LivingMineMaintenanceAddons> {
  let compressedEmergencyCards = 0;
  const liveOverlayProposals: Record<string, unknown>[] = [];
  const candidate = gatherCompressionCandidates(input.snapshots, input.purpose, input.stickyIds).find(compressionCandidateAllowed);
  if (candidate && input.compress) {
    try {
      const key = stableId('knowledge-maintenance-compress', candidate.candidateKey, ...candidate.noteIds);
      const effect = await input.modelCall(`compress:${key}`, { candidate: candidate.candidateKey }, id =>
        input.compress!(candidate, { requestId: id }) as Promise<Json>,
      );
      const witnesses = effect?.outcome === 'ok' ? input.witnesses([...candidate.noteIds, candidate.targetId]) : [];
      if (effect?.outcome === 'ok' && witnesses.length) {
        const { commands } = await input.buildCommands({
          requestId: key,
          draft: (effect.value as { draft: TextbookBuildArg['draft'] }).draft,
          purpose: input.compressionPurpose,
          context: {
            hasSufficientBasis: true, topic: candidate.targetTitle, witnesses,
            ...(candidate.targetKind === 'concept' ? { conceptId: candidate.targetId } : {}),
          },
        });
        for (const cmd of commands) {
          if (
            (await input.executeCommand(stableId(key, cmd.key), cmd.type, cmd.input)).state === 'done' &&
            cmd.type === 'content.createTextbookPage'
          )
            compressedEmergencyCards += 1;
        }
      }
    } catch {
      /* append-only draft compression skips safely */
    }
  }
  const evidence = gatherReinterpretationEvidence(input.snapshots, input.purpose, input.stickyIds);
  if (evidence && input.reinterpret) {
    try {
      const key = stableId('knowledge-maintenance-reinterpret', evidence.pattern.id, ...evidence.attempts.map(a => a.attemptId).sort());
      const effect = await input.modelCall(`reinterpret:${key}`, { pattern: evidence.pattern.id }, id =>
        input.reinterpret!(evidence, { requestId: id }) as Promise<Json>,
      );
      if (effect?.outcome === 'ok') {
        for (const p of (effect.value as { proposals: readonly Record<string, unknown>[] }).proposals) {
          if (p.targetLayer !== 'live_overlay' || p.mutatesFrozenAttempt !== false || p.preservesSticky !== true) continue;
          if (!evidence.attempts.some(a => a.attemptId === p.attemptId)) continue;
          liveOverlayProposals.push(p);
        }
      }
    } catch {
      /* frozen attempts are never touched */
    }
  }
  return { compressedEmergencyCards, liveOverlayProposals };
}

export function extractAttemptItemDurations(snapshots: Iterable<FactSnapshot>, questionId: FactId): number[] {
  const durations: number[] = [];
  for (const attempt of snapshots) {
    if (attempt.type !== workbookAttemptType) continue;
    const data = attempt.value as Record<string, unknown>;
    const questions = isRecord(data.paper) && Array.isArray(data.paper.questions) ? data.paper.questions.filter(isRecord) : [];
    const itemIds = questions
      .filter(q => isRecord(q.sourceQuestionRef) && q.sourceQuestionRef.id === questionId && typeof q.id === 'string')
      .map(q => q.id as string);
    const items = isRecord(data.pacing) && Array.isArray(data.pacing.items) ? (data.pacing.items as Record<string, unknown>[]) : [];
    for (const item of items) {
      if (itemIds.includes(String(item.questionId)) && typeof item.effectiveDurationMs === 'number')
        durations.push(item.effectiveDurationMs);
    }
    if (!items.length && itemIds.length && typeof data.effectiveDurationMs === 'number')
      durations.push(data.effectiveDurationMs / Math.max(1, questions.length));
  }
  return durations;
}

async function collectGardenCandidates(
  tx: ReadTransaction,
  snapshots: ReadonlyMap<string, FactSnapshot>,
  teachingIds: ReadonlySet<string>,
  force: boolean,
  maySend: (fact: FactSnapshot) => boolean,
): Promise<GardenCandidateWithSol[]> {
  const teachingRead = createAuthorizedFactReader(tx, 'teaching', maySend);
  const readVer = readCurrentQuestionVerification(tx);
  const candidates: GardenCandidateWithSol[] = [];
  for (const q of snapshots.values()) {
    if (q.type !== 'content.asset' || (force ? !teachingIds.has(q.ref.id) : !q.purpose.includes('teaching'))) continue;
    try {
      const asset = parseAsset(q.value);
      if (asset.kind !== 'question' || !questionPrompt(asset).trim()) continue;
      const { state } = await readQuestionState(teachingRead, q.ref.id);
      if (state.restrictions.length > 0 || state.arithmeticPractice) continue;
      const key = questionVerificationKey({ id: q.ref.id, rev: q.ref.rev, recheck: state.recheck });
      const ver = await readVer({ learner: tx.learner, type: questionVerificationType, key }, { mode: 'following' }).catch(() => undefined);
      if ((ver?.outcome as { value?: { status?: string } } | undefined)?.value?.status === 'needs-review') continue;
      const metadata = await teachingRead
        .fact(await questionMetaDraftId(q.ref), { mode: 'following' })
        .catch(err => (isFactNotFound(err) ? undefined : Promise.reject(err)));
      const durations = extractAttemptItemDurations(snapshots.values(), q.ref.id);
      candidates.push({
        id: q.ref.id, rev: q.ref.rev, accessEpoch: q.accessEpoch, purpose: q.purpose,
        title: asset.title, prompt: questionPrompt(asset),
        ...(metadata ? { metaDraft: parseQuestionMetaDraft(metadata.value), metaRev: metadata.ref.rev } : {}),
        ...(durations.length ? { attemptDurationsMs: durations } : {}),
        ...questionSolutionFields(asset),
      });
    } catch {
      /* skip unreadable question */
    }
  }
  return candidates;
}

type MaintenanceDeps = {
  content: LoadedModule; activity: LoadedModule; learner?: LoadedModule;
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
  const modules = [deps.content, deps.activity, ...(deps.learner ? [deps.learner] : [])];
  const hooks = createStudioCommandHooks(deps.afterFactsChanged ? { afterFactsChanged: deps.afterFactsChanged } : {});
  const handle = host.boundHandler(modules, hooks);
  const runCmd = (type: string, id: ReturnType<typeof commandId>, input: Json, tx?: DbTransaction, purpose = 'teaching') =>
    (tx ? host.boundHandler(modules, hooks, tx) : handle)({ actor: 'companion', purpose, type, id, input });

  let inFlight = false;
  let preparing: TextbookMaintenanceTarget | undefined;
  let providerStamp: string | undefined;
  let pendingTriggerTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingTriggerKind: MaintenanceEventTrigger | undefined;

  const clearPendingTrigger = () => {
    if (pendingTriggerTimer) clearTimeout(pendingTriggerTimer);
    pendingTriggerTimer = pendingTriggerKind = undefined;
  };
  const resolve = (force: boolean) =>
    resolveAuthorizedProvider({ task: 'background', background: !force, loadProvider: deps.loadProvider });
  const stamp = (r: Awaited<ReturnType<typeof resolve>>) =>
    r && JSON.stringify([r.workspaceRevision, r.provider.activeProviderId, r.provider.baseUrl, r.provider.model]);

  const currentGoal = async (tx: ReadTransaction) => {
    const [id] = await listFactIds(tx, { types: [goalType], order: 'created_desc', limit: 1, includeRetracted: true });
    const fact = id && (await storageRead(tx).fact(id, { mode: 'following' }).catch(() => undefined));
    const goal = fact && studyGoal(fact.value);
    return fact && goal?.status === 'active' && goal.text ? { id: fact.ref.id, rev: fact.ref.rev, text: goal.text } : undefined;
  };

  async function gateStatus(tx: ReadTransaction, force: boolean, at: number, revision?: number, signal?: AbortSignal) {
    if (signal?.aborted) return { blocked: 'yielded_to_foreground' as const, settings: null };
    if (await deps.carePause.paused(tx, at)) return { blocked: 'care_paused' as const, settings: null };
    if (force) return { blocked: null, settings: null };
    if (await scanForegroundActive(tx)) return { blocked: 'yielded_to_foreground' as const, settings: null };
    const settings = await currentResearchSettings(tx);
    if (settings?.enabled === false || (revision !== undefined && revision !== (settings?.revision ?? 0)))
      return { blocked: 'research_disabled' as const, settings };
    return { blocked: null, settings };
  }

  const live = async (tx: ReadTransaction, force: boolean, at: number, revision?: number, signal?: AbortSignal) => {
    const { blocked } = await gateStatus(tx, force, at, revision, signal);
    if (blocked) throw new RequestError(409, GATE_MESSAGES[blocked] ?? '后台状态已变更。', blocked);
  };

  const verifyTeachingFact = async (read: ReturnType<typeof createAuthorizedFactReader>, learner: LearnerId, fact: FactSnapshot) => {
    if (fact.type === 'content.knowledgeEdge') await verifyKnowledgeEdge({ learner, read }, parseKnowledgeEdge(fact.value));
    else {
      const basis = [{ id: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, type: fact.type }];
      await checkQuestionTeachingSources(read, { basis });
    }
  };

  const recheckFacts = (tx: ReadTransaction, facts: Iterable<FactSnapshot>, maySend: (fact: FactSnapshot) => boolean) =>
    recheckFactBasis(tx, 'teaching', facts, maySend, {
      message: '学习依据已变更。',
      check: (read, cur) => verifyTeachingFact(read, tx.learner, cur),
    });

  async function publishBackgroundTextbook(
    creation: ReturnType<typeof planMaintenanceActions>['textbookCreations'][number],
    ctx: {
      contextTrigger: string; goal: Awaited<ReturnType<typeof currentGoal>>;
      snap: Awaited<ReturnType<typeof loadAuthorizedRecordFlowSnapshot>>['snap'];
      snapshots: ReadonlyMap<string, FactSnapshot>; provider: ProviderSettings;
      nowMs: number; timeZone: string; clock: () => Date; signal?: AbortSignal | undefined;
      modelCall: ModelCallFn; purposeFor: (ids: readonly string[], requireNonEmpty?: boolean) => 'teaching' | 'storage';
      failureCodes: string[];
    },
  ): Promise<boolean> {
    const { contextTrigger, goal, snap, snapshots, provider, nowMs, timeZone, clock, signal, modelCall, purposeFor, failureCodes } = ctx;
    const authorEffect = await modelCall(
      `author-textbook:${creation.dedupKey}`,
      { creation: creation.dedupKey, title: creation.title, conceptIds: creation.conceptIds, startedAtMs: nowMs },
      async effectId => {
        const conceptId = creation.conceptIds[0];
        const { heldFactIds, assembledContext } = await host.snapshot(async tx => ({
          heldFactIds: await listMemoryHolds(tx),
          assembledContext: await createLearnerContextAssembler(tx).assemble({
            surface: 'faculty_orchestrator', privacyProfile: 'standard', purposeMask: ['background-research'],
            query: creation.title, ...(conceptId ? { anchorIds: [conceptId] } : {}),
            recipientCheck: async () => true, now: new Date(nowMs).toISOString(), timeZone, blindRehearsal: true,
          }),
        }));
        const goalBasis =
          contextTrigger === 'empty_textbook_bootstrap' && goal ? { id: goal.id, title: creation.title, text: goal.text } : undefined;
        const authoringCtx = buildAuthoringBasis({
          topic: creation.title, ...(conceptId ? { conceptId } : {}), mode: creation.mode,
          snap, heldFactIds, assembledContext, ...(goalBasis ? { goalBasis, bootstrapSkeleton: true } : {}),
        });
        if (!authoringCtx.hasSufficientBasis) {
          failureCodes.push(`author_basis_${authoringCtx.emptyReason ?? 'insufficient'}`);
          return null;
        }
        const authored = await (deps.authorTextbook ?? authorTextbookWithModel)(authoringCtx, {
          mode: creation.mode, provider, requestId: effectId, ...(signal ? { signal } : {}),
        });
        return {
          draft: authored.draft as unknown as Json,
          witnesses: [
            ...new Set([
              ...creation.conceptIds, ...creation.target.sourceIds,
              ...authoringCtx.witnessFactIds, ...authoringCtx.sourceSnippets.map(s => s.id),
            ]),
          ],
        };
      },
    );
    if (authorEffect?.outcome !== 'ok') {
      failureCodes.push(authorEffect?.code ?? 'author_effect_unknown');
      return false;
    }
    if (!authorEffect.value) {
      if (!failureCodes.some(c => c.startsWith('author_basis_'))) failureCodes.push('author_empty_result');
      return false;
    }
    const authored = authorEffect.value as { draft: TextbookBuildArg['draft']; witnesses: readonly string[] };
    const witnesses = authoringWitnesses(snapshots, authored.witnesses);
    try {
      const { commands: [create, ...edges] } = await buildAuthoredTextbookCommands({
        requestId: stableId('background-textbook', creation.dedupKey),
        draft: authored.draft,
        purpose: purposeFor(witnesses.map(w => w.id), true),
        context: {
          hasSufficientBasis: true, topic: creation.title, conceptIds: creation.conceptIds,
          ...(creation.conceptIds[0] ? { conceptId: creation.conceptIds[0] } : {}), witnesses,
        },
      });
      const at = clock().getTime();
      const outcome = await host.lockedTx(async tx => {
        await live(tx, false, at, undefined, signal);
        await recheckFacts(tx, snapshots.values(), () => true);
        const current = creation.target.goalId ? await currentGoal(tx) : undefined;
        if (creation.target.goalId && (current?.id !== creation.target.goalId || current?.rev !== creation.target.goalRevision))
          return 'goal_changed' as const;
        const label = 'background-textbook-created-v1';
        const goalKey = stableId('textbook-goal', creation.target.goalId ?? creation.target.conceptIds[0]!);
        const dayStart = new Date(at).setHours(0, 0, 0, 0);
        const todayCreated = (await listEffectRows(tx, { label })).filter(row => {
          const rawAt = isRecord(row.result) ? row.result.at : undefined;
          const recordedAt = typeof rawAt === 'number' ? rawAt : typeof rawAt === 'string' ? Number(rawAt) : Number.NaN;
          return Number.isFinite(recordedAt) && recordedAt >= dayStart;
        });
        if (todayCreated.length >= 3 || todayCreated.some(row => isRecord(row.result) && String(row.result.goal ?? '') === goalKey))
          return 'daily_cap_or_duplicate' as const;
        if (!create || create.type !== 'content.createTextbookPage') return 'missing_create_command' as const;
        const { page, ...input } = create.input as JsonObject;
        const id = commandId(stableId('knowledge-maintenance-tbc', creation.dedupKey));
        const receipt = await runCmd(
          create.type, id,
          { ...input, page: { ...(page as JsonObject), updateSource: creation.target.reason }, authoredEdges: edges.map(e => e.input) },
          tx,
        );
        if (receipt.state !== 'done') return `receipt_${receipt.state}` as const;
        await tx.withLearnerWrite(tick =>
          recordCompletedEffect(tx, tick, {
            ownerKind: 'session', ownerId: id, stepKey: 'create', label, input: {}, result: { goal: goalKey, at },
          }),
        );
        return 'published' as const;
      });
      if (outcome === 'published') return true;
      failureCodes.push(`textbook_publish_${outcome}`);
    } catch (error) {
      failureCodes.push(`textbook_publish_error:${publishErrorCode(error)}`);
    }
    return false;
  }

  const run = async (
    options: { force?: boolean; requestId?: string; now?: () => Date; signal?: AbortSignal; eventTrigger?: MaintenanceEventTrigger } = {},
  ) => {
    const clock = options.now ?? now;
    const force = options.force === true;
    const { signal, eventTrigger } = options;
    const requestId = options.requestId?.trim() || undefined;
    const nowMs = clock().getTime();
    const readPurpose = 'teaching';
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    const currentDate = new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date(nowMs));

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
      const { blocked, settings } = await gateStatus(tx, force, nowMs, undefined, signal);
      if (blocked) return skipMaintenance(blocked);
      const [{ snap, snapshots }, stickyIds] = await Promise.all([
        loadAuthorizedRecordFlowSnapshot(tx, {
          purpose: readPurpose,
          maySend,
          include: async (txInner, fact) => {
            if (
              !force &&
              ((fact.type === 'activity.studyTurn' && !turnAllowsBackgroundUnderstanding(fact)) ||
                (fact.type === workbookAttemptType && !fact.purpose.includes(researchPurpose)))
            )
              return false;
            await verifyTeachingFact(createAuthorizedFactReader(txInner, 'teaching', maySend), txInner.learner, fact);
            return true;
          },
        }),
        scanStickyFactIds(tx),
      ]);
      const conceptUses = new Map<string, MaintenanceConceptUse>(
        [...snapshots].map(([id, s]) => [id, { id, rev: s.ref.rev, accessEpoch: s.accessEpoch }]),
      );
      const teachingIds = new Set<string>([...snapshots].filter(([, s]) => purposeAllows(s.purpose, 'teaching')).map(([id]) => id));
      const history = summarizeMaintenanceHistory(
        await listEffectRows(tx, { label: MAINTENANCE_LABEL, state: 'done', order: 'ended_desc', limit: 24 }),
        currentDate,
        timeZone,
      );
      const { latest: last, lastRes, lastTrigger, runsToday, idleRunsToday, consecutiveIdleRuns } = history;
      const flow = extractMaintenanceInputFromFlow(snap, {
        currentDate, nowMs, lastRunAtMs: lastRes?.ranAtMs ?? null, lastRunTick: last?.endedTick ?? null,
        accessEpochs: new Map([...snapshots].map(([id, s]) => [id, s.accessEpoch])),
      });
      const goal = await currentGoal(tx);
      const shelfEmpty = !(await listFactIds(tx, { types: [textbookPageType], purpose: 'storage', limit: 1 })).length;
      const textbookTarget = force ? undefined : chooseTextbookMaintenanceTarget(snap, flow, shelfEmpty, goal);
      const pace = settings?.pace ?? 'standard';
      const buildInput = {
        ...flow,
        runsToday,
        idleRunsToday,
        consecutiveIdleRuns,
        ...(lastTrigger ? { lastTrigger } : {}),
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
              idleCooldownMs: DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS * (pace === 'gentle' ? 2 : pace === 'active' ? 0.5 : 1),
            },
      );
      if (!context) return skipMaintenance('no_maintenance_needed');
      return {
        ran: true as const, context, goal, conceptUses, teachingIds, snapshots, stickyIds, snap,
        gardenCandidates: await collectGardenCandidates(tx, snapshots, teachingIds, force, maySend),
        lastBasisDigest: lastRes?.basisDigest ?? null,
        lastZeroOutputStreak: typeof lastRes?.zeroOutputStreak === 'number' ? lastRes.zeroOutputStreak : 0,
        settingsRevision: settings?.revision ?? 0,
      };
    });

    if (prepared.ran === false) return prepared;
    const {
      context, goal, lastBasisDigest, lastZeroOutputStreak, conceptUses, teachingIds,
      snapshots, stickyIds, gardenCandidates, snap, settingsRevision,
    } = prepared;
    const gardenUsage = { inputTokens: 0, outputTokens: 0, durationMs: 0 };
    const failureCodes: string[] = [];
    const runKey = requestId ? stableId('knowledge-maintenance-run', requestId) : `${currentDate}:${nowMs}:${randomUUID()}`;
    const counts = { ...ZERO_COUNTS };

    const modelCall: ModelCallFn = async (step, input, invokeModel) => {
      const authorize = async (tx: ReadTransaction) => {
        await live(tx, force, clock().getTime(), settingsRevision, signal);
        if (providerStamp !== stamp(await resolve(force))) throw new RequestError(409, '模型接收方已变更。', 'provider_not_authorized');
        await recheckFacts(tx, snapshots.values(), maySend);
      };
      let value: Json | undefined;
      const failure: { current?: EndpointFailure } = {};
      try {
        const ownerId = force || requestId
          ? `maintenance:${runKey}`
          : `maintenance:idle:${Math.floor(clock().getTime() / 300_000)}`;
        const status = preparing
          ? {
              expiresAtMs: Date.now() + 90_000,
              data: {
                ...preparing, title: '',
                witnesses: authoringWitnesses(snapshots, [...preparing.conceptIds, ...preparing.sourceIds]).map(
                  ({ id, rev, accessEpoch }) => ({ id, rev: rev!, accessEpoch: accessEpoch! }),
                ),
              },
            }
          : undefined;
        const meta = {
          learner: host.learner, ownerKind: 'session' as const, ownerId, stepKey: step,
          label: MAINTENANCE_CALL_LABEL, input, ...(status ? { status } : {}),
        };
        const effect = await runEffect(
          db,
          meta,
          async (id, checkDispatch) => {
            value = await confirmedEndpointCall(
              db, checkDispatch, snapshots.values(), maySend, () => invokeModel(id), failure, host.learner, readPurpose, authorize,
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
          status: 409, message: '学习依据或后台状态已变更。',
          code: error instanceof RequestError ? (error.responseCode ?? 'basis_stale') : 'basis_stale',
        };
      }
      const code = failure.current?.code ?? 'effect_outcome_unknown';
      const outcome = UNAVAILABLE_CODES.has(code) ? 'unavailable' : 'failed';
      return { outcome, code, message: failure.current?.message ?? '后台模型未给出确定回执。' };
    };

    if (context.textbookTarget) preparing = context.textbookTarget;
    const runAgent = deps.agent ?? proposeKnowledgeMaintenanceWithAgent;
    const agentEffect = await modelCall('agent', { trigger: context.trigger, force, currentDate }, id =>
      runAgent(context, { provider, requestId: id, ...(signal ? { signal } : {}) }) as Promise<Json>,
    );
    if (!agentEffect) return skipMaintenance('effect_outcome_unknown');
    if (agentEffect.outcome !== 'ok') {
      if (!force) return skipMaintenance(agentEffect.code);
      throw new RequestError(
        agentEffect.outcome === 'unavailable' ? 503 : 502,
        agentEffect.message,
        agentEffect.outcome === 'unavailable' ? 'model_unavailable' : agentEffect.code,
      );
    }

    const result = agentEffect.value as Awaited<ReturnType<typeof runAgent>>;
    const plan = planMaintenanceActions(result.proposal, context, {
      conceptUses, pageUses: conceptUses, purpose: force ? 'teaching' : 'storage',
    });
    const snapshotsForIds = (ids: Iterable<string>) =>
      [...new Set(ids)].map(id => {
        const found = snapshots.get(id);
        if (!found) throw new RequestError(409, '学习依据已变更。', 'basis_stale');
        return found;
      });
    const commitWithBasis = (basisFacts: Iterable<FactSnapshot>, type: string, id: ReturnType<typeof commandId>, input: Json) =>
      host.lockedTx(async tx => {
        await live(tx, force, clock().getTime(), settingsRevision);
        await recheckFacts(tx, basisFacts, maySend);
        return runCmd(type, id, input, tx, readPurpose);
      });
    const purposeFor = (ids: readonly string[], requireNonEmpty = false): 'teaching' | 'storage' =>
      force || ((!requireNonEmpty || ids.length > 0) && ids.every(id => teachingIds.has(id))) ? 'teaching' : 'storage';

    for (const edge of plan.edgeProposals) {
      const edgeIds = [edge.fromId, edge.toId, ...edge.payload.edge.sourceUses.map(u => u.id)];
      const saved = await commitWithBasis(
        snapshotsForIds(edgeIds), edge.commandType, commandId(stableId('knowledge-maintenance', edge.dedupKey)),
        { id: factId(stableId('knowledge-maintenance-edge', edge.dedupKey)), ...edge.payload, purpose: purposeFor(edgeIds) },
      ).catch(() => undefined);
      if (saved?.state === 'proposed') counts.proposedEdges += 1;
    }

    for (const update of plan.textbookUpdates) {
      if (!force && context.textbookTarget?.pageId !== update.pageId) continue;
      const saved = await host
        .lockedTx(async tx => {
          const target = context.textbookTarget;
          await live(tx, !target, clock().getTime());
          await recheckFacts(tx, snapshots.values(), () => true);
          const page = snapshots.get(update.pageId);
          if (!page || page.type !== textbookPageType) return false;
          const protectedPage = !target || !(await isUneditedCompanionDraft(tx, page.ref.id));
          const basisIds = target
            ? [...target.conceptIds, ...target.sourceIds]
            : update.basis.map(u => u.id).filter(id => id !== update.pageId);
          const proposal = await buildCompanionTextbookRevisionProposal(
            { id: page.ref.id, rev: page.ref.rev, ...textbookPageFrom(page) },
            { ...update, basis: authoringWitnesses(snapshots, basisIds) },
          );
          const receipt = await runCmd(
            protectedPage ? proposal.type : 'content.reviseTextbookDraft',
            commandId(stableId('knowledge-maintenance-tb', proposal.key)),
            { ...proposal.input, ...(target ? { updateSource: target.reason } : {}) },
            tx,
          );
          return receipt.state === 'done' || receipt.state === 'proposed';
        })
        .catch(() => false);
      if (saved) counts.proposedTextbookUpdates += 1;
    }

    if (plan.textbookCreations[0]) {
      const published = await publishBackgroundTextbook(plan.textbookCreations[0], {
        contextTrigger: context.trigger, goal, snap, snapshots, provider,
        nowMs, timeZone, clock, signal, modelCall, purposeFor, failureCodes,
      });
      if (published) counts.authoredTextbookPages += 1;
    }
    preparing = undefined;

    if (plan.prepNote && failureCodes.length === 0 && (force || lastBasisDigest !== context.basisDigest)) {
      const prep = plan.prepNote;
      const candidatePrepId = factId(stableId('knowledge-maintenance-prep', prep.dedupKey));
      const saved = await commitWithBasis(
        prep.basis.length ? snapshotsForIds(prep.basis.map(u => u.id)) : [...snapshots.values()],
        'activity.saveWorkspaceEntry',
        commandId(stableId('knowledge-maintenance-prep-cmd', prep.dedupKey)),
        {
          id: candidatePrepId,
          purpose: purposeFor(prep.basis.map(u => u.id)),
          entry: {
            kind: 'page', title: prep.title, tags: ['maintenance', 'prep-note'], links: [],
            body: `${prep.summary}\n\n${prep.actionSteps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`.trim(),
          },
          basis: prep.basis.map(u => ({ id: u.id, rev: u.rev, epoch: u.accessEpoch })),
        },
      ).catch(() => undefined);
      if (saved?.state === 'done') counts.prepNoteId = candidatePrepId;
    }

    const verifyQuestion = deps.verifyQuestion ?? verifyAuthoredQuestionDraft;
    for (const draft of plan.questionDrafts) {
      const draftWitnesses = authoringWitnesses(snapshots, [draft.conceptId]);
      if (!draftWitnesses.length) continue;
      const verEff = await modelCall(`verify:${draft.dedupKey}`, { draft: draft.dedupKey }, id => {
        const q = { title: draft.prompt.slice(0, 80), prompt: draft.prompt, answer: draft.answer };
        return verifyQuestion(q, { provider, requestId: id }) as unknown as Promise<Json>;
      });
      const verification = verEff?.outcome === 'ok' ? (verEff.value as Awaited<ReturnType<typeof verifyQuestion>>) : undefined;
      if (verification?.status !== 'verified') continue;
      try {
        const { commands } = await buildAuthoredQuestionCommands({
          requestId: draft.dedupKey, mode: 'concept_gap', purpose: force ? 'teaching' : 'storage',
          drafts: [{ ...draft, conceptIds: [draft.conceptId], variantRationale: draft.rationale, verification }],
          witnesses: draftWitnesses, conceptIds: [draft.conceptId],
        });
        for (const cmd of commands) {
          const res = await runCmd(cmd.type, commandId(stableId('knowledge-maintenance-q', draft.dedupKey, cmd.key)), cmd.input);
          if (cmd.type === 'content.saveQuestion' && res.state === 'done') counts.authoredQuestions += 1;
        }
      } catch {
        /* ignore single authored question failure */
      }
    }

    const addons =
      counts.authoredTextbookPages || counts.proposedTextbookUpdates || context.textbookTarget
        ? EMPTY_ADDONS
        : await runLivingMineMaintenanceAddons({
            snapshots, stickyIds, purpose: readPurpose, teachingIds, nowMs,
            witnesses: ids => authoringWitnesses(snapshots, ids), modelCall,
            executeCommand: (key, type, input) => runCmd(type, commandId(key), input),
            compressionPurpose: force ? 'teaching' : 'storage',
            compress: (c, opts) => (deps.compressEmergencyCard ?? compressChapterEmergencyCard)(c, { provider, requestId: opts.requestId }),
            reinterpret: (e, opts) =>
              (deps.reinterpretAttempts ?? runRetroactiveReinterpretation)(e, { provider, requestId: opts.requestId }),
            buildCommands: buildAuthoredTextbookCommands,
          });
    const completedAttempts = new Set<string>();
    if (addons.liveOverlayProposals.length) {
      const companion = await studioModule('companion');
      await host.lockedTx(async tx => {
        await live(tx, force, clock().getTime(), settingsRevision, signal);
        await recheckFacts(tx, snapshots.values(), maySend);
        const sticky = await scanStickyFactIds(tx);
        const propose = host.boundHandler([companion], hooks, tx);
        for (const [idx, proposal] of addons.liveOverlayProposals.entries()) {
          const attemptId = proposal.attemptId;
          if (typeof attemptId !== 'string' || sticky.has(attemptId)) continue;
          const id = factId(stableId('live-overlay-proposal', runKey, String(idx)));
          const key = commandId(stableId('live-overlay-cmd', runKey, String(idx)));
          const prior = (await readRecordedCommand(tx, key))?.input as { input?: { data?: { createdAt?: string } } } | undefined;
          const createdAt = prior?.input?.data?.createdAt ?? new Date(nowMs).toISOString();
          const receipt = await propose({
            actor: 'companion', purpose: readPurpose, type: 'companion.proposeLiveOverlay', id: key,
            input: { id, data: { ...proposal, runKey, createdAt } as Json },
          });
          if (receipt.state !== 'done' || !receipt.wrote.some(r => r.id === id)) throw new Error('再解读提议未保存。');
          completedAttempts.add(attemptId);
        }
      });
    }
    const progress = { compressedEmergencyCards: addons.compressedEmergencyCards, reinterpretedAttempts: completedAttempts.size };

    const gardenMeta = deps.gardenMeta ?? gardenQuestionMetadataWithModel;
    for (const selected of selectQuestionsForMetaGardening(gardenCandidates, { requireTeaching: force, limit: 2 })) {
      const candidate = selected.candidate as GardenCandidateWithSol;
      const key = stableId('knowledge-maintenance-garden', candidate.id, String(candidate.rev), String(candidate.metaRev ?? 0));
      const metaInput = { questionId: candidate.id, rev: candidate.rev, metaRev: candidate.metaRev ?? 0 };
      const eff = await modelCall(`garden:${key}`, metaInput, requestId =>
        gardenMeta(
          {
            questionId: candidate.id, title: candidate.title, prompt: candidate.prompt,
            ...(candidate.answer ? { answer: candidate.answer } : {}),
            ...(candidate.rubric ? { explanation: candidate.rubric } : {}),
            gaps: selected.gaps, lockedStickyFields: selected.lockedStickyFields,
            sourceRef: JSON.stringify({
              v: 1, fact: { id: candidate.id, rev: candidate.rev, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' },
            }),
          },
          { provider, requestId },
        ) as Promise<Json>,
      ).catch(() => undefined);
      if (eff?.outcome !== 'ok') continue;
      const suggestion = eff.value as Awaited<ReturnType<typeof gardenMeta>>;
      const prop = buildQuestionMetaGardeningProposal(
        candidate, suggestion.draft, ...(candidate.metaRev === undefined ? [] : [{ expectedMetaRev: candidate.metaRev }]),
      );
      const res =
        prop && (await runCmd('content.proposeQuestionMeta', commandId(stableId(key, prop.key)), prop.input).catch(() => undefined));
      gardenUsage.inputTokens += suggestion.usage.inputTokens ?? 0;
      gardenUsage.outputTokens += suggestion.usage.outputTokens ?? 0;
      gardenUsage.durationMs += suggestion.usage.durationMs;
      if (res?.state === 'proposed') counts.gardenedQuestionMeta += 1;
    }

    const durableOutputs =
      counts.proposedEdges + counts.proposedTextbookUpdates +
      counts.authoredTextbookPages + counts.authoredQuestions + counts.gardenedQuestionMeta +
      progress.compressedEmergencyCards + progress.reinterpretedAttempts;
    const hadSubstantiveProgress = durableOutputs > 0 && failureCodes.length === 0;
    const zeroOutputStreak = hadSubstantiveProgress ? 0 : lastBasisDigest === context.basisDigest ? lastZeroOutputStreak + 1 : 1;
    const { model, reportedModel, inputTokens, outputTokens, durationMs } = result.usage;
    const totalInputTokens = sumTokens(inputTokens, gardenUsage.inputTokens);
    const totalOutputTokens = sumTokens(outputTokens, gardenUsage.outputTokens);
    await host.tx(tx =>
      tx.withLearnerWrite(tick =>
        recordCompletedEffect(tx, tick, {
          ownerKind: 'session', ownerId: `maintenance:${runKey}`, stepKey: MAINTENANCE_LABEL,
          label: MAINTENANCE_LABEL, providerEffectId: `maintenance:${runKey}`,
          input: { trigger: context.trigger, force, currentDate, ...(eventTrigger ? { eventTrigger } : {}) },
          result: {
            model, ...(reportedModel ? { reportedModel } : {}),
            ...(totalInputTokens !== undefined ? { inputTokens: totalInputTokens } : {}),
            ...(totalOutputTokens !== undefined ? { outputTokens: totalOutputTokens } : {}),
            durationMs: durationMs + gardenUsage.durationMs, route: 'knowledge-maintenance', ranAtMs: nowMs,
            trigger: context.trigger, basisDigest: context.basisDigest, zeroOutputStreak, failureCodes,
            ...(failureCodes[0] ? { failureReason: failureCodes[0] } : {}),
            ...(eventTrigger ? { eventTrigger } : {}), ...counts, ...progress,
          } as Json,
        }),
      ),
    );
    return {
      ran: true as const, reason: context.trigger, basisDigest: context.basisDigest, zeroOutputStreak, failureCodes,
      rationale: plan.rationale, ...counts,
      ...progress,
    };
  };

  const runGuarded = (options?: Parameters<typeof run>[0]) =>
    inFlight
      ? Promise.resolve(skipMaintenance('in_progress'))
      : ((inFlight = true),
        withActivityProgressPulse(() => run(options), { ...(options?.signal ? { signal: options.signal } : {}) }).finally(() => {
          inFlight = false;
          preparing = providerStamp = undefined;
        }));

  const triggerForEvent = (eventKind: MaintenanceEventTrigger): void => {
    const nextKind = pendingTriggerKind === 'goal_established' ? 'goal_established' : eventKind;
    clearPendingTrigger();
    pendingTriggerKind = nextKind;
    pendingTriggerTimer = setTimeout(
      () => {
        const kind = pendingTriggerKind ?? eventKind;
        clearPendingTrigger();
        if (deps.scheduleTrigger) deps.scheduleTrigger(kind);
        else void runGuarded({ force: false, eventTrigger: kind }).catch(() => undefined);
      },
      deps.eventDebounceMs ?? (nextKind === 'goal_established' ? 2_000 : 4_000),
    );
    pendingTriggerTimer.unref?.();
  };

  return {
    run: runGuarded,
    async reviewLift(signal: AbortSignal) {
      signal.throwIfAborted();
      const at = now();
      const allowed = await host.snapshot(async tx => {
        const { blocked, settings } = await gateStatus(tx, false, at.getTime());
        return !blocked && settings?.enabled === true;
      });
      const results = allowed ? ((await deps.runLift?.(at.toISOString(), signal)) ?? []) : null;
      return signal.aborted ? null : results;
    },
    triggerForEvent,
    notifyFactsChanged: (changes: readonly { readonly factType: string; readonly kind: string }[]) => {
      const kind = classifyMaintenanceEventFromChanges(changes);
      if (kind) triggerForEvent(kind);
      return kind;
    },
    dispose: clearPendingTrigger,
    shouldAutoDispatch: () =>
      inFlight
        ? Promise.resolve(false)
        : host.snapshot(async tx => {
            const { blocked } = await gateStatus(tx, false, now().getTime());
            if (blocked) return false;
            return (await listFactIds(tx, { types: ['content.asset'], purpose: 'teaching', limit: 1 })).length > 0;
          }),
    shelf: (empty: boolean) =>
      host.snapshot(async tx => {
        const enabled = (await currentResearchSettings(tx))?.enabled ?? true;
        const { snap, snapshots } = await loadAuthorizedRecordFlowSnapshot(tx, { purpose: 'teaching' });
        const flow = extractMaintenanceInputFromFlow(snap, { nowMs: now().getTime(), currentDate: '' });
        const goal = await currentGoal(tx);
        const concepts = textbookMaintenanceTopics(flow, goal);
        const status = (await readActiveEffectStatus(tx, MAINTENANCE_CALL_LABEL, Date.now())) as unknown as
          | (TextbookMaintenanceTarget & { witnesses: ReturnType<typeof authoringWitnesses> })
          | undefined;
        const target = status?.witnesses.every(
          w => snapshots.get(w.id)?.ref.rev === w.rev && snapshots.get(w.id)?.accessEpoch === w.accessEpoch,
        )
          ? status
          : undefined;
        const title = target && snap.factsById.get(target.conceptIds[0]!) && concepts.find(c => c.id === target.conceptIds[0])?.title;
        const visible =
          enabled && title && (!target?.goalId || (target.goalId === goal?.id && target.goalRevision === goal?.rev)) &&
          !(await deps.carePause.paused(tx));
        return {
          enabled,
          hasLearningBasis: Boolean(
            goal || concepts.length || snap.factsById.size ||
              (await listFactIds(tx, { types: ['activity.textMaterial', 'capture.source'], purpose: 'storage', limit: 1 })).length,
          ),
          recommendedTopics: empty ? concepts.slice(0, 4).map(({ id, title: conceptTitle }) => ({ id, title: conceptTitle })) : [],
          preparing: visible ? { title, reason: target!.reason } : null,
        };
      }),
  };
}
