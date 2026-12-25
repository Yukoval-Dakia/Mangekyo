import { offeringTools } from './offering-tools.ts';
import { observeExamTaper, scheduleMaintenance } from './event-hooks.ts';
import {
  schedule_agent_job, backgroundBlock, agentSources, quietReason, checkAgentSources, type AgentSource,
} from './schedule-agent-job.ts';
import { createHash } from 'node:crypto';
import { ProviderTransportFailure } from '@mangekyo/executor-llm-transport';
import { AgentError } from '@mangekyo/executor-agent-platform';
import { isLocalZeroCostProvider, runBackgroundSkill } from '@mangekyo/teaching/authoring-shared';
import {
  facultyCruiseSkill, type FacultyCruiseInput, type FacultyCruiseOutput, type FacultyDecisionOutput, type FacultyInquiryProposalOutput,
} from '@mangekyo/teaching/skills/faculty-orchestrator-skill';
import {
  reportActivityProgress, startOrWakeFacultyOrchestrator, withActivityProgressPulse,
  type FacultyOrchestratorRequest, type FacultyWakeEventKind, type LanePreemptionController,
} from '@mangekyo/temporal';
import type {
  FlywheelScheduleRequest, FlywheelStepOutcome, FlywheelTriggerKind, FlywheelWatchSpec, OrchestratorDecisionEnvelope,
} from '@mangekyo/kernel';
import {
  acknowledgeStartedWork, commandId, createAuthorizedFactReader, createCommandReadContext, factId, finishWork,
  isFactUnavailable, listFactIds, readAvailable, snapshotFactReaders,
  listEffectRows, newUlid, patchEffectResult, readFactRevHistory, recordCompletedEffect, runEffect, stableId as kernelStableId,
  type CommandHooks, type Db, type DbTransaction, type DurableJobHandler, type DurableJobManager,
  type FactId, type FactReadOptions, type FactSnapshot, type Json,
  type ReadContext, type ReadTransaction, type WorkRef, workerStorage,
} from '@mangekyo/kernel/host-api';
import type { LoadedModule } from '@mangekyo/kernel/host-api';
import {
  DREAMING_ZERO_EFFECT_BREAKER_STRIKES, entropyWeight as weightFor, netEntropyReduction, rankEntropyDebts,
  zeroEffectCircuitState, type DataEntropyDimension, type DreamingNetEntropyStats, type EntropyDebtItem,
  type ZeroEffectOutcome,
} from '@mangekyo/module-companion/views/data-entropy';
import { beatBudgetSplit, type CadenceBeat } from '@mangekyo/module-companion/views/faculty-overview';
import { inquiryBacklogEntry, inquiryBacklogEntryType, proposeInquiryCommand } from '@mangekyo/module-companion/views/inquiry-backlog';
import {
  orchestratorWatch, orchestratorWatchType, resolveOrchestratorWatchCommand, upsertOrchestratorWatchCommand,
  watchMatchesEvent, watchWakeAtMs,
} from '@mangekyo/module-companion/views/orchestrator-watch';
import {
  blackboardEntry, blackboardEntryType, dismissalIsActive, recordBlackboardCommand,
} from '@mangekyo/module-companion/views/research-blackboard';
import {
  directiveMatchesEvent, manageStandingDirectiveCommand, standingDirective,
  standingDirectiveType, type StandingDirective,
} from '@mangekyo/module-companion/views/standing-directive';
import { isoDayAt } from '@mangekyo/module-plan/views/today-extras';
import { openWitness } from '@mangekyo/module-learner/views/memory-evidence';
import {
  governPlaybookCommand, openReflection, playbook, playbookType, playbookValidUntil, retirePlaybookCommand, statusFromLift,
} from '@mangekyo/module-learner/views/playbook';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { ExternalSourceRecipient } from '../core/context.ts';
import { checkStudioExternalFact, createStudioExternalSourceGuard } from '../core/external-source-host.ts';
import { parseTextbookBasis } from '@mangekyo/module-content/views/asset-contract';
import { parseKnowledgeEdge, verifyKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { knowledgeNameId, knowledgeNameType, parseKnowledgeName } from '@mangekyo/module-content/views/knowledge-entity';
import { questionStateType, readQuestionState } from '@mangekyo/module-content/views/question-state';
import {
  clientRequest, confirmedEndpointCall, isRequestError, requestError, resolveAuthorizedProvider, runAuthorizedModelRoute,
} from '../core/endpoint-kit.ts';
import type { FacultySpendReservation } from '../core/faculty-model-budget.ts';
import { runDurableEndpointEffect } from '../core/http-kit.ts';
import { stableId, studioHost, studioLearner, ulidExact } from '../core/identity.ts';
import { readPlaybookEvidence } from '../knowledge/learner-context.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import type { FacultyDraft, FacultyReviewPort } from './faculty-artifacts.ts';
import type { OfferingArtifactAdapter } from './offering-artifacts.ts';
import { recordOfferingAccounting, registerPreparedOffering } from './offering-reconciliation.ts';
import {
  COALESCED_WAKE_PREFIX,
  coalescedWakeRetryAfterMs,
  facultyEvents,
  isFacultyWakeEventKind,
  markWakeDispatched,
  readFacultyWakeEvent,
  readWakeThrottleRecord,
} from './faculty-wake.ts';
import {
  advanceOrchestratorSession,
  readOrchestratorSession,
  readSessionEnvironmentSnapshot,
  resetOrchestratorSessionForCarePause,
  writeOrchestratorSession,
} from './orchestrator-session.ts';
import { dispatchFacultySignals } from './faculty-signals.ts';
import {
  isRecord, listLiveFacts, MS_PER_DAY, openTrackedSource, parseLiveFacts, recheckFactBasis, trySync,
} from './research-shared.ts';
import { openDirectiveActions } from './standing-mandates.ts';
import { currentResearchSettings } from '../knowledge/research-settings.ts';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { createBoundedEvidenceReadTool, createReadOnlySandboxTool } from './wave-c-bounded-evidence.ts';
import { consumeInquiryBacklog } from './wave-c-semantic-gardening.ts';
import {
  arbitrateDreamingProposals, DREAM_INQUIRY_PREFIX, dreamingDedupKey, executeDreamingCycle,
  FACULTY_DREAMING_EFFECT_LABEL, selectDreamingCandidates,
  type DreamingAdvisory, type DreamingCandidate, type DreamingCycleResult, type DreamingTerminalState,
} from './faculty-dreaming.ts';

export {
  arbitrateDreamingProposals, dreamingDedupKey, FACULTY_DREAMING_EFFECT_LABEL, selectDreamingCandidates,
  type DreamingAdvisory, type DreamingCandidate, type DreamingCycleResult, type DreamingTerminalState,
};

export { resolveCruiseBudgetUsd } from './faculty-budget.ts';

export { standingDirectiveType };

export { zeroEffectCircuitState, DREAMING_ZERO_EFFECT_BREAKER_STRIKES, netEntropyReduction };
export type { DreamingNetEntropyStats, ZeroEffectOutcome };
export type DreamingFailureRecord = { readonly failed: boolean; readonly atMs: number };

const WIKI_LINT_INQUIRY_KINDS = {
  contradiction: 'resolve_textbook_contradiction',
  orphan_page: 'revive_orphaned_knowledge',
  coverage_gap: 'free_exploration',
  dead_citation: 'free_exploration',
} as const;
export const wikiLintFindingToInquiryKind = (finding: keyof typeof WIKI_LINT_INQUIRY_KINDS) => WIKI_LINT_INQUIRY_KINDS[finding];

export function dreamingFailureCircuitState(failures: readonly DreamingFailureRecord[], nowMs: number) {
  const ordered = [...failures].sort((a, b) => b.atMs - a.atMs);
  let strikes = 0;
  for (const record of ordered) {
    if (!record.failed || strikes >= 3) break;
    strikes += 1;
  }
  if (strikes < 3) return { open: false, strikes, cooldownUntilMs: null as number | null };
  const cooldownUntilMs = (ordered[0]?.atMs ?? nowMs) + Math.min(24 * 60 * 60_000, 60 * 60_000 * 2 ** (strikes - 3));
  return { open: cooldownUntilMs > nowMs, strikes, cooldownUntilMs };
}

export function dreamingAdmission(input: {
  readonly zeroEffectOutcomes: readonly ZeroEffectOutcome[];
  readonly failures: readonly DreamingFailureRecord[];
  readonly nowMs: number;
}) {
  const zero = zeroEffectCircuitState(input.zeroEffectOutcomes, input.nowMs);
  if (zero.open)
    return { status: 'skip' as const, reason: 'zero_effect_circuit' as const, cooldownUntilMs: zero.cooldownUntilMs ?? input.nowMs };
  const failure = dreamingFailureCircuitState(input.failures, input.nowMs);
  return failure.open
    ? { status: 'skip' as const, reason: 'failure_circuit' as const, cooldownUntilMs: failure.cooldownUntilMs ?? input.nowMs }
    : { status: 'run' as const };
}

type TemporalClient = Parameters<typeof startOrWakeFacultyOrchestrator>[0];
type WatchRow = { readonly id: FactId; readonly rev: number; readonly watch: ReturnType<typeof orchestratorWatch> };
type FactRefLite = { readonly id: string; readonly rev: number; readonly type: string };
type NowDecision = Extract<FacultyDecisionOutput, { decision: 'Now' }>;
type WatchTrigger = Extract<FacultyDecisionOutput, { decision: 'Watch' }>['watchTrigger'];
type CruiseEffectResult =
  | { transportFailure: { code: 'provider_timeout' | 'provider_unavailable'; message: string; status: number | null } }
  | {
      output: FacultyCruiseOutput;
      usage: { reportedModel?: string };
      witnesses: { id: FactId; rev: number; epoch: string }[];
      mandates: { id: string; rev: number }[];
      dueWatches: { id: string; rev: number }[];
    };

export const FACULTY_CHILD_JOB_KIND = 'faculty_child';
export const FACULTY_CRUISE_EFFECT_LABEL = 'faculty-cruise-v1';
const FACULTY_CRUISE_MANDATES_EFFECT_LABEL = 'faculty-cruise-mandates-v1';
const PURPOSE = 'background-research';
const MAX_NOW = 4;
const EVENT_COOLDOWN_MS = 4 * 60 * 60_000;
const EVENT_WAKE_OWNER = stableId('faculty-event-wake');
const EVENT_WAKE_LABEL = 'faculty-event-wake-v1';
const MATCHED_WAKE_LABEL = 'faculty-matched-wake-v1';
const BEAT_RECHECK_MS: Record<CadenceBeat, number> = { fast: 5 * 60_000, medium: 30 * 60_000, slow: MS_PER_DAY };
const mandateMarkCommandId = (id: string, runId: string) =>
  commandId(kernelStableId(manageStandingDirectiveCommand, stableId('mandate-execution', id, runId)));

export type FacultyFlywheelPort = { readonly schedule?: (request: FlywheelScheduleRequest) => Promise<boolean> };
export type FacultyChildStepInput = {
  readonly goal: string; readonly scopeKey: string; readonly budgetUsd: number; readonly cruiseKey: string;
  readonly targetArtifactId?: string; readonly targetKind?: 'textbook_page' | 'cheatsheet' | 'living_mine';
  readonly sources?: readonly AgentSource[];
  readonly livingMineKind?: 'emergency_card' | 'reinterpretation'; readonly needsBlindReview?: boolean;
  readonly zeroCostOnly?: boolean; readonly mandateId?: string; readonly mandateRev?: number; readonly retainedDraftId?: string;
};
export type FacultyChildExecutor = (
  step: FacultyChildStepInput, ctx: { readonly runId: string; readonly signal: AbortSignal },
) => Promise<{ readonly summary: string; readonly wroteFactRefs: readonly FactRefLite[]; readonly draft?: FacultyDraft }>;
export type FacultyPublishPort = (
  step: FacultyChildStepInput, draft: FacultyDraft,
  ctx: { readonly runId: string; readonly blindFindings: number; readonly signal: AbortSignal },
) => Promise<{ readonly wroteFactRefs: readonly FactRefLite[] }>;
export type FacultyOrchestratorDeps = {
  readonly db: Db; readonly modules: readonly LoadedModule[]; readonly jobs?: DurableJobManager; readonly hooks?: CommandHooks;
  readonly flywheel?: FacultyFlywheelPort; readonly childExecutor?: FacultyChildExecutor; readonly reviewChildArtifact?: FacultyReviewPort;
  readonly retainChildDraft?: (
    step: FacultyChildStepInput, draft: FacultyDraft, ctx: { runId: string; signal: AbortSignal },
  ) => Promise<string>;
  readonly publishChildArtifact?: FacultyPublishPort; readonly isResearchEnabled?: (tx: ReadTransaction) => Promise<boolean>;
  readonly loadProvider?: NonNullable<Parameters<typeof runAuthorizedModelRoute>[2]>['loadProvider'];
  readonly storeId?: string; readonly cruiseBudgetUsd?: number; readonly now?: () => number;
  readonly reserveSpend?: FacultySpendReservation;
  readonly offeringArtifacts?: OfferingArtifactAdapter;
  readonly externalSourceGuard?: ReturnType<typeof createStudioExternalSourceGuard>;
  readonly preemption?: LanePreemptionController;
  readonly shouldAutoDispatch?: () => Promise<boolean>;
};

const stableFactId = (...parts: string[]): FactId => factId(stableId(...parts));

export const classifyCruiseBeat = (hint: { readonly beat?: string; readonly eventKind?: string } | undefined): CadenceBeat =>
  hint?.beat === 'fast' || hint?.beat === 'medium' || hint?.beat === 'slow' ? hint.beat : hint?.eventKind ? 'fast' : 'medium';

export const toFlywheelWatchSpec = (
  t: WatchTrigger
    | { readonly kind: 'on_concept_independent_attempt'; readonly conceptIds: readonly string[]; readonly playbookId: string },
  expiresAtMs: number,
): FlywheelWatchSpec | null =>
  t.kind === 'on_concept_independent_attempt'
    ? {
        kind: 'on_concept_independent_attempt', conceptIds: t.conceptIds as readonly FactId[],
        playbookId: t.playbookId as FactId, expiresAtMs,
      }
    : t.kind === 'on_scheduled_reverify'
      ? { kind: 'on_scheduled_reverify', targetId: t.targetId as FactId, targetKind: t.targetKind, fireAtMs: t.fireAtMs }
      : null;

export function toOrchestratorDecisionEnvelope(d: FacultyDecisionOutput): OrchestratorDecisionEnvelope {
  if (d.decision === 'Now')
    return { decision: 'Now', dedupKey: d.dedupKey, budgetUsd: d.budgetUsd, ...(d.entrypoint ? { entrypoint: d.entrypoint } : {}) };
  if (d.decision === 'Watch') {
    const watchTrigger = toFlywheelWatchSpec(d.watchTrigger, d.expiresAtMs);
    return { decision: 'Watch', dedupKey: d.dedupKey, budgetUsd: 0, ...(watchTrigger ? { watchTrigger } : {}) };
  }
  return { decision: 'Dismiss', dedupKey: d.dedupKey, budgetUsd: 0, dismissReason: d.dismissReason, coolDownDays: d.coolDownDays };
}

export const conformFlywheelStepOutcome = (o: {
  readonly status: 'mutated' | 'watch_only' | 'dismissed' | 'no_op';
  readonly wroteFactRefs: readonly FactRefLite[];
  readonly watchTriggers?: readonly FlywheelWatchSpec[];
}): FlywheelStepOutcome => ({
  status: o.status,
  wroteFactRefs: o.wroteFactRefs
    .filter(r => typeof r.id === 'string' && Number.isSafeInteger(r.rev) && r.rev > 0 && typeof r.type === 'string')
    .map(r => ({ id: r.id as FactId, rev: r.rev, type: r.type })),
  ...(o.watchTriggers?.length ? { watchTriggers: o.watchTriggers } : {}),
});

const watchSubjects = ({ trigger }: WatchRow['watch']) => trigger.kind === 'on_scheduled_reverify' ? [trigger.targetId]
  : trigger.kind === 'on_concept_independent_attempt' ? [trigger.playbookId, ...trigger.conceptIds] : [];

// 旧的观察、冷却和待办可能只在去重键里保留了原始巡检对象。
const lintPrefixes = { orphan_page: 'dream-lint-orphan_page-', coverage_gap: 'dream-lint-coverage_gap-' };
function keySubjects(key: string) {
  const prefix = Object.values(lintPrefixes).find(p => key.startsWith(p));
  if (prefix) return [key.slice(prefix.length)];
  if (key.startsWith(DREAM_INQUIRY_PREFIX)) {
    const rest = key.slice(DREAM_INQUIRY_PREFIX.length);
    const sep = rest.indexOf('-');
    if (sep > 0 && rest.length > sep + 1) return [rest.slice(sep + 1)];
  }
  return ulidExact.test(key) ? [key] : [];
}

// Resolve dependencies before a row can influence a count, rank, dismissal or queue position.
async function subjectEvidence(tx: ReadTransaction, held: ReadonlySet<string>, ids: readonly string[]) {
  const reader = snapshotFactReaders(tx)(PURPOSE, f => !held.has(f.ref.id) && !isCuriosityIsolated(f));
  const unique = [...new Set(ids)].filter(id => !held.has(id) && ulidExact.test(id)).map(id => factId(id));
  if (unique.length) await reader.preloadFollowing(unique);
  const visible = new Map<string, FactSnapshot[]>();
  for (const id of unique) {
    const root = await readAvailable(() => reader.fact(id, { mode: 'following' }));
    if (!root) continue;
    const opened = new Map([[id, root]]);
    if (root.type === knowledgeNameType || root.type === questionStateType) {
      const name = root.type === knowledgeNameType ? trySync(() => parseKnowledgeName(root.value)) : undefined;
      const target = name?.entityId ?? (isRecord(root.value) && root.value.questionId);
      if (typeof target !== 'string' || !ulidExact.test(target)) continue;
      const entity = await readAvailable(() => reader.fact(factId(target), { mode: 'following' }));
      if (entity?.type !== 'content.asset' || !isRecord(entity.value)) continue;
      if (entity.value.kind !== (name?.kind ?? 'question')) continue;
      if (name) {
        if (id !== await knowledgeNameId(name.kind, name.normalized)) continue;
      } else {
        const state = await readQuestionState(reader, entity.ref.id).catch(() => undefined);
        if (id !== state?.snapshot.ref.id) continue;
      }
      opened.set(entity.ref.id, entity);
    }
    if (root.type === 'content.knowledgeEdge') {
      const edge = trySync(() => parseKnowledgeEdge(root.value));
      if (!edge || !await verifyKnowledgeEdge({ learner: tx.learner, read: reader }, edge).catch(() => undefined)) continue;
      const sources = await Promise.all(edge.sourceUses.map(use =>
        readAvailable(() => reader.fact(use.id, { mode: 'following' }))));
      if (edge.sourceUses.some((use, i) => sources[i]?.ref.rev !== use.rev ||
          sources[i]?.accessEpoch !== use.accessEpoch)) continue;
      for (const source of sources) if (source) opened.set(source.ref.id, source);
    }
    let valid = true;
    for (const f of opened.values()) {
      if (f.type === 'capture.source' &&
          !await readAvailable(async () => { await checkStudioExternalFact(tx, f, PURPOSE, () => true); return true; })) {
        valid = false;
        break;
      }
      const value = f.value;
      if (f.type === 'content.textbookPage' && isRecord(value) && value.archived === true) { valid = false; break; }
      if (!['content.asset', 'content.textbookPage'].includes(f.type) || !isRecord(value)) continue;
      const basis = trySync(() => parseTextbookBasis(value.basis ?? []));
      if (!basis) { valid = false; break; }
      for (const ref of basis) {
        const row = await readAvailable(() => reader.fact(ref.id, { mode: 'following' }));
        if (!row || row.type !== ref.type || row.ref.rev !== ref.rev || row.accessEpoch !== ref.epoch) {
          valid = false;
          break;
        }
        opened.set(row.ref.id, row);
      }
      if (!valid) break;
    }
    if (valid) visible.set(id, [...opened.values()]);
  }
  return visible;
}

async function withVisibleSubjects<T>(
  tx: ReadTransaction, held: ReadonlySet<string>, rows: readonly T[], references: (row: T) => readonly string[],
) {
  const candidates = rows.map(row => ({ ...row, subjects: references(row) }));
  const subjects = candidates.flatMap(r => r.subjects);
  const visible = await subjectEvidence(tx, held, subjects);
  return candidates.filter(r => r.subjects.every(id => id === 'question-corpus' || visible.has(id)));
}

async function listPendingWatches(tx: ReadTransaction, held: ReadonlySet<string>) {
  const rows = (await parseLiveFacts(tx, { types: [orchestratorWatchType], purpose: PURPOSE }, orchestratorWatch))
    .filter(r => !held.has(r.id) && r.parsed.status === 'pending');
  return withVisibleSubjects(tx, held, rows.map(({ id, rev, parsed: watch }) => ({ id, rev, watch })),
    r => [...watchSubjects(r.watch), ...keySubjects(r.watch.dedupKey)]);
}

async function listInquiryBacklog(tx: ReadTransaction, held: ReadonlySet<string>) {
  const rows = (await parseLiveFacts(tx, {
    types: [inquiryBacklogEntryType], purpose: PURPOSE, order: 'created_desc',
  }, inquiryBacklogEntry, { reverse: true })).filter(r => !held.has(r.id));
  const visible = await withVisibleSubjects(tx, held, rows.map(({ id, parsed }) => ({ id, ...parsed })),
    r => [...r.subjectIds, ...keySubjects(r.dedupKey)]);
  return visible.slice(0, 40);
}

async function listActiveDismissals(tx: ReadTransaction, held: ReadonlySet<string>, nowMs: number) {
  const rows = (await listLiveFacts(tx, {
    types: [blackboardEntryType], purpose: PURPOSE, jsonField: ['kind', 'dismissal'],
  })).flatMap(({ id, value }) => {
    const d = value as Record<string, unknown> | null;
    return (
      !held.has(id) && d && typeof d.summary === 'string' &&
      dismissalIsActive(typeof d.cooldownUntilMs === 'number' ? d.cooldownUntilMs : undefined, nowMs)
    )
      ? [{ id, key: d.summary.slice(0, 200) }] : [];
  });
  return withVisibleSubjects(tx, held, rows, row => keySubjects(row.key));
}

export async function scanDataEntropy(tx: ReadTransaction, nowMs: number): Promise<readonly EntropyDebtItem[]> {
  return scanVisibleEntropy(tx, await listMemoryHolds(tx), nowMs);
}

async function scanVisibleEntropy(
  tx: ReadTransaction, held: ReadonlySet<string>, nowMs: number, witnesses = new Map<FactId, FactSnapshot>(),
) {
  const items: EntropyDebtItem[] = [];
  const push = (dimension: DataEntropyDimension, subjectId: string, detail: string, ageDays = 0) =>
    items.push({ dimension, subjectId, detail, ageDays, weight: weightFor(dimension, ageDays) });
  const safeIds = async (q: Parameters<typeof listFactIds>[1]) =>
    (await listFactIds(tx, { ...q, purpose: PURPOSE })).filter(id => !held.has(id));
  const safeRows = async (q: Parameters<typeof listLiveFacts>[1]) =>
    (await listLiveFacts(tx, { ...q, purpose: PURPOSE })).filter(row => !held.has(row.id));
  const [conceptIds, nameIds, edges, pages, questionIds, stateRows] = await Promise.all([
    safeIds({ types: ['content.asset'], jsonField: ['kind', 'concept'] }), safeIds({ types: [knowledgeNameType] }),
    safeRows({ types: ['content.knowledgeEdge'] }), safeRows({ types: ['content.textbookPage'] }),
    safeIds({ types: ['content.asset'], jsonField: ['kind', 'question'] }), safeRows({ types: ['content.questionState'] }),
  ]);
  const visible = await subjectEvidence(tx, held, [
    ...conceptIds, ...nameIds, ...questionIds, ...[...edges, ...pages, ...stateRows].map(row => row.id),
  ]);
  const linked = new Set(edges.filter(row => visible.has(row.id)).flatMap(({ value }) => {
    const e = value as { from?: { sourceUse?: { id?: string } }; to?: { sourceUse?: { id?: string } } } | null;
    return [e?.from?.sourceUse?.id, e?.to?.sourceUse?.id].filter((id): id is string => typeof id === 'string');
  }));
  for (const id of [...conceptIds, ...nameIds].filter(id => visible.has(id) && !linked.has(id)).slice(0, 12))
    push('orphan_knowledge_nodes', id, '图谱节点没有任何知识边连接');
  for (const r of pages.filter(row => visible.has(row.id))
    .map(r => ({
      id: r.id, title: (r.value as { title?: string } | null)?.title ?? r.id, bytes: Buffer.byteLength(JSON.stringify(r.value)),
    }))
    .filter(r => r.bytes > 64 * 1024).sort((a, b) => b.bytes - a.bytes).slice(0, 12)) {
    push('bloated_textbook_pages', r.id, `教材页「${r.title}」体量 ${Math.round(r.bytes / 1024)}KB 超过健康上限`);
  }
  const clustered = new Set(stateRows.filter(r => visible.has(r.id)).map(r => isRecord(r.value) && r.value.questionId));
  const uncovered = questionIds.filter(id => visible.has(id) && !clustered.has(id));
  const unclustered = uncovered.length;
  if (unclustered > 24) push('unclustered_questions', 'question-corpus', `${unclustered} 道题缺少处置/归簇状态`);

  const authorized = createAuthorizedFactReader(tx, PURPOSE, fact => !held.has(fact.ref.id));
  const read: ReadContext = {
    ...createCommandReadContext(tx, PURPOSE),
    fact: async <Value = Json>(id: FactId, options: FactReadOptions) =>
      await authorized.fact(id, options) as FactSnapshot<Value>,
  };
  for (const id of await listPlaybookIds(tx, 24, held)) {
    const source = await readAvailable(() => read.fact(id, { mode: 'following' }));
    if (!source) continue;
    const entry = playbook(source.value, { allowStatus: true });
    if (!(await readAvailable(() => openReflection(read, entry)))) continue;
    let conflicts = 0;
    for (const peerId of entry.dedup_meta.conflictsWith) {
      const peer = await readAvailable(() => read.fact(peerId, { mode: 'following' }));
      if (peer?.type === playbookType && (await readAvailable(() => openReflection(read, playbook(peer.value, { allowStatus: true })))))
        conflicts += 1;
    }
    if (conflicts) push('disputed_playbooks', id, `方法存在 ${conflicts} 条可重开冲突证据`);
    const evidence = await readPlaybookEvidence(tx, source);
    if (evidence?.verificationRefs.some(ref => held.has(ref.id))) continue;
    const last = evidence?.summary.lastEvidenceAt;
    if (typeof last === 'string') {
      const age = Math.floor((nowMs - Date.parse(last)) / MS_PER_DAY);
      if (age >= 60 && ['provisional_effective', 'verified', 'anti_verified', 'stale_review'].includes(String(evidence?.summary.verdict)))
        push('stale_verified_playbooks', id, `方法已 ${age} 天无新证据`, age);
    }
  }
  const ranked = rankEntropyDebts(items, 16);
  for (const { subjectId } of ranked) {
    for (const id of subjectId === 'question-corpus' ? uncovered : [subjectId]) {
      for (const f of visible.get(id) ?? []) witnesses.set(f.ref.id, f);
    }
  }
  return ranked;
}

async function listRevisitCandidates(tx: ReadTransaction, held: ReadonlySet<string>, witnesses: Map<FactId, FactSnapshot>) {
  const [pages, questions] = await Promise.all([
    listFactIds(tx, { types: ['content.textbookPage'], purpose: PURPOSE, order: 'changed_desc' }),
    parseLiveFacts(tx, { types: [blackboardEntryType], purpose: PURPOSE, jsonField: ['kind', 'question'] }, blackboardEntry),
  ]);
  const live = await subjectEvidence(tx, held, [...pages, ...questions.flatMap(q => [q.id, ...q.parsed.refs.map(r => r.id)])]);
  const selected = pages.filter(id => live.has(id)).slice(0, 12);
  const counts = new Map<string, number>();
  for (const { id, parsed: { refs } } of questions) {
    if (!live.has(id) || refs.some(r => live.get(r.id)?.[0]?.ref.rev !== r.rev)) continue;
    const linked = selected.filter(page => refs.some(r => r.id === page));
    if (!linked.length) continue;
    for (const key of [id, ...refs.map(r => r.id)]) for (const f of live.get(key)!) witnesses.set(f.ref.id, f);
    for (const page of linked) counts.set(page, (counts.get(page) ?? 0) + 1);
  }
  return selected.map(id => ({
    id, rev: live.get(id)![0]!.ref.rev, kind: 'textbook_page' as const, title: id, openContradictionCount: counts.get(id) ?? 0,
  }));
}

function lintKey(debt: EntropyDebtItem) {
  const kind = debt.dimension === 'orphan_knowledge_nodes' ? 'orphan_page' : 'coverage_gap';
  return (lintPrefixes[kind] + debt.subjectId).slice(0, 160);
}

function hasCruiseWork({ pendingTodos, firedWatches, revisitCandidates }: FacultyCruiseInput['overview']) {
  return pendingTodos.length > 0 || firedWatches.length > 0 ||
    revisitCandidates.some(c => c.openContradictionCount > 0);
}

async function gatherCruiseEvidence(
  tx: ReadTransaction, input: FacultyCruiseInput, basis: readonly FactSnapshot[],
  directives: readonly StandingDirectiveRow[], maySend: ExternalSourceRecipient,
) {
  await recheckFactBasis(tx, PURPOSE, basis, maySend);
  const facts = new Map(basis.map(f => [f.ref.id, f]));
  const mandates: { id: string; rev: number; text: string }[] = [];
  for (const row of directives) {
    const fact = await readActiveMandate(tx, PURPOSE, row.id, row.rev, maySend);
    if (!fact) continue;
    facts.set(fact.ref.id, fact);
    mandates.push({ id: row.id, rev: row.rev, text: row.directive.text });
  }
  const revisitCandidates = [];
  for (const candidate of input.overview.revisitCandidates) {
    const opened = new Map<FactId, FactSnapshot>();
    const source = await openTrackedSource(tx, candidate.id, PURPOSE, maySend, f => opened.set(f.ref.id, f));
    if (source?.rev !== candidate.rev) continue;
    for (const [id, f] of opened) facts.set(id, f);
    revisitCandidates.push({ ...candidate, title: source.title });
  }
  return {
    facts,
    input: { ...input, overview: { ...input.overview, revisitCandidates }, mandates },
  };
}

function scheduledWatch(t: WatchTrigger) {
  const trigger = t.kind === 'on_scheduled_reverify'
    ? { kind: t.kind, targetId: t.targetId, targetKind: t.targetKind }
    : t.kind === 'on_event_kind' ? { kind: t.kind, eventKinds: t.eventKinds } : { kind: 'on_timer' };
  return { trigger, ...('fireAtMs' in t ? { fireAtMs: t.fireAtMs } : {}) };
}

export function openFacultyOrchestrator(deps: FacultyOrchestratorDeps) {
  const { db } = deps;
  const host = studioHost(db);
  const hooks = deps.hooks ?? createStudioCommandHooks();
  const now = () => deps.now?.() ?? Date.now();
  const learnerKey = String(studioLearner);
  const readBudgetUsd = async (tx: ReadTransaction) => (await currentResearchSettings(tx))?.dailyBudgetUsd ?? deps.cruiseBudgetUsd ?? 0;
  const configured = deps.isResearchEnabled ?? (async (tx: ReadTransaction) => (await currentResearchSettings(tx))?.enabled === true);
  const isEnabled = async (tx: ReadTransaction) => await configured(tx) && !(await backgroundBlock(tx, now()));
  const researchEnabled = () => host.snapshot(isEnabled);
  const dreamingStateId = () => stableFactId('dreaming-state', learnerKey);
  const localRouteAvailable = async (task: 'background' | 'authoring') => {
    const route = await resolveAuthorizedProvider({ task, background: true, loadProvider: deps.loadProvider }).catch(() => undefined);
    return Boolean(route && isLocalZeroCostProvider(route.provider));
  };

  const emit = (tx: DbTransaction, type: string, input: unknown, requestId: string, actor: 'companion' | 'learner' = 'companion') =>
    host.boundHandler(deps.modules, hooks, tx)({ actor, purpose: PURPOSE, type, input: input as Json, requestId });

  async function proposeInquiries(
    tx: DbTransaction, proposals: readonly FacultyInquiryProposalOutput[], source: 'dreaming' | AbortSignal,
  ) {
    const signal = source === 'dreaming' ? undefined : source;
    if (!proposals.length || signal?.aborted) return 0;
    const held = await listMemoryHolds(tx);
    const backlog = await listInquiryBacklog(tx, held);
    const knownKeys = new Set(backlog.map(entry => entry.dedupKey));
    const queued = source === 'dreaming' ? backlog.length : backlog.filter(e => e.status === 'queued' || e.status === 'advancing').length;
    let count = 0;
    const eligible = await withVisibleSubjects(tx, held, proposals, p => [...p.subjectIds, ...keySubjects(p.dedupKey)]);
    for (const { dedupKey, kind, subjectIds, rationale, suggestedSmallBudget } of eligible) {
      if (signal?.aborted) break;
      const id = stableFactId('inquiry', learnerKey, dedupKey);
      if (held.has(id) || knownKeys.has(dedupKey)) continue;
      count += await emit(tx, proposeInquiryCommand, {
        id, queuedCount: queued + count,
        entry: { dedupKey, kind, subjectIds, rationale, suggestedSmallBudget },
      }, `propose-inquiry-${dedupKey}`).then(() => 1).catch(() => 0);
    }
    return count;
  }

  async function consumeWatch(tx: DbTransaction, row: WatchRow, resolution: 'fired' | 'cancelled') {
    const cur = await readAvailable(() => host.read(tx, PURPOSE).fact(row.id, { mode: 'following' }));
    if (cur?.ref.rev === row.rev && orchestratorWatch(cur.value).status === 'pending') {
      await emit(
        tx, resolveOrchestratorWatchCommand, { id: row.id, expectedRev: row.rev, resolution },
        `resolve-watch-${row.id}-${row.rev}-${resolution}`,
      );
    }
  }

  async function markMandate(tx: DbTransaction, id: string, rev: number, runId: string, firedAt: string) {
    if (await isEnabled(tx) && await readActiveMandate(tx, PURPOSE, id, rev)) {
      await emit(
        tx, manageStandingDirectiveCommand, { action: 'mark_fired', id, expectedRev: rev, firedAt },
        stableId('mandate-execution', id, runId), 'learner',
      );
    }
  }

  async function applyCruiseOutput(
    tx: DbTransaction, output: FacultyCruiseOutput, cruiseKey: string, nowMs: number, dueWatches: readonly WatchRow[], signal: AbortSignal,
  ) {
    const nowDecisions: NowDecision[] = [];
    for (const d of output.decisions) {
      if (signal.aborted) break;
      if (d.decision === 'Now' && nowDecisions.length < MAX_NOW) nowDecisions.push(d);
      else if (d.decision === 'Watch') {
        await emit(tx, upsertOrchestratorWatchCommand, {
          id: stableFactId('orchestrator-watch', learnerKey, cruiseKey, d.dedupKey), dedupKey: d.dedupKey,
          ...scheduledWatch(d.watchTrigger), expiresAtMs: d.expiresAtMs, rationale: d.rationale,
        }, stableId('upsert-watch', cruiseKey, d.dedupKey)).catch(() => undefined);
      } else if (d.decision === 'Dismiss') {
        const receipt = await emit(tx, recordBlackboardCommand, {
          action: 'append', id: stableFactId('blackboard-dismissal', learnerKey, cruiseKey, d.dedupKey),
          entry: {
            kind: 'dismissal', summary: d.dedupKey, detail: d.dismissReason, refs: [], ownerRunId: cruiseKey,
            cooldownUntilMs: nowMs + d.coolDownDays * MS_PER_DAY, entryVersion: 1,
          },
        }, stableId('dismiss', cruiseKey, d.dedupKey)).catch(() => undefined);
        const due = receipt?.state === 'done' ? dueWatches.find(row => row.watch.dedupKey === d.dedupKey) : undefined;
        if (due) await consumeWatch(tx, due, 'fired');
      }
    }
    const inquiriesProposed = await proposeInquiries(tx, output.inquiryProposals, signal);
    return { inquiriesProposed, nowDecisions };
  }

  const dreamingCtx = {
    db, learnerKey, now, dreamingStateId, configured, isEnabled, readBudgetUsd,
    checkAdmission: (
      outcomes: readonly { readonly wroteFactCount: number; readonly failed: boolean; readonly atMs: number }[],
      atMs: number,
    ) => dreamingAdmission({ zeroEffectOutcomes: outcomes, failures: outcomes, nowMs: atMs }),
    listBacklog: listInquiryBacklog, listDismissals: listActiveDismissals, listWatches: listPendingWatches,
    proposeInquiries: (tx: DbTransaction, proposals: readonly FacultyInquiryProposalOutput[]) =>
      proposeInquiries(tx, proposals, 'dreaming'),
    emit: (tx: DbTransaction, type: string, input: unknown, requestId: string) => emit(tx, type, input, requestId),
    ...(deps.loadProvider ? { loadProvider: deps.loadProvider } : {}),
    ...(deps.reserveSpend ? { reserveSpend: deps.reserveSpend } : {}),
    ...(deps.externalSourceGuard ? { externalSourceGuard: deps.externalSourceGuard } : {}),
  };

  async function runDreamingCycle(
    nowMs: number, entropy: readonly EntropyDebtItem[], basis: readonly FactSnapshot[], signal: AbortSignal,
    opts?: Readonly<{ cycleKey?: string; reduced?: boolean; dreamingBudgetUsd?: number }>,
  ) {
    return executeDreamingCycle(dreamingCtx, nowMs, entropy, basis, signal, opts);
  }

  async function runDreaming(opts?: Readonly<{
    nowMs?: number; cycleKey?: string; entropy?: readonly EntropyDebtItem[];
    reduced?: boolean; dreamingBudgetUsd?: number; signal?: AbortSignal;
  }>): Promise<DreamingCycleResult> {
    const at = opts?.nowMs ?? now();
    const sig = opts?.signal ?? new AbortController().signal;
    const loaded = await host.snapshot(async tx => {
      const held = await listMemoryHolds(tx);
      const witnesses = new Map<FactId, FactSnapshot>();
      const debt = opts?.entropy ?? await scanVisibleEntropy(tx, held, at, witnesses);
      const visible = await subjectEvidence(tx, held, debt.map(d => d.subjectId));
      const entropy = debt.filter(d => d.subjectId === 'question-corpus' || visible.has(d.subjectId));
      for (const rows of visible.values()) for (const f of rows) witnesses.set(f.ref.id, f);
      return { entropy, basis: [...witnesses.values()] };
    });
    return runDreamingCycle(at, loaded.entropy, loaded.basis, sig, {
      ...(opts?.cycleKey ? { cycleKey: opts.cycleKey } : {}),
      ...(opts?.reduced ? { reduced: true } : {}),
      ...(opts?.dreamingBudgetUsd !== undefined ? { dreamingBudgetUsd: opts.dreamingBudgetUsd } : {}),
    });
  }

  async function advance(request: FacultyOrchestratorRequest, signal: AbortSignal) {
    const wallNow = now();
    const pause = await host.snapshot(async tx => await configured(tx) ? { reason: await backgroundBlock(tx, wallNow) } : undefined);
    if (!pause) return { status: 'disabled' as const };
    // disabled 会终止常驻工作流。安心暂停只推迟巡航，恢复后仍能处理定时嘱托。
    if (pause.reason === 'exam_taper') {
      const policy = await observeExamTaper(db, wallNow);
      if (policy) return {
        status: 'waiting' as const, recheckAtMs: wallNow + BEAT_RECHECK_MS[policy.stage === 'exam_day' ? 'medium' : 'slow'],
      };
    }
    if (pause.reason) {
      if (pause.reason === 'care_paused') {
        await host
          .lockedTx(tx =>
            tx.withLearnerWrite(tick => resetOrchestratorSessionForCarePause(tx, tick, wallNow)),
          )
          .catch(() => undefined);
      }
      return { status: 'waiting' as const, recheckAtMs: wallNow + BEAT_RECHECK_MS.fast };
    }
    const nowMs = request.cruiseAtMs ?? Math.floor(wallNow / 300_000) * 300_000;
    const wait = (recheckAtMs = nowMs + 60_000) => ({ status: 'waiting' as const, recheckAtMs });
    const beat = classifyCruiseBeat(request.wakeHint);
    const cruiseKey = `cruise-${kernelStableId(request.orchestratorRef, request.wakeRef ?? String(Math.floor(nowMs / 300_000)), beat)}`;
    const eventKind = request.wakeHint?.eventKind;
    const cruiseTrigger: FlywheelTriggerKind = eventKind === 'connector.delta'
      ? 'on_standing_directive_external_source_delta'
      : eventKind === 'on_attempt_assessed' ? 'on_attempt_assessed' : eventKind ? 'on_watch_triggered' : 'on_entropy_sweep';
    if (signal.aborted) return wait();

    const runningMandateIds = async () => {
      if (!deps.jobs) return new Set<string>();
      const running = await deps.jobs.list({ kind: FACULTY_CHILD_JOB_KIND, status: 'running', limit: 100 });
      return new Set(running.flatMap(job => {
        const mid = (job.input as { mandateId?: unknown } | null)?.mandateId;
        return typeof mid === 'string' ? [mid] : [];
      }));
    };
    const configuredBudgetUsd = await host.snapshot(readBudgetUsd);
    const hinted = request.wakeHint?.directiveIds ?? (eventKind ? [] : undefined);
    const mandateEffect = {
      ownerKind: 'session' as const, ownerId: stableId('studio-endpoint-effects'),
      stepKey: stableId('faculty-cruise-mandates', cruiseKey), label: FACULTY_CRUISE_MANDATES_EFFECT_LABEL,
    };
    const inFlight = hinted ? undefined : await runningMandateIds();
    const split = beatBudgetSplit(beat, configuredBudgetUsd > 0 ? configuredBudgetUsd : 1);
    const scan = await host.snapshot(async tx => {
      const held = await listMemoryHolds(tx);
      const witnesses = new Map<FactId, FactSnapshot>();
      const [entropy, watches, backlog, allDirectives, revisitCandidates, dismissals] = await Promise.all([
        scanVisibleEntropy(tx, held, nowMs, witnesses), listPendingWatches(tx, held), listInquiryBacklog(tx, held),
        hinted?.length === 0 ? [] : listStandingDirectives(tx, held),
        beat === 'fast' ? [] : listRevisitCandidates(tx, held, witnesses), listActiveDismissals(tx, held, nowMs),
      ]);
      // 重试沿用已固定的嘱托。首次巡航先只读匹配，确认有工作后再固定。
      const [pinned] = hinted ? [] : await listEffectRows(tx, mandateEffect);
      let matched = hinted;
      if (pinned) {
        if (pinned.state !== 'done' || !Array.isArray(pinned.result)) return wait();
        matched = pinned.result.filter((id): id is string => typeof id === 'string');
      }
      if (!matched) {
        const today = isoDayAt(new Date(wallNow).toISOString(), Intl.DateTimeFormat().resolvedOptions().timeZone);
        const scheduled = allDirectives.filter(row => row.directive.match.kind === 'exam_approaching' && !inFlight?.has(row.id));
        matched = today ? matchStandingDirectives(scheduled, { kind: 'exam_approaching', summary: today })
          .map(row => row.directiveId) : [];
      }
      const active = new Map<string, StandingDirectiveRow>();
      for (const row of allDirectives) if (row.directive.status === 'active') active.set(row.id, row);
      const directives = [...new Set(matched)].flatMap(id => active.get(id) ?? []);
      const batchCount = Math.max(1, Math.ceil(directives.length / MAX_NOW));
      const dismissedKeys = dismissals.map(row => row.key);
      const dueWatches = watches.filter(({ watch }) => {
        const at = watchWakeAtMs(watch);
        return (at !== undefined && at <= wallNow && at <= watch.expiresAtMs) ||
          (eventKind !== undefined && watchMatchesEvent(watch, { kind: eventKind }, wallNow));
      });
      const dueIds = new Set(dueWatches.map(r => r.id));
      const activeWatches = watches.filter(r => !dueIds.has(r.id) && r.watch.expiresAtMs > wallNow)
        .map(r => ({ dedupKey: r.watch.dedupKey, expiresAtMs: r.watch.expiresAtMs }));
      const blocked = new Set([...dismissedKeys, ...activeWatches.map(w => w.dedupKey)]);
      const openBacklog = backlog.filter(r => r.status === 'queued' && !blocked.has(r.dedupKey));
      // 常驻的孤点和缺少归簇状态只供巡检，不能每次唤醒付费决策。
      const urgent = entropy.filter(d => d.weight >= 4 && !blocked.has(lintKey(d)));
      const pendingTodos = openBacklog
        .filter(r => !r.dedupKey.startsWith('dream-lint-') || urgent.some(d => lintKey(d) === r.dedupKey))
        .map(r => ({ id: r.dedupKey, title: String(r.kind) }));
      for (const debt of urgent) {
        const id = lintKey(debt);
        if (!backlog.some(r => r.dedupKey === id)) pendingTodos.push({ id, title: debt.dimension });
      }
      const input: FacultyCruiseInput = {
        beat, currentDate: new Date(nowMs).toISOString().slice(0, 10), nowMs,
        maintenanceUsd: split.maintenanceUsd / (2 * batchCount),
        explorationUsd: split.explorationUsd / (2 * batchCount), mandateTexts: [],
        overview: {
          pendingTodos, dismissedKeys, revisitCandidates, activeWatches,
          recentSignals: eventKind ? [{ kind: eventKind, summary: eventKind }] : [],
          inquiryBacklog: openBacklog.map(({ dedupKey, kind }) => ({ dedupKey, kind, rationale: kind })),
          entropyTop: entropy.map(({ dimension, subjectId, weight }) => ({ dimension, subjectId, detail: dimension, weight })),
          firedWatches: dueWatches.map(({ watch }) => ({ dedupKey: watch.dedupKey, rationale: watch.trigger.kind })),
        },
      };
      const nextWatchAtMs = watches.map(r => watchWakeAtMs(r.watch)).filter((t): t is number => t !== undefined && t > wallNow)
        .reduce((m, t) => Math.min(m, t), Number.POSITIVE_INFINITY);
      const recheckAtMs = Math.min(nowMs + BEAT_RECHECK_MS[beat], nextWatchAtMs);
      if (!directives.length && !hasCruiseWork(input.overview)) return { status: 'skipped' as const, recheckAtMs };

      const ids = [...new Set([
        ...entropy.map(d => d.subjectId), ...revisitCandidates.map(p => p.id), ...openBacklog.flatMap(r => [r.id, ...r.subjects]),
        ...watches.filter(r => dueIds.has(r.id) || r.watch.expiresAtMs > wallNow).flatMap(r => [r.id, ...r.subjects]),
        ...dismissals.flatMap(r => [r.id, ...r.subjects]),
      ])].filter(id => id !== 'question-corpus').map(id => factId(id));
      const opened = await subjectEvidence(tx, held, ids);
      if (opened.size !== ids.length) return wait();
      for (const rows of opened.values()) for (const f of rows) witnesses.set(f.ref.id, f);
      const basis = [...witnesses.values()];
      return {
        status: 'ready' as const, input, directives, dueWatches, entropy, basis, batchCount, recheckAtMs, ids,
        pinMandates: !hinted && !pinned,
        backlogForSignals: openBacklog.map(({ dedupKey, kind, rationale, subjectIds }) => ({ dedupKey, kind, rationale, subjectIds })),
        expiredWatches: watches.filter(r => !dueIds.has(r.id) && r.watch.expiresAtMs <= wallNow),
      };
    });
    if (signal.aborted) return wait();

    if (scan.status === 'skipped' && deps.jobs && deps.shouldAutoDispatch) {
      // Only a quiet cruise can request idle maintenance. Watches and mandates
      // retain priority, and a weekly beat must not defer housekeeping for a day.
      if (!deps.preemption?.isInteractiveActive() && await deps.shouldAutoDispatch()) {
        await scheduleMaintenance(db, deps.jobs, { kind: 'idle', at: nowMs, signal });
      }
      return { ...scan, recheckAtMs: Math.min(scan.recheckAtMs, nowMs + BEAT_RECHECK_MS.medium) };
    }
    if (scan.status !== 'ready') return scan;
    const phase1 = scan;
    await host
      .lockedTx(async tx => {
        if (signal.aborted || !(await isEnabled(tx))) return;
        const [existing, snap] = await Promise.all([
          readOrchestratorSession(tx),
          readSessionEnvironmentSnapshot(tx, wallNow),
        ]);
        await recheckFactBasis(tx, PURPOSE, phase1.basis, () => true);
        const next = await advanceOrchestratorSession({
          existing,
          env: snap.env,
          baselineSnapshot: snap.baselineSnapshot,
          delta: {
            atMs: wallNow,
            kind: eventKind ?? `cruise.${beat}`,
            summary:
              `beat=${beat} todos=${phase1.input.overview.pendingTodos.length}` +
              ` watches=${phase1.dueWatches.length}`,
          },
          signal,
        });
        await tx.withLearnerWrite(tick => writeOrchestratorSession(tx, tick, next.session));
      })
      .catch(() => undefined);
    const { batchCount, recheckAtMs } = phase1;
    const directiveIds = phase1.directives.map(row => row.id);
    if (beat === 'slow' && deps.flywheel?.schedule) {
      const reviewed = await deps.flywheel.schedule({
        beat, entrypoint: 'intervention-lift-batch', trigger: 'on_weekly_audit', budgetUsd: 0, signal,
      }).catch(() => false);
      if (!reviewed) return { ...wait(), weeklyAuditDeferred: true as const };
    }
    if (phase1.pinMandates) {
      const pinned = await runEffect(db, {
        ...mandateEffect, learner: studioLearner, input: { beat, wakeRef: request.wakeRef ?? null, cruiseKey },
      }, async () => directiveIds);
      if (pinned.kind !== 'done' || JSON.stringify(pinned.result) !== JSON.stringify(directiveIds)) return wait();
    }
    function resolveBatch(batchIndex: number) {
      const batch = directiveIds.slice(batchIndex * MAX_NOW, (batchIndex + 1) * MAX_NOW);
      reportActivityProgress();
      return runAuthorizedModelRoute('background', async (route, audit) => {
        const routeLocalFree = isLocalZeroCostProvider(route.provider);
        if (configuredBudgetUsd <= 0 && !routeLocalFree) {
          throw requestError(409, '每日后台整理额度为零。', 'cruise_budget_zero');
        }
        const cruiseBudget = schedule_agent_job.budget(
          db,
          configuredBudgetUsd > 0 ? (configuredBudgetUsd * 0.5 ** (audit(undefined).fallbackHop + 1)) / (2 * batchCount) : 0,
          deps.reserveSpend,
        );
        const live = async (tx: ReadTransaction) => {
          signal.throwIfAborted();
          if (!(await isEnabled(tx)))
            throw requestError(409, '后台教研已让路或已暂停。', 'yielded_to_foreground');
        };
        const { input, facts } = await host.snapshot(async tx => {
          await live(tx);
          return gatherCruiseEvidence(
            tx, phase1.input, phase1.basis, phase1.directives.filter(r => batch.includes(r.id)), route.maySend,
          );
        });
        if (!input.mandates.length && !hasCruiseWork(input.overview)) return { result: null };
        const authorize = async (tx: ReadTransaction) => {
          await route.authorize?.();
          await live(tx);
          await recheckFactBasis(tx, PURPOSE, facts.values(), route.maySend);
        };
        const sourceFactIds = [...new Set([...facts.keys(), ...directiveIds, ...phase1.dueWatches.map(w => w.id)])].sort();
        const result = (await runDurableEndpointEffect(
          db,
          {
            learner: studioLearner, ownerId: stableId('studio-endpoint-effects'), label: FACULTY_CRUISE_EFFECT_LABEL,
            stepKey: stableId(cruiseKey, String(batchIndex), route.provider.activeProviderId, route.workspaceRevision),
            input: { beat, wakeRef: request.wakeRef ?? null, directiveIds },
          },
          async (requestId, checkDispatch) => {
            const failure: { current?: { status: number; message: string; code?: string } } = {};
            const outcome = await confirmedEndpointCall(
              db, checkDispatch, facts.values(), route.maySend,
              async () => {
                const sources = agentSources(facts.values());
                const witnesses = new Set(phase1.basis.map(f => f.ref.id));
                for (const id of phase1.ids) witnesses.delete(id);
                const allowedFacts = new Map([...facts].filter(([id]) => !witnesses.has(id)));
                const allowedSubjectIds = [...allowedFacts.keys()];
                const evidenceRead = facts.size > 0
                  ? createBoundedEvidenceReadTool({
                      db, purpose: PURPOSE, allowedFacts, maySend: route.maySend, authorize,
                    })
                  : undefined;
                const discoverable = [
                  ...(input.overview.revisitCandidates.length ? offeringTools(db, {
                    run: requestId, background: true, maySend: route.maySend, authorize,
                    known: id => input.overview.revisitCandidates.some(c => c.id === id),
                    track: fact => {
                      if (!facts.has(fact.ref.id)) throw requestError(409, '教研依据变更。', 'basis_stale');
                    },
                  }) : []),
                  createReadOnlySandboxTool({ discoverable: true }),
                ];
                const completed = await schedule_agent_job.execute(db, {
                  skillId: facultyCruiseSkill.id, sources, signal,
                  basisDigest: stableId(beat, JSON.stringify(sources), ...batch,
                    ...input.overview.pendingTodos.map(t => t.id), ...phase1.dueWatches.map(w => w.id)),
                }, signal => runBackgroundSkill(facultyCruiseSkill, { ...input, allowedSubjectIds }, {
                  provider: route.provider, requestId, signal,
                  ...(evidenceRead ? { evidenceRead } : {}),
                  ...(discoverable.length ? { discoverable } : {}),
                  transport: cruiseBudget(route.provider.activeProviderId, () => host.snapshot(authorize)),
                }), result => result.output.decisions.length + result.output.inquiryProposals.length > 0);
                return {
                  ...completed, servedModelAudit: audit(completed.usage.reportedModel), sourceFactIds,
                  witnesses: [...facts.values()].map(f => ({ id: f.ref.id, rev: f.ref.rev, epoch: f.accessEpoch })),
                  mandates: input.mandates.map(({ id, rev }) => ({ id, rev })),
                  dueWatches: phase1.dueWatches.map(({ id, rev }) => ({ id, rev })),
                };
              },
              failure, studioLearner, PURPOSE, authorize, signal,
            ).catch(error => {
              const cause = error instanceof AgentError ? error.cause : error;
              if (!(cause instanceof ProviderTransportFailure) || signal.aborted) throw error;
              return { transportFailure: { code: cause.code, message: cause.message, status: cause.httpStatus ?? null }, sourceFactIds };
            });
            if (!outcome) {
              const d = failure.current;
              throw d ? requestError(d.status, d.message, d.code) : requestError(502, '教研团未收到确定的模型回执。', 'effect_outcome_unknown');
            }
            return outcome as unknown as Json;
          },
          {
            makeError: requestError, mapError: e => (isRequestError(e) ? e : undefined),
            isKnownRequestError: isRequestError, authorize, signal,
          },
        )) as unknown as CruiseEffectResult;
        if ('transportFailure' in result) {
          const tf = result.transportFailure;
          throw new ProviderTransportFailure(tf.code, tf.message, tf.status ?? undefined);
        }
        return {
          result: { ...result, maySend: route.maySend, routeLocalFree },
          ...(result.usage.reportedModel ? { servedModel: result.usage.reportedModel } : {}),
        };
      }, { signal, loadProvider: deps.loadProvider }).catch(error => {
        if (
          signal.aborted || error instanceof ProviderTransportFailure ||
          (isRequestError(error) && [403, 409, 503].includes(error.status) && error.responseCode !== 'duplicate_request_conflict')
        ) return null;
        throw error;
      });
    }

    async function dispatchNow(d: NowDecision, resolved: NonNullable<Awaited<ReturnType<typeof resolveBatch>>>, due: readonly WatchRow[]) {
      const mandate = resolved.mandates.find(r => r.id === d.mandateId);
      if (d.mandateId && !mandate) return 0;
      const { entrypoint } = toOrchestratorDecisionEnvelope(d);
      const budgetUsd = configuredBudgetUsd > 0 ? d.budgetUsd : 0;
      let firedMandate: typeof mandate;
      let spawned = 0;
      if (deps.flywheel?.schedule && entrypoint) {
        const committed = await deps.flywheel.schedule({
          beat, entrypoint, trigger: cruiseTrigger, budgetUsd, signal,
          ...(d.targetArtifactId && ulidExact.test(d.targetArtifactId) ? { subjectIds: [factId(d.targetArtifactId)] } : {}),
        });
        if (!committed) return 0;
        firedMandate = mandate;
      } else if (deps.jobs && d.targetKind) {
        const requestId = stableId('faculty-child', cruiseKey, d.dedupKey, mandate?.id ?? '');
        const isOneShotExam = Boolean(
          mandate && phase1.directives.some(r => r.id === mandate.id && r.directive.match.kind === 'exam_approaching'),
        );
        if (mandate && isOneShotExam) {
          const running = await deps.jobs.list({ kind: FACULTY_CHILD_JOB_KIND, status: 'running', limit: 100 });
          if (running.some(j => j.requestId !== requestId && (j.input as { mandateId?: unknown } | null)?.mandateId === mandate.id)) {
            return 0;
          }
        }
        spawned = await schedule_agent_job.enqueueOnce(db, deps.jobs, FACULTY_CHILD_JOB_KIND, {
          sources: resolved.witnesses,
          goal: d.goal, scopeKey: d.scopeKey, budgetUsd, cruiseKey, targetKind: d.targetKind, needsBlindReview: true,
          ...(configuredBudgetUsd <= 0 && resolved.routeLocalFree ? { zeroCostOnly: true } : {}),
          ...(d.targetArtifactId ? { targetArtifactId: d.targetArtifactId } : {}),
          ...(mandate ? { mandateId: mandate.id, mandateRev: mandate.rev } : {}),
          requestId,
        });
      } else return 0;
      const watch = due.find(r => r.watch.dedupKey === d.dedupKey);
      if (firedMandate || watch) {
        await host.lockedTx(async tx => {
          if (firedMandate) await markMandate(tx, firedMandate.id, firedMandate.rev, cruiseKey, new Date(now()).toISOString());
          if (watch) await consumeWatch(tx, watch, 'fired');
        });
      }
      return spawned;
    }

    return withActivityProgressPulse(async () => {
      if (beat !== 'fast' && phase1.entropy.length) {
        await runDreamingCycle(nowMs, phase1.entropy, phase1.basis, signal, {
          cycleKey: stableId('advance-dreaming', cruiseKey),
        });
      }
      const localZeroCost = configuredBudgetUsd <= 0 && await localRouteAvailable('background');
      const allowLlmCruise = configuredBudgetUsd > 0 || localZeroCost;

      const signalResult = await dispatchFacultySignals({
        db, ...(deps.jobs ? { jobs: deps.jobs } : {}), cruiseKey, basis: phase1.basis,
        dismissedKeys: phase1.input.overview.dismissedKeys, inquiryBacklog: phase1.backlogForSignals,
        allowLlmDispatch: allowLlmCruise, budgetUsd: configuredBudgetUsd, zeroCostOnly: localZeroCost,
        emit, signal,
      }).catch(() => ({
        classroomPrepDispatched: 0, conceptualSurgeryRecorded: 0, livingMineDispatched: 0,
      }));
      let spawnedChildren = signalResult.classroomPrepDispatched + signalResult.livingMineDispatched;
      let advanced = signalResult.conceptualSurgeryRecorded > 0;

      if (phase1.expiredWatches.length) await host.lockedTx(async tx => {
        if (signal.aborted || !(await isEnabled(tx))) return;
        for (const row of phase1.expiredWatches) await consumeWatch(tx, row, 'cancelled');
      });
      for (let batchIndex = 0; batchIndex < batchCount && !signal.aborted && allowLlmCruise; batchIndex++) {
        const resolved = await resolveBatch(batchIndex);
        if (!resolved || signal.aborted) continue;
        const dueWatches = phase1.dueWatches.filter(row => resolved.dueWatches.some(w => w.id === row.id && w.rev === row.rev));
        const application = await host.lockedTx(async tx => {
          if (!(await isEnabled(tx)) || signal.aborted) return;
          const held = await listMemoryHolds(tx);
          const read = createAuthorizedFactReader(tx, PURPOSE, fact => !held.has(fact.ref.id) && resolved.maySend(fact));
          const firedInCruise = new Set<string>();
          for (const w of resolved.witnesses) {
            const cur = await readAvailable(() => read.fact(w.id, { mode: 'following' }));
            if (!cur || cur.accessEpoch !== w.epoch) return;
            if (cur.ref.rev !== w.rev) {
              const isMandate = resolved.mandates.some(m => m.id === w.id && m.rev === w.rev);
              if (!isMandate || cur.ref.rev !== w.rev + 1 || cur.type !== standingDirectiveType ||
                  standingDirective(cur.value).status !== 'active') return;
              const markCmds = [
                mandateMarkCommandId(w.id, cruiseKey),
                ...resolved.output.decisions
                  .filter(d => d.decision === 'Now' && d.mandateId === w.id)
                  .map(d => mandateMarkCommandId(w.id, `run-${stableId('faculty-child', cruiseKey, d.dedupKey, w.id)}`)),
              ];
              const marked = await readFactRevHistory(tx, { factIds: [w.id], rev: cur.ref.rev, commandIds: markCmds, limit: 1 });
              if (!marked.length) return;
              firedInCruise.add(w.id);
            }
          }
          const app = await applyCruiseOutput(tx, resolved.output, cruiseKey, nowMs, dueWatches, signal);
          return { ...app, firedInCruise };
        });
        if (!application) continue;
        advanced ||= application.inquiriesProposed > 0;
        for (const decision of application.nowDecisions) {
          if (signal.aborted) break;
          if (decision.mandateId && application.firedInCruise.has(decision.mandateId)) continue;
          spawnedChildren += await dispatchNow(decision, resolved, dueWatches);
        }
      }
      if (signal.aborted) return wait();
      if (phase1.backlogForSignals.length) {
        const consumed = await consumeInquiryBacklog({
          db, ...(deps.jobs ? { jobs: deps.jobs } : {}), cruiseKey,
          entries: phase1.backlogForSignals,
          dismissedKeys: phase1.input.overview.dismissedKeys,
          allowLlmDispatch: allowLlmCruise,
          maintenanceUsd: phase1.input.maintenanceUsd,
          explorationUsd: phase1.input.explorationUsd,
          zeroCostOnly: localZeroCost,
          nowMs,
          signal,
          emit,
        }).catch(error => {
          if (signal.aborted || (error instanceof Error && error.name === 'AbortError') || quietReason(error)) {
            return { records: [], handedOffJobs: 0, recordedFindings: 0 };
          }
          throw error;
        });
        spawnedChildren += consumed.handedOffJobs;
        advanced ||= consumed.recordedFindings > 0;
      }
      if (signal.aborted) return wait();
      return spawnedChildren > 0 || advanced ? { status: 'advanced' as const, spawnedChildren } : wait(recheckAtMs);
    }, { signal });
  }

  async function admittedChild(raw: FacultyChildStepInput) {
    const configured = await host.snapshot(readBudgetUsd);
    const allowZeroCost = configured <= 0 && (raw.zeroCostOnly === true || await localRouteAvailable('authoring'));
    const budgetUsd = configured > 0 ? Math.min(raw.budgetUsd, configured) : 0;
    if (!raw.goal || !raw.scopeKey || !Number.isFinite(budgetUsd) || (budgetUsd <= 0 && !allowZeroCost)) return undefined;
    return { ...raw, budgetUsd, ...(allowZeroCost ? { zeroCostOnly: true } : {}) };
  }

  const childHandler: DurableJobHandler = {
    lane: 'bg-staff-speculative',
    async run(ctx) {
      return withActivityProgressPulse(async () => {
        const raw = ctx.input as unknown as FacultyChildStepInput;
        const input = await admittedChild(raw);
        const runId = `run-${ctx.requestId}`;
        const outcome = (status: 'mutated' | 'watch_only' | 'dismissed' | 'no_op', wroteFactRefs: readonly FactRefLite[] = []) =>
          conformFlywheelStepOutcome({ status, wroteFactRefs });
        if (!input) {
          await host.lockedTx(tx => tx.withLearnerWrite(tick => recordOfferingAccounting(tx, tick, {
            outcome: 'budget_blocked', at: now(), reason: 'child_budget_dismissed', source: 'faculty',
          }, stableId('faculty-child-budget', runId)))).catch(() => undefined);
          return outcome('dismissed');
        }
        ctx.signal.throwIfAborted();
        if (!(await researchEnabled())) return outcome('no_op');
        const { mandateId, mandateRev } = input;
        if (mandateId && mandateRev && !(await host.snapshot(tx => readActiveMandate(tx, PURPOSE, mandateId, mandateRev))))
          return outcome('no_op');
        const available = async () => host.snapshot(async tx => {
          if (input.sources) await checkAgentSources(tx, input.sources);
          return true;
        }).catch(error => {
          if (!quietReason(error)) throw error;
          return false;
        });
        if (!await available()) return outcome('no_op');
        const runCtx = { runId, signal: ctx.signal, ...(input.sources ? { sources: input.sources } : {}) };
        const execution = await deps.childExecutor?.(input, runCtx).catch(error => {
          if (!quietReason(error)) throw error;
          return undefined;
        });
        reportActivityProgress();
        if (!await available()) return outcome('no_op');
        const draft = execution?.draft;
        const draftId = draft && (await deps.retainChildDraft?.(input, draft, runCtx));
        const blind = draft && (await deps.reviewChildArtifact?.(input, draft, runCtx).catch(() => undefined));
        reportActivityProgress();
        ctx.signal.throwIfAborted();
        const published = draft && blind?.verdict === 'pass'
          ? ((await deps.publishChildArtifact?.(input, draft, { ...runCtx, blindFindings: blind.findings.length }))?.wroteFactRefs ?? [])
          : [];
        const refs = published.length ? published : (execution?.wroteFactRefs ?? []);
        const qualityFailed = Boolean(draft && blind && blind.verdict !== 'pass');
        if (refs.length || draftId || qualityFailed) {
          await host.lockedTx(async tx => {
            if (input.sources) await checkAgentSources(tx, input.sources);
            if (mandateId && mandateRev) await markMandate(tx, mandateId, mandateRev, runId, new Date(now()).toISOString());
            if (qualityFailed) {
              await tx.withLearnerWrite(tick => recordOfferingAccounting(tx, tick, {
                outcome: 'quality_failed', at: now(), reason: `blind_review:${blind!.verdict}`,
                source: 'faculty', runId,
              }, stableId('faculty-child-quality', runId))).catch(() => undefined);
            }
            if (refs.length) {
              await emit(tx, recordBlackboardCommand, {
                action: 'append', id: stableFactId('blackboard-entry', learnerKey, runId, execution!.summary.slice(0, 80)),
                entry: { kind: 'finding', summary: execution!.summary, refs, ownerRunId: runId, entryVersion: 1 },
              }, `blackboard-${runId}-${input.scopeKey}-finding`).catch(() => undefined);
              const firstRef = refs[0];
              if (deps.offeringArtifacts && firstRef && ulidExact.test(firstRef.id)) {
                await registerPreparedOffering(db, tx, deps.modules, hooks, {
                  target: factId(firstRef.id), anchor: 'focus', hours: 24, source: 'faculty',
                  background: true, now: now(), requestKey: `faculty:${runId}:${firstRef.id}`,
                }).catch(() => undefined);
              }
            }
          });
        }
        return outcome(refs.length ? 'mutated' : draft ? 'watch_only' : 'no_op', refs);
      }, { signal: ctx.signal });
    },
  };

  const requestOrchestratorRef = async (): Promise<string> => {
    const storeId = deps.storeId ?? await workerStorage(db);
    const hex = createHash('sha256').update(JSON.stringify(['faculty-orchestrator', storeId, learnerKey])).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  };
  let facultyStarted = false;
  async function ensureFacultyStarted(
    start: (orchestratorRef: string, wakeRef: string) => Promise<unknown>, wakeRef?: string,
  ): Promise<boolean> {
    if ((!wakeRef && facultyStarted) || !(await host.snapshot(configured))) return false;
    await start(await requestOrchestratorRef(), wakeRef ?? newUlid());
    facultyStarted = true;
    return true;
  }

  async function wakeOnEventInternal(
    client: TemporalClient, taskQueue: string, wakeRef: string,
    event: MandateWakeEvent & { readonly kind: FacultyWakeEventKind },
  ): Promise<'woke' | 'preempted' | 'skipped'> {
    if (deps.preemption?.isInteractiveActive()) return 'preempted';
    const admitted = await host.lockedTx(async tx => {
      if (deps.preemption?.isInteractiveActive()) return 'preempted' as const;
      const block = await backgroundBlock(tx, now());
      if (block === 'yielded_to_foreground') return 'preempted' as const;
      if (block || !(await configured(tx))) return;
      const at = now();
      const delivery = { ownerId: EVENT_WAKE_OWNER, stepKey: wakeRef };
      const receipts = await listEffectRows(tx, { ...delivery, labels: [EVENT_WAKE_LABEL, MATCHED_WAKE_LABEL] });
      if (receipts.some(row => (row.result as { signalled: boolean }).signalled)) return;
      const held = await listMemoryHolds(tx);
      const directiveIds = matchStandingDirectives(await listStandingDirectives(tx, held), event).map(row => row.directiveId);
      if (directiveIds.length || (await listPendingWatches(tx, held)).some(row => watchMatchesEvent(row.watch, event, at)))
        return { directiveIds, fallback: false };
      if (!isHighSignalWake(event)) return;

      const filter = { ownerId: EVENT_WAKE_OWNER, label: EVENT_WAKE_LABEL };
      const [last] = await listEffectRows(tx, { ...filter, limit: 1 });
      const prior = last?.result as { at: number; signalled: boolean } | undefined;
      if (last?.stepKey === wakeRef) return { directiveIds, fallback: true };
      if (receipts.length || (prior && at - prior.at < EVENT_COOLDOWN_MS)) return;
      await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
        ...filter, ownerKind: 'session', stepKey: wakeRef, input: {}, result: { at, signalled: false },
      }));
      return { directiveIds, fallback: true };
    });
    if (admitted === 'preempted') return 'preempted';
    if (!admitted) return 'skipped';
    if (deps.preemption?.isInteractiveActive()) return 'preempted';
    await startOrWakeFacultyOrchestrator(client, await requestOrchestratorRef(), wakeRef, { taskQueue }, {
      beat: 'fast', eventKind: event.kind, directiveIds: admitted.directiveIds, source: 'event',
    });
    await host.lockedTx(async tx => {
      const delivery = { ownerId: EVENT_WAKE_OWNER, stepKey: wakeRef };
      if (admitted.fallback) await patchEffectResult(tx, { ...delivery, label: EVENT_WAKE_LABEL }, { signalled: true });
      else await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
        ...delivery, label: MATCHED_WAKE_LABEL, ownerKind: 'session', input: {}, result: { signalled: true },
      }));
    });
    facultyStarted = true;
    return 'woke';
  }
  async function wakeOnEvent(
    client: TemporalClient, taskQueue: string, wakeRef: string,
    event: MandateWakeEvent & { readonly kind: FacultyWakeEventKind },
  ): Promise<boolean> {
    return (await wakeOnEventInternal(client, taskQueue, wakeRef, event)) === 'woke';
  }
  async function relayWake(client: TemporalClient, taskQueue: string, slotKey: string, ref: WorkRef, id: string) {
    const preempted = () => requestError(409, '后台教研已让路或已暂停。', 'yielded_to_foreground');
    if (deps.preemption?.isInteractiveActive()) throw preempted();
    if (slotKey.startsWith(COALESCED_WAKE_PREFIX)) {
      const coalescedKind = slotKey.slice(COALESCED_WAKE_PREFIX.length);
      if (isFacultyWakeEventKind(coalescedKind)) {
        const retryAfterMs = await host.snapshot(async tx =>
          coalescedWakeRetryAfterMs(coalescedKind, await readWakeThrottleRecord(tx), now()));
        if (retryAfterMs > 0) throw requestError(409, '后台教研唤醒仍在节流窗口。', 'wake_throttled');
        const outcome = await wakeOnEventInternal(client, taskQueue, id, {
          kind: coalescedKind,
          summary: '',
          ...(coalescedKind === facultyEvents.attempt || coalescedKind === facultyEvents.assessed
            ? { mistakes: 'coalesced' }
            : {}),
        });
        if (outcome === 'preempted') throw preempted();
        if (outcome === 'woke') {
          await host.lockedTx(tx =>
            tx.withLearnerWrite(tick => markWakeDispatched(tx, tick, coalescedKind, now())));
        }
      }
    } else {
      const [kind, sourceId] = slotKey.split(':');
      if (kind === facultyEvents.settings) {
        await ensureFacultyStarted(
          (orchestratorRef, wakeRef) =>
            startOrWakeFacultyOrchestrator(client, orchestratorRef, wakeRef, { taskQueue }),
          id,
        );
      } else if (kind && sourceId) {
        const event = await host.snapshot(tx => readFacultyWakeEvent(tx, kind, factId(sourceId)));
        if (event) {
          const outcome = await wakeOnEventInternal(client, taskQueue, id, event);
          if (outcome === 'preempted') throw preempted();
        }
      }
    }
    await acknowledgeStartedWork(db, id);
    await finishWork(db, ref);
    return true;
  }
  return {
    advance, runDreaming, ensureFacultyStarted, relayWake, wakeOnEvent,
    requestOrchestratorRef, scanEntropy: scanDataEntropy,
    ...(deps.offeringArtifacts ? { offeringArtifacts: deps.offeringArtifacts } : {}),
    durableHandlers: { [FACULTY_CHILD_JOB_KIND]: childHandler } as Readonly<Record<string, DurableJobHandler>>,
    async runChild(executionRef: string, signal: AbortSignal): Promise<void> {
      if (!deps.jobs) throw new Error('faculty child execution requires a durable job manager');
      await deps.jobs.executeByExecutionRef(executionRef, { signal });
    },
  };
}

