import { createHash } from 'node:crypto';
import { ProviderTransportFailure } from '@mangekyo/executor-llm-transport';
import { AgentError } from '../../../executors/agent-platform/sanitize-kit.ts';
import { isLocalZeroCostProvider, runBackgroundSkill } from '../../../executors/teaching/authoring-shared.ts';
import {
  facultyCruiseSkill, type FacultyCruiseInput, type FacultyCruiseOutput, type FacultyDecisionOutput,
} from '../../../executors/teaching/skills/faculty-orchestrator-skill.ts';
import {
  reportActivityProgress, startOrWakeFacultyOrchestrator, withActivityProgressPulse,
  type FacultyOrchestratorRequest, type FacultyWakeEventKind,
} from '../../../executors/temporal/src/index.ts';
import type {
  FlywheelScheduleRequest, FlywheelStepOutcome, FlywheelTriggerKind, FlywheelWatchSpec, OrchestratorDecisionEnvelope,
} from '../../../kernel/src/faculty-flywheel-contracts.ts';
import {
  createAuthorizedFactReader, createCommandReadContext, factId, isFactUnavailable, listFactIds, listLiveFactRows, readAvailable,
  stableId as kernelStableId, type CommandHooks, type Db, type DbTransaction, type DurableJobHandler,
  type DurableJobManager, type FactId, type FactReadOptions, type FactSnapshot, type Json, type ReadContext,
  type ReadTransaction,
} from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import {
  DREAMING_ZERO_EFFECT_BREAKER_STRIKES, entropyWeight as weightFor, netEntropyReduction, rankEntropyDebts,
  zeroEffectCircuitState, type DataEntropyDimension, type DreamingNetEntropyStats, type EntropyDebtItem,
  type ZeroEffectOutcome,
} from '../../../modules/companion/data-entropy.ts';
import { dreamingOutcomeState, dreamingOutcomeType, recordDreamingOutcomeCommand } from '../../../modules/companion/dreaming-outcome.ts';
import { beatBudgetSplit, type CadenceBeat } from '../../../modules/companion/faculty-overview.ts';
import { inquiryBacklogEntry, inquiryBacklogEntryType, proposeInquiryCommand } from '../../../modules/companion/inquiry-backlog.ts';
import {
  orchestratorWatch, orchestratorWatchType, resolveOrchestratorWatchCommand, upsertOrchestratorWatchCommand,
  watchMatchesEvent, watchWakeAtMs,
} from '../../../modules/companion/orchestrator-watch.ts';
import { blackboardEntryType, dismissalIsActive, recordBlackboardCommand } from '../../../modules/companion/research-blackboard.ts';
import {
  directiveMatchesEvent, manageStandingDirectiveCommand, parseStandingDirectiveInput, standingDirective,
  standingDirectiveType, type StandingDirective,
} from '../../../modules/companion/standing-directive.ts';
import { openWitness } from '../../../modules/learner/views/memory-evidence.ts';
import {
  governPlaybookCommand, openReflection, playbook, playbookType, playbookValidUntil, retirePlaybookCommand, statusFromLift,
} from '../../../modules/learner/playbook.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { createExternalSourceGuard, type ExternalSourceRecipient } from '../core/context.ts';
import {
  clientRequest, confirmedEndpointCall, isRequestError, requestError, resolveAuthorizedProvider, runAuthorizedModelRoute,
} from '../core/endpoint-kit.ts';
import { runDurableEndpointEffect } from '../core/http-kit.ts';
import { stableId, studioHost, studioLearner, ulidExact } from '../core/identity.ts';
import { readPlaybookEvidence } from '../knowledge/learner-context.ts';
import type { FacultyDraft, FacultyReviewPort } from './faculty-artifacts.ts';
import { dispatchFacultySignals } from './faculty-signals.ts';
import { scanForegroundActive } from './research-maintenance.ts';
import {
  facultyModelBudget, listLiveFacts, MS_PER_DAY, openTrackedSource, parseLiveFacts, readLiveFact, recheckFactBasis, trySync,
} from './research-shared.ts';
import { currentResearchSettings } from './research-sources.ts';

/** PRD D07: paid background cruise budget defaults strictly to 0 unless explicitly configured. */
export function resolveCruiseBudgetUsd(raw: string | undefined): number {
  if (!raw?.trim()) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(100, Math.round(parsed * 10_000) / 10_000) : 0;
}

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
const PURPOSE = 'background-research';
const MAX_NOW = 4;
const BEAT_RECHECK_MS: Record<CadenceBeat, number> = { fast: 5 * 60_000, medium: 30 * 60_000, slow: MS_PER_DAY };