export type FacultyOrchestrator = ReturnType<typeof openFacultyOrchestrator>;

type StandingDirectiveRow = {
  readonly id: FactId; readonly rev: number; readonly directive: StandingDirective;
};
type MandateWakeEvent = {
  readonly kind: string; readonly summary: string;
  readonly mistakes?: string;
};
const isHighSignalWake = (event: MandateWakeEvent & { readonly kind: FacultyWakeEventKind }) =>
  event.kind === facultyEvents.material || event.kind === facultyEvents.connector ||
  event.kind === facultyEvents.rebuttal || event.kind === facultyEvents.directive ||
  event.kind === facultyEvents.memory || event.kind === facultyEvents.classroom ||
  ((event.kind === facultyEvents.attempt || event.kind === facultyEvents.assessed) && Boolean(event.mistakes));

type MatchedMandate = {
  readonly directiveId: FactId; readonly rev: number; readonly text: string; readonly matchKind: StandingDirective['match']['kind'];
};

export const listStandingDirectives = async (tx: ReadTransaction, held?: ReadonlySet<string>): Promise<StandingDirectiveRow[]> =>
  (await parseLiveFacts(tx, {
    types: [standingDirectiveType], purpose: held ? PURPOSE : 'storage', order: 'created_desc',
  }, standingDirective, { reverse: true }))
    .filter(r => !held?.has(r.id) && r.parsed.status !== 'cancelled').map(({ id, rev, parsed: directive }) => ({ id, rev, directive }));

export const matchStandingDirectives = (directives: readonly StandingDirectiveRow[], event: MandateWakeEvent): MatchedMandate[] =>
  directives.filter(row => directiveMatchesEvent(row.directive, event))
    .map(row => ({ directiveId: row.id, rev: row.rev, text: row.directive.text, matchKind: row.directive.match.kind }));

export async function readActiveMandate(
  tx: ReadTransaction, callerPurpose: string, id: string, rev: number | undefined, maySend: ExternalSourceRecipient = () => true,
) {
  const fact = await readAvailable(() => createAuthorizedFactReader(tx, callerPurpose, maySend).fact(factId(id), { mode: 'following' }));
  return fact?.type === standingDirectiveType && fact.ref.rev === rev && standingDirective(fact.value).status === 'active'
    ? fact : undefined;
}

export function openStandingMandates(db: Db, companion: LoadedModule) {
  const host = studioHost(db);
  return {
    read: () => host.snapshot(listStandingDirectives),
    write: openDirectiveActions(db, companion),
  };
}

export async function listPlaybookIds(tx: ReadTransaction, limit = 100, holds?: ReadonlySet<string>) {
  const held = holds ?? await listMemoryHolds(tx);
  const ids = await listFactIds(tx, { types: [playbookType], purpose: PURPOSE, order: 'changed_desc', limit: limit + held.size });
  return ids.filter(id => !held.has(id)).slice(0, limit);
}