export type FacultyFlywheelPort = { readonly schedule?: (request: FlywheelScheduleRequest) => Promise<boolean> };
export type FacultyChildStepInput = {
  readonly goal: string; readonly scopeKey: string; readonly budgetUsd: number; readonly cruiseKey: string;
  readonly targetArtifactId?: string; readonly targetKind?: 'textbook_page' | 'cheatsheet' | 'living_mine';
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
  readonly cruiseBudgetUsd?: number; readonly now?: () => number;
};

const stableFactId = (...parts: string[]): FactId => factId(stableId(...parts));

export const classifyCruiseBeat = (hint: { readonly beat?: string; readonly eventKind?: string } | undefined): CadenceBeat =>
  hint?.beat === 'fast' || hint?.beat === 'medium' || hint?.beat === 'slow' ? hint.beat : hint?.eventKind ? 'fast' : 'medium';

export const toFlywheelWatchSpec = (
  t:
    | {
        readonly kind: 'on_scheduled_reverify'; readonly targetId: string;
        readonly targetKind: 'exam_spec' | 'playbook'; readonly fireAtMs: number;
      }
    | { readonly kind: 'on_event_kind'; readonly eventKinds: readonly string[] }
    | { readonly kind: 'on_timer'; readonly fireAtMs: number }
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

const listPendingWatches = async (tx: ReadTransaction): Promise<WatchRow[]> =>
  (await parseLiveFacts(tx, { types: [orchestratorWatchType] }, orchestratorWatch))
    .filter(r => r.parsed.status === 'pending').map(({ id, rev, parsed: watch }) => ({ id, rev, watch }));

const listInquiryBacklog = async (tx: ReadTransaction) =>
  (await parseLiveFacts(tx, { types: [inquiryBacklogEntryType], order: 'created_desc' }, inquiryBacklogEntry, { reverse: true, limit: 40 }))
    .map(({ id, rev, parsed: entry }) => ({ id, rev, entry }));

const listActiveDismissals = async (tx: ReadTransaction, nowMs: number) =>
  (await listLiveFacts(tx, { types: [blackboardEntryType], jsonField: ['kind', 'dismissal'] })).flatMap(({ value }) => {
    const d = value as Record<string, unknown> | null;
    return (
      d && typeof d.summary === 'string' &&
      dismissalIsActive(typeof d.cooldownUntilMs === 'number' ? d.cooldownUntilMs : undefined, nowMs)
    )
      ? [d.summary.slice(0, 200)] : [];
  });

export async function scanDataEntropy(tx: ReadTransaction, nowMs: number): Promise<readonly EntropyDebtItem[]> {
  const items: EntropyDebtItem[] = [];
  const push = (dimension: DataEntropyDimension, subjectId: string, detail: string, ageDays = 0) =>
    items.push({ dimension, subjectId, detail, ageDays, weight: weightFor(dimension, ageDays) });
  const safeIds = (q: Parameters<typeof listFactIds>[1]) => listFactIds(tx, q).catch(() => [] as FactId[]);
  const safeRows = (q: Parameters<typeof listLiveFacts>[1]) => listLiveFacts(tx, q).catch(() => []);
  const [conceptIds, nameIds, edgeRows, pageRows, questionIds, stateRows] = await Promise.all([
    safeIds({ types: ['content.asset'], jsonField: ['kind', 'concept'] }), safeIds({ types: ['companion.knowledgeName'] }),
    safeRows({ types: ['content.knowledgeEdge'] }), safeRows({ types: ['content.textbookPage'] }),
    safeIds({ types: ['content.asset'], jsonField: ['kind', 'question'] }), safeRows({ types: ['content.questionState'] }),
  ]);
  const linked = new Set(edgeRows.flatMap(({ value }) => {
    const e = value as { from?: { sourceUse?: { id?: string } }; to?: { sourceUse?: { id?: string } } } | null;
    return [e?.from?.sourceUse?.id, e?.to?.sourceUse?.id].filter((id): id is string => typeof id === 'string');
  }));
  for (const id of [...conceptIds, ...nameIds].filter(id => !linked.has(id)).slice(0, 12))
    push('orphan_knowledge_nodes', id, '图谱节点没有任何知识边连接');
  for (const r of pageRows
    .map(r => ({
      id: r.id, title: (r.value as { title?: string } | null)?.title ?? r.id, bytes: Buffer.byteLength(JSON.stringify(r.value)),
    }))
    .filter(r => r.bytes > 64 * 1024).sort((a, b) => b.bytes - a.bytes).slice(0, 12)) {
    push('bloated_textbook_pages', r.id, `教材页「${r.title}」体量 ${Math.round(r.bytes / 1024)}KB 超过健康上限`);
  }
  const clustered = new Set(stateRows.map(r => (r.value as { questionId?: string } | null)?.questionId).filter(Boolean));
  const unclustered = questionIds.filter(id => !clustered.has(id)).length;
  if (unclustered > 24) push('unclustered_questions', 'question-corpus', `${unclustered} 道题缺少处置/归簇状态`);

  const read = createCommandReadContext(tx, PURPOSE);
  for (const id of await listPlaybookIds(tx, 24)) {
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
    const last = evidence?.summary.lastEvidenceAt;
    if (typeof last === 'string') {
      const age = Math.floor((nowMs - Date.parse(last)) / MS_PER_DAY);
      if (age >= 60 && ['verified', 'anti_verified', 'stale_review'].includes(String(evidence?.summary.verdict)))
        push('stale_verified_playbooks', id, `方法已 ${age} 天无新证据`, age);
    }
  }
  return rankEntropyDebts(items, 16);
}

async function listRevisitCandidates(tx: ReadTransaction) {
  const [pages, questions] = await Promise.all([
    listLiveFacts(tx, { types: ['content.textbookPage'], purpose: PURPOSE, order: 'changed_desc', limit: 12 }).catch(() => []),
    listLiveFacts(tx, { types: [blackboardEntryType], jsonField: ['kind', 'question'] }).catch(() => []),
  ]);
  const counts = new Map<string, number>();
  for (const { value } of questions) {
    const refs = (value as { refs?: readonly { id?: string }[] } | null)?.refs;
    if (!Array.isArray(refs)) continue;
    for (const refId of new Set(refs.map(r => r?.id).filter((id): id is string => typeof id === 'string')))
      counts.set(refId, (counts.get(refId) ?? 0) + 1);
  }
  return pages.map(r => ({
    id: r.id, rev: r.rev, kind: 'textbook_page' as const, title: r.id, openContradictionCount: counts.get(r.id) ?? 0,
  }));
}

export function openFacultyOrchestrator(deps: FacultyOrchestratorDeps) {
  const { db } = deps;
  const host = studioHost(db);
  const hooks = deps.hooks ?? createStudioCommandHooks();
  const now = () => deps.now?.() ?? Date.now();
  const learnerKey = String(studioLearner);
  const isEnabled = deps.isResearchEnabled ?? (async (tx: ReadTransaction) => (await currentResearchSettings(tx))?.enabled === true);
  const researchEnabled = () => host.snapshot(isEnabled);
  const dreamingStateId = () => stableFactId('dreaming-state', learnerKey);

  const emit = (tx: DbTransaction, type: string, input: unknown, requestId: string, actor: 'companion' | 'learner' = 'companion') =>
    host.boundHandler(deps.modules, hooks, tx)({ actor, purpose: PURPOSE, type, input: input as Json, requestId });

  const proposeInquiry = (
    tx: DbTransaction,
    p: {
      readonly dedupKey: string; readonly kind: string; readonly subjectIds: readonly string[];
      readonly rationale: string; readonly suggestedSmallBudget: number;
    },
    queuedCount: number,
  ) => emit(
    tx, proposeInquiryCommand,
    {
      id: stableFactId('inquiry', learnerKey, p.dedupKey), queuedCount,
      entry: {
        dedupKey: p.dedupKey, kind: p.kind, subjectIds: p.subjectIds, rationale: p.rationale,
        suggestedSmallBudget: p.suggestedSmallBudget,
      },
    },
    `propose-inquiry-${p.dedupKey}`,
  ).then(() => 1).catch(() => 0);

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
    if (await readActiveMandate(tx, PURPOSE, id, rev)) {
      await emit(
        tx, manageStandingDirectiveCommand, { action: 'mark_fired', id, expectedRev: rev, firedAt },
        stableId('mandate-execution', id, runId), 'learner',
      );
    }
  }

  async function applyCruiseOutput(
    tx: DbTransaction, output: FacultyCruiseOutput, cruiseKey: string, nowMs: number, dueWatches: readonly WatchRow[], signal: AbortSignal,
  ) {
    let inquiriesProposed = 0;
    const nowDecisions: Extract<FacultyDecisionOutput, { readonly decision: 'Now' }>[] = [];
    for (const d of output.decisions) {
      if (signal.aborted) break;
      if (d.decision === 'Now' && nowDecisions.length < MAX_NOW) nowDecisions.push(d);
      else if (d.decision === 'Watch') {
        const t = d.watchTrigger;
        const trigger = t.kind === 'on_scheduled_reverify'
          ? { kind: 'on_scheduled_reverify' as const, targetId: t.targetId, targetKind: t.targetKind }
          : t.kind === 'on_event_kind' ? { kind: 'on_event_kind' as const, eventKinds: t.eventKinds } : { kind: 'on_timer' as const };
        await emit(tx, upsertOrchestratorWatchCommand, {
          id: stableFactId('orchestrator-watch', learnerKey, cruiseKey, d.dedupKey), dedupKey: d.dedupKey, trigger,
          ...('fireAtMs' in t ? { fireAtMs: t.fireAtMs } : {}), expiresAtMs: d.expiresAtMs, rationale: d.rationale,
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
    const backlog = await listInquiryBacklog(tx);
    const queuedCount = backlog.filter(r => r.entry.status === 'queued' || r.entry.status === 'advancing').length;
    const knownKeys = new Set(backlog.map(r => r.entry.dedupKey));
    for (const p of output.inquiryProposals) {
      if (signal.aborted) break;
      if (!knownKeys.has(p.dedupKey)) inquiriesProposed += await proposeInquiry(tx, p, queuedCount + inquiriesProposed);
    }
    return { inquiriesProposed, nowDecisions };
  }

  async function runDreamingCycle(nowMs: number, entropy: readonly EntropyDebtItem[], signal: AbortSignal) {
    const admission = await host.snapshot(async tx => {
      const row = await readLiveFact(tx, dreamingStateId(), dreamingOutcomeType).catch(() => null);
      const outcomes = (row && trySync(() => dreamingOutcomeState(row.value).outcomes)) || [];
      return dreamingAdmission({ zeroEffectOutcomes: outcomes, failures: outcomes, nowMs });
    });
    if (admission.status === 'skip' || signal.aborted) return;
    await host.lockedTx(async tx => {
      if (signal.aborted) return;
      const backlog = await listInquiryBacklog(tx);
      let count = 0;
      for (const debt of entropy.slice(0, 8)) {
        const kind = debt.dimension === 'orphan_knowledge_nodes' ? 'orphan_page' : 'coverage_gap';
        const dedupKey = `dream-lint-${kind}-${debt.subjectId}`.slice(0, 160);
        if (!backlog.some(r => r.entry.dedupKey === dedupKey)) {
          count += await proposeInquiry(tx, {
            dedupKey, kind: wikiLintFindingToInquiryKind(kind), subjectIds: [debt.subjectId],
            rationale: debt.detail.slice(0, 600), suggestedSmallBudget: 0.2,
          }, backlog.length + count);
        }
      }
      await emit(
        tx, recordDreamingOutcomeCommand,
        { id: dreamingStateId(), record: { atMs: nowMs, failed: false, wroteFactCount: count, netReduction: 0 } },
        `dream-outcome-${kernelStableId(String(nowMs), 's', String(count))}`,
      ).catch(() => undefined);
    });
  }

  async function advance(request: FacultyOrchestratorRequest, signal: AbortSignal) {
    if (!(await researchEnabled())) return { status: 'disabled' as const };
    const wallNow = now();
    const nowMs = request.cruiseAtMs ?? Math.floor(wallNow / 300_000) * 300_000;
    const wait = (recheckAtMs = nowMs + 60_000) => ({ status: 'waiting' as const, recheckAtMs });
    const beat = classifyCruiseBeat(request.wakeHint);
    if (beat === 'slow' && deps.flywheel?.schedule) {
      const reviewed = await deps.flywheel.schedule({
        beat, entrypoint: 'intervention-lift-batch', trigger: 'on_weekly_audit', budgetUsd: 0, signal,
      }).catch(() => false);
      if (!reviewed) return { ...wait(), weeklyAuditDeferred: true as const };
    }
    const cruiseKey = `cruise-${kernelStableId(request.orchestratorRef, request.wakeRef ?? String(Math.floor(nowMs / 300_000)), beat)}`;
    const eventKind = request.wakeHint?.eventKind;
    const cruiseTrigger: FlywheelTriggerKind = eventKind === 'connector.delta'
      ? 'on_standing_directive_external_source_delta'
      : eventKind === 'on_attempt_assessed' ? 'on_attempt_assessed' : eventKind ? 'on_watch_triggered' : 'on_entropy_sweep';
    if (signal.aborted) return wait();

    const phase1 = await host.snapshot(async tx => {
      const [entropy, watches, backlog, allDirectives, revisitCandidates, dismissedKeys] = await Promise.all([
        scanDataEntropy(tx, nowMs), listPendingWatches(tx), listInquiryBacklog(tx), listStandingDirectives(tx),
        beat === 'fast' ? Promise.resolve([]) : listRevisitCandidates(tx), listActiveDismissals(tx, nowMs),
      ]);
      const matchedIds = new Set(request.wakeHint?.directiveIds ?? []);
      const directives = allDirectives.filter(r => matchedIds.has(r.id) && r.directive.status === 'active');
      const dueWatches = watches.filter(({ watch }) => {
        const at = watchWakeAtMs(watch);
        return (at !== undefined && at <= wallNow && at <= watch.expiresAtMs) ||
          (eventKind !== undefined && watchMatchesEvent(watch, { kind: eventKind }, wallNow));
      });
      const dueIds = new Set(dueWatches.map(r => r.id));
      const split = beatBudgetSplit(beat, deps.cruiseBudgetUsd ?? 0);
      const openBacklog = backlog.filter(r => r.entry.status !== 'verified' && r.entry.status !== 'dismissed');
      const input: FacultyCruiseInput = {
        beat, currentDate: new Date(nowMs).toISOString().slice(0, 10), nowMs,
        maintenanceUsd: split.maintenanceUsd, explorationUsd: split.explorationUsd, mandateTexts: [],
        overview: {
          pendingTodos: [], dismissedKeys, revisitCandidates,
          recentSignals: eventKind ? [{ kind: eventKind, summary: eventKind }] : [],
          inquiryBacklog: openBacklog.map(r => ({ dedupKey: r.entry.dedupKey, kind: r.entry.kind, rationale: r.entry.kind })),
          entropyTop: entropy.map(({ dimension, subjectId, weight }) => ({ dimension, subjectId, detail: dimension, weight })),
          activeWatches: watches.filter(r => !dueIds.has(r.id) && r.watch.expiresAtMs > wallNow)
            .map(r => ({ dedupKey: r.watch.dedupKey, expiresAtMs: r.watch.expiresAtMs })),
          firedWatches: dueWatches.map(({ watch }) => ({ dedupKey: watch.dedupKey, rationale: watch.trigger.kind })),
        },
      };
      const nextWatchAtMs = watches.map(r => watchWakeAtMs(r.watch)).filter((t): t is number => t !== undefined && t > wallNow)
        .reduce((m, t) => Math.min(m, t), Number.POSITIVE_INFINITY);
      return {
        input, directives, dueWatches, entropy,
        backlogForSignals: openBacklog.map(r => ({
          dedupKey: r.entry.dedupKey, kind: r.entry.kind, rationale: r.entry.rationale, subjectIds: r.entry.subjectIds,
        })),
        expiredWatches: watches.filter(r => !dueIds.has(r.id) && r.watch.expiresAtMs <= wallNow),
        nextWatchAtMs: Number.isFinite(nextWatchAtMs) ? nextWatchAtMs : null,
      };
    });
    if (signal.aborted) return wait();
    return withActivityProgressPulse(async () => {
      if (beat !== 'fast') await runDreamingCycle(nowMs, phase1.entropy, signal);

      const configuredBudgetUsd = deps.cruiseBudgetUsd ?? 0;
      const activeProvider = await resolveAuthorizedProvider({
        task: 'background', background: true, loadProvider: deps.loadProvider,
      }).catch(() => undefined);
      const localZeroCost = Boolean(activeProvider && isLocalZeroCostProvider(activeProvider.provider));
      const allowLlmCruise = configuredBudgetUsd > 0 || localZeroCost;

      let [spawnedChildren, advanced] = [0, false];

      const signalResult = await dispatchFacultySignals({
        db, ...(deps.jobs ? { jobs: deps.jobs } : {}), cruiseKey,
        dismissedKeys: phase1.input.overview.dismissedKeys, inquiryBacklog: phase1.backlogForSignals,
        allowLlmDispatch: allowLlmCruise, budgetUsd: configuredBudgetUsd, zeroCostOnly: configuredBudgetUsd <= 0 && localZeroCost,
        emit: (tx, type, body, requestId) => emit(tx, type, body, requestId), signal,
      }).catch(() => ({
        classroomPrepDispatched: 0, adversarialDispatched: 0, conceptualSurgeryRecorded: 0, livingMineDispatched: 0,
      }));
      spawnedChildren += signalResult.classroomPrepDispatched + signalResult.adversarialDispatched + signalResult.livingMineDispatched;
      advanced ||= signalResult.conceptualSurgeryRecorded > 0;

      const directiveIds = request.wakeHint?.directiveIds ?? [];
      const batches = Array.from({ length: Math.max(1, Math.ceil(directiveIds.length / MAX_NOW)) }, (_, i) =>
        directiveIds.slice(i * MAX_NOW, (i + 1) * MAX_NOW),
      );

      for (const [batchIndex, batch] of batches.entries()) {
        if (signal.aborted || !allowLlmCruise) break;
        reportActivityProgress();
        const resolved = await runAuthorizedModelRoute('background', async (route, audit) => {
          const routeLocalFree = isLocalZeroCostProvider(route.provider);
          if (configuredBudgetUsd <= 0 && !routeLocalFree) {
            throw requestError(409, '后台付费巡航额度为零，跳过云端模型调用。', 'cruise_budget_zero');
          }
          const effectivePlanSplit = configuredBudgetUsd > 0 ? beatBudgetSplit(beat, configuredBudgetUsd) : beatBudgetSplit(beat, 1);
          const cruiseBudget = facultyModelBudget(
            configuredBudgetUsd > 0 ? (configuredBudgetUsd * 0.5 ** (audit(undefined).fallbackHop + 1)) / (2 * batches.length) : 0,
          );
          const live = async (tx: ReadTransaction) => {
            signal.throwIfAborted();
            if (!(await isEnabled(tx)) || (await scanForegroundActive(tx)))
              throw requestError(409, '后台教研已让路或已暂停。', 'yielded_to_foreground');
          };
          const { input, facts } = await host.snapshot(async tx => {
            await live(tx);
            const facts = new Map<FactId, FactSnapshot>();
            const mandates: { id: string; rev: number; text: string }[] = [];
            for (const row of phase1.directives.filter(r => batch.includes(r.id))) {
              const fact = await readActiveMandate(tx, PURPOSE, row.id, row.rev, route.maySend);
              if (!fact) continue;
              facts.set(fact.ref.id, fact);
              mandates.push({ id: row.id, rev: row.rev, text: row.directive.text });
            }
            const revisitCandidates = [];
            for (const candidate of phase1.input.overview.revisitCandidates) {
              const opened = new Map<FactId, FactSnapshot>();
              const source = await openTrackedSource(tx, candidate.id, PURPOSE, route.maySend, f => opened.set(f.ref.id, f));
              if (source?.rev !== candidate.rev) continue;
              for (const [id, f] of opened) facts.set(id, f);
              revisitCandidates.push({ ...candidate, title: source.title });
            }
            return {
              facts,
              input: {
                ...phase1.input, maintenanceUsd: effectivePlanSplit.maintenanceUsd / (2 * batches.length),
                explorationUsd: effectivePlanSplit.explorationUsd / (2 * batches.length),
                overview: { ...phase1.input.overview, revisitCandidates }, mandates,
              },
            };
          });
          const authorize = async (tx: ReadTransaction) => {
            await route.authorize?.();
            await live(tx);
            await recheckFactBasis(tx, PURPOSE, facts.values(), route.maySend);
          };
          // Wave 0 erasure binding: record all sourceFactIds so eraseOriginal purges cruise effect rows cleanly.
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
                  const completed = await runBackgroundSkill(facultyCruiseSkill, input, {
                    provider: route.provider, requestId, signal,
                    transport: cruiseBudget(route.provider.activeProviderId, async () => {
                      await route.authorize?.();
                      signal.throwIfAborted();
                    }),
                  });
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
        if (!resolved || signal.aborted) continue;
        const dueWatches = phase1.dueWatches.filter(row => resolved.dueWatches.some(w => w.id === row.id && w.rev === row.rev));
        const application = await host.lockedTx(async tx => {
          if (!(await isEnabled(tx)) || (await scanForegroundActive(tx)) || signal.aborted) return;
          const read = createAuthorizedFactReader(tx, PURPOSE, resolved.maySend);
          for (const w of resolved.witnesses) {
            const cur = await readAvailable(() => read.fact(w.id, { mode: 'following' }));
            if (!cur || cur.ref.rev !== w.rev || cur.accessEpoch !== w.epoch) return;
          }
          const app = await applyCruiseOutput(tx, resolved.output, cruiseKey, nowMs, dueWatches, signal);
          for (const row of phase1.expiredWatches) await consumeWatch(tx, row, 'cancelled');
          return app;
        });
        if (!application) continue;
        advanced ||= application.inquiriesProposed > 0;
        for (const d of application.nowDecisions) {
          if (signal.aborted) break;
          const envelope = toOrchestratorDecisionEnvelope(d);
          const mandate = resolved.mandates.find(r => r.id === d.mandateId);
          if (d.mandateId && !mandate) continue;
          let [committed, firedMandate] = [false, false];
          if (deps.flywheel?.schedule && envelope.entrypoint) {
            committed = await deps.flywheel.schedule({
              beat, entrypoint: envelope.entrypoint, trigger: cruiseTrigger,
              ...(d.targetArtifactId && ulidExact.test(d.targetArtifactId) ? { subjectIds: [factId(d.targetArtifactId)] } : {}),
              budgetUsd: configuredBudgetUsd > 0 ? envelope.budgetUsd : 0, signal,
            });
            firedMandate = committed && Boolean(mandate);
          } else if (deps.jobs && d.targetKind) {
            await deps.jobs.start(FACULTY_CHILD_JOB_KIND, {
              goal: d.goal, scopeKey: d.scopeKey, budgetUsd: configuredBudgetUsd > 0 ? d.budgetUsd : 0,
              cruiseKey, targetKind: d.targetKind, needsBlindReview: true,
              ...(configuredBudgetUsd <= 0 && resolved.routeLocalFree ? { zeroCostOnly: true } : {}),
              ...(d.targetArtifactId ? { targetArtifactId: d.targetArtifactId } : {}),
              ...(mandate ? { mandateId: mandate.id, mandateRev: mandate.rev } : {}),
              requestId: stableId('faculty-child', cruiseKey, d.dedupKey, mandate?.id ?? ''),
            });
            spawnedChildren += 1;
            committed = true;
          }
          const due = committed ? dueWatches.find(r => r.watch.dedupKey === d.dedupKey) : undefined;
          if (firedMandate || due) {
            await host.lockedTx(async tx => {
              if (firedMandate && mandate) await markMandate(tx, mandate.id, mandate.rev, cruiseKey, new Date(now()).toISOString());
              if (due) await consumeWatch(tx, due, 'fired');
            });
          }
        }
      }
      if (signal.aborted) return wait();
      const recheckAtMs = phase1.nextWatchAtMs !== null
        ? Math.min(nowMs + BEAT_RECHECK_MS[beat], phase1.nextWatchAtMs) : nowMs + BEAT_RECHECK_MS[beat];
      return spawnedChildren > 0 || advanced ? { status: 'advanced' as const, spawnedChildren } : wait(recheckAtMs);
    }, { signal });
  }

  const childHandler: DurableJobHandler = {
    lane: 'bg-staff-speculative',
    async run(ctx) {
      return withActivityProgressPulse(async () => {
        const raw = ctx.input as unknown as FacultyChildStepInput;
        const configuredBudget = deps.cruiseBudgetUsd ?? 0;
        const resolvedAuthor = configuredBudget <= 0
          ? await resolveAuthorizedProvider({ task: 'authoring', background: true, loadProvider: deps.loadProvider }).catch(() => undefined)
          : undefined;
        const allowZeroCost =
          configuredBudget <= 0 &&
          (raw.zeroCostOnly === true || Boolean(resolvedAuthor && isLocalZeroCostProvider(resolvedAuthor.provider)));
        const budgetUsd = configuredBudget > 0 ? Math.min(raw.budgetUsd, configuredBudget) : 0;
        const input = { ...raw, budgetUsd, ...(allowZeroCost ? { zeroCostOnly: true } : {}) };
        const runId = `run-${ctx.requestId}`;
        const outcome = (status: 'mutated' | 'watch_only' | 'dismissed' | 'no_op', wroteFactRefs: readonly FactRefLite[] = []) =>
          conformFlywheelStepOutcome({ status, wroteFactRefs });
        if (!input.goal || !input.scopeKey || !Number.isFinite(input.budgetUsd) || (input.budgetUsd <= 0 && !allowZeroCost))
          return outcome('dismissed');
        ctx.signal.throwIfAborted();
        if (
          !(await researchEnabled()) ||
          (input.mandateId && input.mandateRev &&
            !(await host.snapshot(tx => readActiveMandate(tx, PURPOSE, input.mandateId!, input.mandateRev))))
        ) return outcome('no_op');
        const runCtx = { runId, signal: ctx.signal };
        const execution = await deps.childExecutor?.(input, runCtx);
        reportActivityProgress();
        const draft = execution?.draft;
        const draftId = draft && (await deps.retainChildDraft?.(input, draft, runCtx));
        const blind = draft && (await deps.reviewChildArtifact?.(input, draft, runCtx).catch(() => undefined));
        reportActivityProgress();
        ctx.signal.throwIfAborted();
        const published = draft && blind?.verdict === 'pass'
          ? ((await deps.publishChildArtifact?.(input, draft, { ...runCtx, blindFindings: blind.findings.length }))?.wroteFactRefs ?? [])
          : [];
        const refs = published.length ? published : (execution?.wroteFactRefs ?? []);
        if (refs.length || draftId) {
          await host.lockedTx(async tx => {
            if (input.mandateId && input.mandateRev)
              await markMandate(tx, input.mandateId, input.mandateRev, runId, new Date(now()).toISOString());
            if (refs.length) {
              await emit(tx, recordBlackboardCommand, {
                action: 'append', id: stableFactId('blackboard-entry', learnerKey, runId, execution!.summary.slice(0, 80)),
                entry: { kind: 'finding', summary: execution!.summary, refs, ownerRunId: runId, entryVersion: 1 },
              }, `blackboard-${runId}-${input.scopeKey}-finding`).catch(() => undefined);
            }
          });
        }
        return outcome(refs.length ? 'mutated' : draft ? 'watch_only' : 'no_op', refs);
      }, { signal: ctx.signal });
    },
  };

  const requestOrchestratorRef = (): string => {
    const hex = createHash('sha256').update(`faculty-orchestrator:${learnerKey}`).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  };
  async function wakeOnEvent(
    client: TemporalClient, taskQueue: string, wakeRef: string,
    event: { readonly kind: FacultyWakeEventKind; readonly summary: string },
  ): Promise<boolean> {
    if (!(await researchEnabled())) return false;
    const { directiveIds, watchMatches } = await host.snapshot(async tx => ({
      directiveIds: matchStandingDirectives(await listStandingDirectives(tx), event).map(r => r.directiveId),
      watchMatches: (await listPendingWatches(tx)).some(r => watchMatchesEvent(r.watch, event, now())),
    }));
    if (!directiveIds.length && !watchMatches) return false;
    await startOrWakeFacultyOrchestrator(client, requestOrchestratorRef(), wakeRef, { taskQueue }, {
      beat: 'fast', eventKind: event.kind, directiveIds, source: 'event',
    });
    return true;
  }
  return {
    advance, wakeOnEvent, requestOrchestratorRef, scanEntropy: scanDataEntropy,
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
  readonly source?: 'standing' | 'companion_directive';
};
type MandateWakeEvent = {
  readonly kind: string; readonly summary: string;
  readonly factChanges?: readonly { readonly factType: string; readonly factId: string }[];
};
type MatchedMandate = {
  readonly directiveId: FactId; readonly rev: number; readonly text: string; readonly matchKind: StandingDirective['match']['kind'];
};

export const listStandingDirectives = async (tx: ReadTransaction): Promise<StandingDirectiveRow[]> =>
  (await parseLiveFacts(tx, { types: [standingDirectiveType], order: 'created_desc' }, standingDirective, { reverse: true }))
    .filter(r => r.parsed.status !== 'cancelled').map(({ id, rev, parsed: directive }) => ({ id, rev, directive }));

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

async function listAllLearnerDirectives(tx: ReadTransaction): Promise<StandingDirectiveRow[]> {
  const standing = await listStandingDirectives(tx);
  const claimRows = await listLiveFactRows(tx, { types: ['companion.claim'], order: 'changed_desc' });
  const nowMs = Date.now();
  const superseded = new Set<string>();
  for (const row of claimRows) {
    const sup = row.data && typeof row.data === 'object' ? (row.data as { supersedes?: { id?: unknown } }).supersedes?.id : undefined;
    if (typeof sup === 'string') superseded.add(sup);
  }
  const seenText = new Set(standing.map(r => r.directive.text.trim()));
  const fromCompanion: StandingDirectiveRow[] = [];
  for (const row of claimRows) {
    if (superseded.has(row.id) || !row.data || typeof row.data !== 'object') continue;
    const d = row.data as Record<string, unknown>;
    if (d.authority !== 'directive' || d.action === 'forget') continue;
    if (d.category !== 'preference' && d.category !== 'refusal') continue;
    if (typeof d.valid_until === 'string' && Date.parse(d.valid_until) <= nowMs) continue;
    const text = typeof d.text === 'string' ? d.text.trim().slice(0, 800) : '';
    if (!text || seenText.has(text)) continue;
    seenText.add(text);
    fromCompanion.push({
      id: row.id, rev: row.currentRev, source: 'companion_directive',
      directive: { text, match: { kind: 'any_delta' }, status: 'active', directivesVersion: 1, fireCount: 0 },
    });
  }
  return [...standing, ...fromCompanion];
}

export function openStandingMandates(db: Db, companion: LoadedModule) {
  const host = studioHost(db);
  const command = host.boundHandler([companion], createStudioCommandHooks());
  return {
    read: () => host.snapshot(listAllLearnerDirectives),
    write(input: Record<string, unknown>, deletionWatermark: string) {
      if (input.action === 'mark_fired') throw requestError(400, '不能直接写入触发回执。');
      const requestId = clientRequest(input.requestId);
      const id = input.action === 'create' ? kernelStableId('standing-directive', host.learner, requestId) : input.id;
      let parsed: Json;
      try { parsed = parseStandingDirectiveInput({ ...input, id }) as Json; } catch (error) {
        throw requestError(400, error instanceof Error ? error.message : '长期嘱托格式无效。');
      }
      return command({
        actor: 'learner', purpose: 'storage', type: manageStandingDirectiveCommand, requestId, deletionWatermark, input: parsed,
      });
    },
  };
}

export const listPlaybookIds = (tx: ReadTransaction, limit = 100) =>
  listFactIds(tx, { types: [playbookType], order: 'changed_desc', limit });

export function openPlaybookEffectiveness(db: Db, learner: LoadedModule) {
  const host = studioHost(db);
  const command = host.boundHandler([learner], createStudioCommandHooks());
  return {
    read: () => {
      const guard = createExternalSourceGuard(db);
      return guard.readScope(studioLearner, { readOnly: true }).read(async (tx, check) => {
        const first = host.read(tx, 'storage');
        const authorized: ReadContext = {
          ...first,
          fact: async <Value = Json>(id: FactId, options: FactReadOptions) =>
            (await guard.verifyFact(
              tx, await first.fact(id, options), 'background-research', check, false, 'learner',
            )) as FactSnapshot<Value>,
        };
        const entries = [];
        const now = Date.now();
        for (const id of await listPlaybookIds(tx)) {
          const current = await readAvailable(() => first.fact(id, { mode: 'following' }));
          if (!current) continue;
          const entry = playbook(current.value, { allowStatus: true });
          const expiry = playbookValidUntil(entry);
          if (expiry && Date.parse(expiry) <= now) continue;
          let evidence;
          try {
            await openReflection(authorized, entry);
            evidence = await readPlaybookEvidence(tx, current);
            if (evidence) await Promise.all(evidence.verificationRefs.map(ref => openWitness(authorized, ref, 'background-research')));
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