export function openPlaybookEffectiveness(db: Db, learner: LoadedModule) {
  const host = studioHost(db);
  const command = host.boundHandler([learner], createStudioCommandHooks());
  return {
    read: () => {
      const guard = createStudioExternalSourceGuard(db);
      return guard.readScope(studioLearner, { readOnly: true }).read(async (tx, check) => {
        const first = host.read(tx, 'storage');
        const authorized = (purpose: string): ReadContext => ({
          ...first,
          fact: async <Value = Json>(id: FactId, options: FactReadOptions) =>
            (await guard.verifyFact(
              tx, await first.fact(id, options), purpose, check, false, 'learner',
            )) as FactSnapshot<Value>,
        });
        const entries = [];
        const now = Date.now();
        for (const id of await listFactIds(tx, { types: [playbookType], purpose: 'storage', order: 'changed_desc', limit: 100 })) {
          const current = await readAvailable(() => first.fact(id, { mode: 'following' }));
          if (!current) continue;
          const entry = playbook(current.value, { allowStatus: true });
          const expiry = playbookValidUntil(entry);
          if (expiry && Date.parse(expiry) <= now) continue;
          let evidence;
          try {
            await openReflection(authorized('background-research'), entry);
            evidence = await readPlaybookEvidence(tx, current, true);
            if (evidence) await Promise.all(evidence.verificationRefs.map(ref => openWitness(authorized('teaching'), ref, 'teaching')));
          } catch (error) {
            if (!isFactUnavailable(error) && guard.isUncheckedError(error)) throw error;
            continue;
          }
          entries.push({
            id, rev: current.ref.rev, version: entry.version, strategyId: entry.strategyId, category: entry.category,
            polarity: entry.polarity, triggerWhen: entry.trigger_when, actionHow: entry.action_how,
            status: entry.status === 'disputed' ? 'disputed' : statusFromLift(entry.polarity, evidence?.summary.verdict),
            counterexamples: entry.counterexamples, governance: entry.governance,
            origin: entry.dedup_meta.origin, evidence: evidence ?? null,
          });
        }
        return { entries };
      });
    },
    write(input: Record<string, unknown>, deletionWatermark: string) {
      if (typeof input.id !== 'string') throw requestError(400, '经验标识无效。');
      return command({
        actor: 'learner', purpose: 'storage', deletionWatermark, requestId: clientRequest(input.requestId),
        type: input.action === 'delete' ? retirePlaybookCommand : governPlaybookCommand,
        input: { id: input.id, expectedRev: input.expectedRev ?? null, ...(input.action !== 'delete' ? { action: input } : {}) } as Json,
      });
    },
  };
}
