import { createHash } from 'node:crypto';
import { ProviderTransportFailure } from '@mangekyo/executor-llm-transport';
import { AgentError } from '../../executors/agent-platform/sanitize-kit.ts';
import {
  beatBudgetSplit, type CadenceBeat,
} from '../../modules/companion/faculty-overview.ts';
import { entropyWeight as weightFor, rankEntropyDebts, type DataEntropyDimension, type EntropyDebtItem } from '../../modules/companion/data-entropy.ts';
import { inquiryBacklogEntry, inquiryBacklogEntryType, proposeInquiryCommand } from '../../modules/companion/inquiry-backlog.ts';
import {
  dreamingOutcomeState, dreamingOutcomeType, recordDreamingOutcomeCommand,
} from '../../modules/companion/dreaming-outcome.ts';
import {
  orchestratorWatch, orchestratorWatchType, upsertOrchestratorWatchCommand, resolveOrchestratorWatchCommand, watchMatchesEvent, watchWakeAtMs,
} from '../../modules/companion/orchestrator-watch.ts';
import {
  blackboardEntryType, dismissalIsActive, recordBlackboardCommand,
} from '../../modules/companion/research-blackboard.ts';
import {
  createAuthorizedFactReader, createCommandReadContext, factId, readAvailable, stableId as kernelStableId,
  type CommandHooks, type Db, type DbTransaction, type DurableJobHandler, type DurableJobManager, type FactId, type FactSnapshot, type Json, type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import type {
  FlywheelScheduleRequest, FlywheelStepOutcome, FlywheelTriggerKind, FlywheelWatchSpec,
  OrchestratorDecisionEnvelope,
} from '../../kernel/src/faculty-flywheel-contracts.ts';
import {
  startOrWakeFacultyOrchestrator, type FacultyOrchestratorRequest,
} from '../../executors/temporal/src/index.ts';

type TemporalClient = Parameters<typeof startOrWakeFacultyOrchestrator>[0];
import {
  facultyCruiseSkill, type FacultyCruiseInput, type FacultyCruiseOutput, type FacultyDecisionOutput,
} from '../../executors/teaching/skills/faculty-orchestrator-skill.ts';
import { runBackgroundSkill } from '../../executors/teaching/authoring-shared.ts';
import type { FacultyDraft, FacultyReviewPort } from './faculty-artifacts.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { confirmedEndpointCall, isRequestError, requestError, runAuthorizedModelRoute } from '../host-core/endpoint-kit.ts';
import { runDurableEndpointEffect } from '../host-core/http-kit.ts';
import { facultyModelBudget } from './faculty-model-budget.ts';
import { stableId, studioHost, studioLearner, ulidExact } from '../host-core/identity.ts';
import { listPlaybookIds } from './playbook-effectiveness.ts';
import { readPlaybookEvidence } from '../knowledge/playbook-recall.ts';
import { openReflection, playbook, playbookType } from '../../modules/learner/playbook.ts';
import { resolveSource } from '../knowledge/source-read.ts';
import { currentResearchSettings } from './research-sources.ts';
import { manageStandingDirectiveCommand, standingDirective } from '../../modules/companion/standing-directive.ts';
import { listStandingDirectives, matchStandingDirectives, standingDirectiveType } from './standing-mandate.ts';
import { scanForegroundActive } from './research-maintenance.ts';
import {
  dreamingAdmission, wikiLintFindingToInquiryKind,
} from './dreaming.ts';

export const FACULTY_CHILD_JOB_KIND = 'faculty_child';
export const FACULTY_CRUISE_EFFECT_LABEL = 'faculty-cruise-v1';
export const FACULTY_CHILD_EFFECT_LABEL = 'faculty-child-v1';
export const FACULTY_BLIND_EFFECT_LABEL = 'faculty-blind-review-v1';
const MAX_NOW_CHILDREN_PER_CRUISE = 4;
const BEAT_RECHECK_MS: Record<CadenceBeat, number> = {
  fast: 5 * 60_000,
  medium: 30 * 60_000,
  slow: 24 * 60 * 60_000,
};

/** Frozen typed port: MAN-23 runtime plugs in here; parent connects it at assembly time. */
export type FacultyFlywheelPort = {
  readonly schedule?: (request: FlywheelScheduleRequest) => Promise<boolean>;
};

export type FacultyChildStepInput = {
  readonly goal: string;
  readonly scopeKey: string;
  readonly budgetUsd: number;
  readonly cruiseKey: string;
  readonly targetArtifactId?: string;
  readonly targetKind?: 'textbook_page' | 'cheatsheet';
  readonly needsBlindReview?: boolean;
  readonly mandateId?: string;
  readonly mandateRev?: number;
  readonly retainedDraftId?: string;
};

export type FacultyChildExecutor = (
  step: FacultyChildStepInput,
  ctx: { readonly runId: string; readonly signal: AbortSignal },
) => Promise<{
  readonly summary: string;
  readonly wroteFactRefs: readonly { readonly id: string; readonly rev: number; readonly type: string }[];
  readonly draft?: FacultyDraft;
}>;

/**
 * Publish gate port. Called ONLY after the blind rehearsal passes (or when the step
 * carries no publishable artifact). Absent port means drafts stay unpublished.
 */
export type FacultyPublishPort = (
  step: FacultyChildStepInput,
  draft: FacultyDraft,
  ctx: { readonly runId: string; readonly blindFindings: number; readonly signal: AbortSignal },
) => Promise<{ readonly wroteFactRefs: readonly { readonly id: string; readonly rev: number; readonly type: string }[] }>;

export type FacultyOrchestratorDeps = {
  readonly db: Db;
  readonly modules: readonly LoadedModule[];
  readonly jobs?: DurableJobManager;
  readonly hooks?: CommandHooks;
  readonly flywheel?: FacultyFlywheelPort;
  readonly childExecutor?: FacultyChildExecutor;
  readonly reviewChildArtifact?: FacultyReviewPort;
  readonly retainChildDraft?: (step: FacultyChildStepInput, draft: FacultyDraft, ctx: { runId: string; signal: AbortSignal }) => Promise<string>;
  readonly publishChildArtifact?: FacultyPublishPort;
  readonly isResearchEnabled?: (tx: ReadTransaction) => Promise<boolean>;
  readonly loadProvider?: NonNullable<Parameters<typeof runAuthorizedModelRoute>[2]>['loadProvider'];
  readonly cruiseBudgetUsd?: number;
  readonly now?: () => number;
};

const stableFactId = (...parts: string[]): FactId => factId(stableId(...parts));

/** Beat classification: explicit hint wins, any event-driven wake is a fast beat. */
export function classifyCruiseBeat(hint: { readonly beat?: string; readonly eventKind?: string } | undefined): CadenceBeat {
  if (hint?.beat === 'fast' || hint?.beat === 'medium' || hint?.beat === 'slow') return hint.beat;
  if (typeof hint?.eventKind === 'string' && hint.eventKind) return 'fast';
  return 'medium';
}

/** Frozen-envelope conformance: a cruise decision crossing into MAN-23 always validates here. */
export function toOrchestratorDecisionEnvelope(decision: FacultyDecisionOutput): OrchestratorDecisionEnvelope {
  if (decision.decision === 'Now') {
    return {
      decision: 'Now',
      dedupKey: decision.dedupKey,
      budgetUsd: decision.budgetUsd,
      ...(decision.entrypoint ? { entrypoint: decision.entrypoint } : {}),
    };
  }
  if (decision.decision === 'Watch') {
    return {
      decision: 'Watch',
      dedupKey: decision.dedupKey,
      budgetUsd: 0,
      ...(toFlywheelWatchSpec(decision.watchTrigger, decision.expiresAtMs)
        ? { watchTrigger: toFlywheelWatchSpec(decision.watchTrigger, decision.expiresAtMs)! }
        : {}),
    };
  }
  return {
    decision: 'Dismiss',
    dedupKey: decision.dedupKey,
    budgetUsd: 0,
    dismissReason: decision.dismissReason,
    coolDownDays: decision.coolDownDays,
  };
}

/**
 * Host-only watch triggers (timer/event-kind) never cross into MAN-23; only the two
 * frozen spec shapes do. Null means the watch stays local to the orchestrator.
 */
export function toFlywheelWatchSpec(
  trigger: FacultyDecisionOutput extends never ? never : (
    | { readonly kind: 'on_scheduled_reverify'; readonly targetId: string; readonly targetKind: 'exam_spec' | 'playbook'; readonly fireAtMs: number }
    | { readonly kind: 'on_event_kind'; readonly eventKinds: readonly string[] }
    | { readonly kind: 'on_timer'; readonly fireAtMs: number }
    | { readonly kind: 'on_concept_independent_attempt'; readonly conceptIds: readonly string[]; readonly playbookId: string }
  ),
  expiresAtMs: number,
): FlywheelWatchSpec | null {
  if (trigger.kind === 'on_concept_independent_attempt') {
    return { kind: 'on_concept_independent_attempt', conceptIds: trigger.conceptIds as readonly FactId[], playbookId: trigger.playbookId as FactId, expiresAtMs };
  }
  if (trigger.kind === 'on_scheduled_reverify') {
    return { kind: 'on_scheduled_reverify', targetId: trigger.targetId as FactId, targetKind: trigger.targetKind, fireAtMs: trigger.fireAtMs };
  }
  return null;
}

/** Validate a child-step outcome against the frozen step envelope before it crosses lanes. */
export function conformFlywheelStepOutcome(outcome: {
  readonly status: 'mutated' | 'watch_only' | 'dismissed' | 'no_op';
  readonly wroteFactRefs: readonly { readonly id: string; readonly rev: number; readonly type: string }[];
  readonly watchTriggers?: readonly FlywheelWatchSpec[];
}): FlywheelStepOutcome {
  return {
    status: outcome.status,
    wroteFactRefs: outcome.wroteFactRefs
      .filter(ref => typeof ref.id === 'string' && Number.isSafeInteger(ref.rev) && ref.rev > 0 && typeof ref.type === 'string')
      .map(ref => ({ id: ref.id as FactId, rev: ref.rev, type: ref.type })),
    ...(outcome.watchTriggers?.length ? { watchTriggers: outcome.watchTriggers } : {}),
  };
}

type WatchRow = { readonly id: string; readonly rev: number; readonly watch: ReturnType<typeof orchestratorWatch> };

async function listPendingWatches(tx: ReadTransaction): Promise<WatchRow[]> {
  const { rows } = await tx.query<{ id: string; current_rev: number; data: unknown }>(
    `SELECT f.id, f.current_rev, r.data FROM facts f
       JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
      WHERE f.learner_id = $1 AND f.type = $2 AND f.retracted_rev IS NULL`,
    [tx.learner, orchestratorWatchType],
  );
  const watches: WatchRow[] = [];
  for (const row of rows) {
    try {
      watches.push({ id: row.id, rev: Number(row.current_rev), watch: orchestratorWatch(row.data) });
    } catch {
      // malformed revision never blocks the scan
    }
  }
  return watches.filter(row => row.watch.status === 'pending');
}

async function listActiveDismissals(tx: ReadTransaction, nowMs: number): Promise<string[]> {
  const { rows } = await tx.query<{ data: unknown }>(
    `SELECT r.data FROM facts f
       JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
      WHERE f.learner_id = $1 AND f.type = $2 AND f.retracted_rev IS NULL`,
    [tx.learner, blackboardEntryType],
  );
  const keys: string[] = [];
  for (const row of rows) {
    const data = row.data as Record<string, unknown> | null;
    if (data && data.kind === 'dismissal' && typeof data.summary === 'string') {
      const cooldown = typeof data.cooldownUntilMs === 'number' ? data.cooldownUntilMs : undefined;
      if (dismissalIsActive(cooldown, nowMs)) keys.push(data.summary.slice(0, 200));
    }
  }
  return keys;
}

async function listInquiryBacklog(tx: ReadTransaction) {
  const { rows } = await tx.query<{ id: string; current_rev: number; data: unknown }>(
    `SELECT f.id, f.current_rev, r.data FROM facts f
       JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
      WHERE f.learner_id = $1 AND f.type = $2 AND f.retracted_rev IS NULL
      ORDER BY f.created_tick ASC LIMIT 40`,
    [tx.learner, inquiryBacklogEntryType],
  );
  const entries: { id: string; rev: number; entry: ReturnType<typeof inquiryBacklogEntry> }[] = [];
  for (const row of rows) {
    try {
      entries.push({ id: row.id, rev: Number(row.current_rev), entry: inquiryBacklogEntry(row.data) });
    } catch {
      // malformed revision never blocks the backlog read
    }
  }
  return entries;
}

/** Scan durable structural and Playbook debt without model calls. */
export async function scanDataEntropy(
  tx: ReadTransaction,
  nowMs: number,
): Promise<readonly EntropyDebtItem[]> {
  const items: EntropyDebtItem[] = [];
  const push = (dimension: DataEntropyDimension, subjectId: string, detail: string, ageDays: number) => {
    items.push({ dimension, subjectId, detail, ageDays, weight: weightFor(dimension, ageDays) });
  };

  const orphanRows = await tx.query<{ id: string }>(
    `SELECT f.id FROM facts f
      WHERE f.learner_id = $1 AND f.retracted_rev IS NULL
        AND ((f.type = 'content.asset' AND EXISTS (
               SELECT 1 FROM fact_revs r WHERE (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
                 AND r.data->>'kind' = 'concept'))
             OR f.type = 'companion.knowledgeName')
        AND NOT EXISTS (
          SELECT 1 FROM facts e JOIN fact_revs er ON (er.learner_id, er.fact_id, er.rev) = (e.learner_id, e.id, e.current_rev)
          WHERE e.learner_id = $1 AND e.type = 'content.knowledgeEdge' AND e.retracted_rev IS NULL
            AND (er.data->'from'->'sourceUse'->>'id' = f.id OR er.data->'to'->'sourceUse'->>'id' = f.id))
      LIMIT 40`,
    [tx.learner],
  ).then(result => result.rows).catch(() => [] as { id: string }[]);
  for (const row of orphanRows.slice(0, 12)) push('orphan_knowledge_nodes', row.id, '图谱节点没有任何知识边连接', 0);

  const bloatedRows = await tx.query<{ id: string; title: string | null; bytes: number }>(
    `SELECT f.id, r.data->>'title' AS title, pg_column_size(r.data) AS bytes FROM facts f
       JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
      WHERE f.learner_id = $1 AND f.type = 'content.textbookPage' AND f.retracted_rev IS NULL
        AND pg_column_size(r.data) > 64 * 1024
      ORDER BY bytes DESC LIMIT 12`,
    [tx.learner],
  ).then(result => result.rows).catch(() => [] as { id: string; title: string | null; bytes: number }[]);
  for (const row of bloatedRows) {
    push('bloated_textbook_pages', row.id, `教材页「${row.title ?? row.id}」体量 ${Math.round(row.bytes / 1024)}KB 超过健康上限`, 0);
  }

  const unclustered = await tx.query<{ missing: string | number }>(
    `SELECT count(*)::text AS missing FROM facts f
       JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
      WHERE f.learner_id = $1 AND f.retracted_rev IS NULL
        AND f.type = 'content.asset' AND r.data->>'kind' = 'question'
        AND NOT EXISTS (
          SELECT 1 FROM facts q JOIN fact_revs qr
            ON (qr.learner_id, qr.fact_id, qr.rev) = (q.learner_id, q.id, q.current_rev)
          WHERE q.learner_id = $1 AND q.type = 'content.questionState'
            AND q.retracted_rev IS NULL AND qr.data->>'questionId' = f.id
        )`,
    [tx.learner],
  ).then(result => result.rows).catch(() => [] as { missing: string }[]);
  const unclusteredCount = Number(unclustered[0]?.missing ?? 0) || 0;
  if (unclusteredCount > 24) {
    push('unclustered_questions', 'question-corpus', `${unclusteredCount} 道题缺少处置/归簇状态`, 0);
  }

  const read = createCommandReadContext(tx, 'background-research');
  for (const id of await listPlaybookIds(tx, 24)) {
    const source = await readAvailable(() => read.fact(id, { mode: 'following' }));
    if (!source) continue;
    const entry = playbook(source.value, { allowStatus: true });
    if (!(await readAvailable(() => openReflection(read, entry)))) continue;
    let conflicts = 0;
    for (const id of entry.dedup_meta.conflictsWith) {
      const peer = await readAvailable(() => read.fact(id, { mode: 'following' }));
      if (peer?.type === playbookType && await readAvailable(() => openReflection(read, playbook(peer.value, { allowStatus: true })))) conflicts++;
    }
    if (conflicts) push('disputed_playbooks', id, `方法存在 ${conflicts} 条可重开冲突证据`, 0);
    const evidence = await readPlaybookEvidence(tx, source);
    const last = evidence?.summary.lastEvidenceAt;
    if (typeof last === 'string') {
      const age = Math.floor((nowMs - Date.parse(last)) / 86_400_000);
      if (age >= 60 && ['verified', 'anti_verified', 'stale_review'].includes(String(evidence?.summary.verdict)))
        push('stale_verified_playbooks', id, `方法已 ${age} 天无新证据`, age);
    }
  }
  return rankEntropyDebts(items, 16);
}

async function listRevisitCandidates(tx: ReadTransaction) {
  type CandidateRow = { id: string; rev: number; title: string | null; contradictions: string | number };
  const { rows } = await tx.query<CandidateRow>(
    `SELECT f.id, f.current_rev AS rev, r.data->>'title' AS title,
            (SELECT count(*)::text FROM facts b JOIN fact_revs br ON (br.learner_id, br.fact_id, br.rev) = (b.learner_id, b.id, b.current_rev)
              WHERE b.learner_id = $1 AND b.type = $2 AND b.retracted_rev IS NULL AND br.data->>'kind' = 'question'
                AND EXISTS (SELECT 1 FROM jsonb_array_elements(br.data->'refs') ref WHERE ref->>'id' = f.id)) AS contradictions
       FROM facts f JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
      WHERE f.learner_id = $1 AND f.type = 'content.textbookPage' AND f.retracted_rev IS NULL
        AND (f.purpose @> ARRAY['background-research']::text[] OR f.purpose @> ARRAY['all']::text[])
      ORDER BY f.changed_tick DESC LIMIT 12`,
    [tx.learner, blackboardEntryType],
  ).catch(() => ({ rows: [] as CandidateRow[] }));
  return rows.map(row => ({
    id: factId(row.id),
    rev: Number(row.rev),
    kind: 'textbook_page' as const,
    title: row.title ?? row.id,
    lastMutatedAt: '',
    openContradictionCount: Number(row.contradictions) || 0,
  }));
}

type CruiseApplication = {
  readonly inquiriesProposed: number;
  readonly nowDecisions: readonly Extract<FacultyDecisionOutput, { readonly decision: 'Now' }>[];
};

export function openFacultyOrchestrator(deps: FacultyOrchestratorDeps) {
  const { db } = deps;
  const host = studioHost(db);
  const hooks = deps.hooks ?? createStudioCommandHooks();
  const now = () => deps.now?.() ?? Date.now();
  const learnerKey = String(studioLearner);

  const isEnabled = deps.isResearchEnabled ?? (async (tx: ReadTransaction) => (await currentResearchSettings(tx))?.enabled === true);
  const researchEnabled = () => host.snapshot(isEnabled);

  function commandHandle(boundTx: DbTransaction) {
    return host.boundHandler(deps.modules, hooks, boundTx);
  }

  async function applyCruiseOutput(
    tx: DbTransaction,
    output: FacultyCruiseOutput,
    cruiseKey: string,
    nowMs: number,
    dueWatches: readonly WatchRow[],
    signal: AbortSignal,
  ): Promise<CruiseApplication> {
    let inquiriesProposed = 0;
    const nowDecisions: Extract<FacultyDecisionOutput, { readonly decision: 'Now' }>[] = [];

    for (const decision of output.decisions) {
      if (signal.aborted) break;
      if (decision.decision === 'Now' && nowDecisions.length < MAX_NOW_CHILDREN_PER_CRUISE) {
        nowDecisions.push(decision);
      } else if (decision.decision === 'Watch') {
        const watchFactId = stableFactId('orchestrator-watch', learnerKey, cruiseKey, decision.dedupKey);
        const trigger = decision.watchTrigger.kind === 'on_scheduled_reverify'
          ? { kind: 'on_scheduled_reverify' as const, targetId: decision.watchTrigger.targetId, targetKind: decision.watchTrigger.targetKind }
          : decision.watchTrigger.kind === 'on_event_kind'
            ? { kind: 'on_event_kind' as const, eventKinds: decision.watchTrigger.eventKinds }
            : { kind: 'on_timer' as const };
        const fireAtMs = 'fireAtMs' in decision.watchTrigger ? decision.watchTrigger.fireAtMs : undefined;
        await commandHandle(tx)({
          actor: 'companion',
          purpose: 'background-research',
          type: upsertOrchestratorWatchCommand,
          input: {
            id: watchFactId, dedupKey: decision.dedupKey, trigger,
            ...(fireAtMs !== undefined ? { fireAtMs } : {}),
            expiresAtMs: decision.expiresAtMs, rationale: decision.rationale,
          } as unknown as Json,
          requestId: stableId('upsert-watch', cruiseKey, decision.dedupKey),
        }).catch(() => undefined);
      } else if (decision.decision === 'Dismiss') {
        const entryFactId = stableFactId('blackboard-dismissal', learnerKey, cruiseKey, decision.dedupKey);
        const receipt = await commandHandle(tx)({
          actor: 'companion',
          purpose: 'background-research',
          type: recordBlackboardCommand,
          input: {
            action: 'append',
            id: entryFactId,
            entry: {
              kind: 'dismissal',
              summary: decision.dedupKey,
              detail: decision.dismissReason,
              refs: [],
              ownerRunId: cruiseKey,
              cooldownUntilMs: nowMs + decision.coolDownDays * 86_400_000,
              entryVersion: 1,
            },
          } as unknown as Json,
          requestId: stableId('dismiss', cruiseKey, decision.dedupKey),
        }).catch(() => undefined);
        if (receipt?.state === 'done') {
          const due = dueWatches.find(row => row.watch.dedupKey === decision.dedupKey);
          if (due) await consumeWatch(tx, due, 'fired');
        }
      }
    }

    const backlogEntries = await listInquiryBacklog(tx);
    const queuedCount = backlogEntries.filter(row => row.entry.status === 'queued' || row.entry.status === 'advancing').length;
    const knownKeys = new Set(backlogEntries.map(row => row.entry.dedupKey));
    for (const proposal of output.inquiryProposals) {
      if (signal.aborted) break;
      if (knownKeys.has(proposal.dedupKey)) continue;
      inquiriesProposed += await proposeInquiry(tx, proposal, queuedCount + inquiriesProposed);
    }
    return { inquiriesProposed, nowDecisions };
  }

  async function proposeInquiry(
    tx: DbTransaction,
    proposal: { readonly dedupKey: string; readonly kind: string; readonly subjectIds: readonly string[]; readonly rationale: string; readonly suggestedSmallBudget: number },
    queuedCount: number,
  ): Promise<number> {
    const entryId = stableFactId('inquiry', learnerKey, proposal.dedupKey);
    return commandHandle(tx)({
      actor: 'companion',
      purpose: 'background-research',
      type: proposeInquiryCommand,
      input: {
        id: entryId,
        entry: {
          dedupKey: proposal.dedupKey,
          kind: proposal.kind,
          subjectIds: proposal.subjectIds,
          rationale: proposal.rationale,
          suggestedSmallBudget: proposal.suggestedSmallBudget,
        },
        queuedCount,
      } as unknown as Json,
      requestId: `propose-inquiry-${proposal.dedupKey}`,
    }).then(() => 1).catch(() => 0);
  }

  // ---------------------------------------------------------------- Dreaming

  const dreamingStateId = () => stableFactId('dreaming-state', learnerKey);

  async function readDreamingState(tx: ReadTransaction) {
    const { rows } = await tx.query<{ current_rev: number; data: unknown }>(
      `SELECT f.current_rev, r.data FROM facts f
         JOIN fact_revs r ON (r.learner_id, r.fact_id, r.rev) = (f.learner_id, f.id, f.current_rev)
        WHERE f.learner_id = $1 AND f.id = $2 AND f.type = $3 AND f.retracted_rev IS NULL`,
      [tx.learner, dreamingStateId(), dreamingOutcomeType],
    ).catch(() => ({ rows: [] as { current_rev: number; data: unknown }[] }));
    const row = rows[0];
    if (!row) return { rev: null as number | null, state: { outcomes: [], outcomeVersion: 1 as const } };
    try {
      return { rev: Number(row.current_rev), state: dreamingOutcomeState(row.data) };
    } catch {
      return { rev: Number(row.current_rev), state: { outcomes: [], outcomeVersion: 1 as const } };
    }
  }

  async function persistDreamingOutcome(tx: DbTransaction, record: { readonly atMs: number; readonly failed: boolean; readonly wroteFactCount: number; readonly netReduction: number }): Promise<void> {
    await commandHandle(tx)({
      actor: 'companion',
      purpose: 'background-research',
      type: recordDreamingOutcomeCommand,
      input: { id: dreamingStateId(), record } as unknown as Json,
      requestId: `dream-outcome-${kernelStableId(String(record.atMs), record.failed ? 'f' : 's', String(record.wroteFactCount))}`,
    }).catch(() => undefined);
  }

  async function runDreamingCycle(nowMs: number, entropy: readonly EntropyDebtItem[], signal: AbortSignal) {
    const admission = await host.snapshot(async tx => {
      const { state } = await readDreamingState(tx);
      return dreamingAdmission({
        zeroEffectOutcomes: state.outcomes, failures: state.outcomes, nowMs,
      });
    });
    if (admission.status === 'skip' || signal.aborted) return;
    await host.lockedTx(async tx => {
      if (signal.aborted) return;
      const backlog = await listInquiryBacklog(tx);
      let count = 0;
      for (const debt of entropy.slice(0, 8)) {
        const kind = debt.dimension === 'orphan_knowledge_nodes' ? 'orphan_page' : 'coverage_gap';
        const dedupKey = `dream-lint-${kind}-${debt.subjectId}`.slice(0, 160);
        if (backlog.some(row => row.entry.dedupKey === dedupKey)) continue;
        count += await proposeInquiry(tx, {
          dedupKey, kind: wikiLintFindingToInquiryKind(kind), subjectIds: [debt.subjectId],
          rationale: debt.detail.slice(0, 600), suggestedSmallBudget: 0.2,
        }, backlog.length + count);
      }
      await persistDreamingOutcome(tx, { atMs: nowMs, failed: false, wroteFactCount: count, netReduction: 0 });
    });
  }

  async function consumeWatch(tx: DbTransaction, row: WatchRow, resolution: 'fired' | 'cancelled') {
    const current = await readAvailable(() => host.read(tx, 'background-research').fact(factId(row.id), { mode: 'following' }));
    if (!current || current.ref.rev !== row.rev || orchestratorWatch(current.value).status !== 'pending') return;
    await commandHandle(tx)({
      actor: 'companion', purpose: 'background-research', type: resolveOrchestratorWatchCommand,
      input: { id: row.id, expectedRev: row.rev, resolution },
      requestId: `resolve-watch-${row.id}-${row.rev}-${resolution}`,
    });
  }

  async function markMandate(tx: DbTransaction, id: string, rev: number, runId: string, firedAt: string) {
    const read = host.read(tx, 'background-research');
    const fact = await readAvailable(() => read.fact(factId(id), { mode: 'following' }));
    if (fact?.type !== standingDirectiveType || fact.ref.rev !== rev || standingDirective(fact.value).status !== 'active') return;
    await commandHandle(tx)({
      actor: 'learner', purpose: 'background-research', type: manageStandingDirectiveCommand,
      input: { action: 'mark_fired', id, expectedRev: rev, firedAt },
      requestId: stableId('mandate-execution', id, runId),
    });
  }

  // ------------------------------------------------------------------ cruise

  async function advance(request: FacultyOrchestratorRequest, signal: AbortSignal) {
    if (!(await researchEnabled())) return { status: 'disabled' as const };
    const wallNow = now();
    const nowMs = request.cruiseAtMs ?? Math.floor(wallNow / 300_000) * 300_000;
    const beat = classifyCruiseBeat(request.wakeHint);
    if (beat === 'slow' && deps.flywheel?.schedule) {
      const reviewed = await deps.flywheel.schedule({
        beat, entrypoint: 'intervention-lift-batch', trigger: 'on_weekly_audit', budgetUsd: 0, signal,
      }).catch(() => false);
      if (!reviewed) return { status: 'waiting' as const, recheckAtMs: nowMs + 60_000, weeklyAuditDeferred: true as const };
    }
    const cruiseKey = `cruise-${kernelStableId(request.orchestratorRef, request.wakeRef ?? String(Math.floor(nowMs / 300_000)), beat)}`;
    const eventKind = request.wakeHint?.eventKind;
    const cruiseTrigger: FlywheelTriggerKind = eventKind === 'connector.delta'
      ? 'on_standing_directive_external_source_delta'
      : eventKind === 'on_attempt_assessed' ? 'on_attempt_assessed'
      : eventKind
        ? 'on_watch_triggered'
        : 'on_entropy_sweep';

    if (signal.aborted) return { status: 'waiting' as const, recheckAtMs: nowMs + 60_000 };

    // Keep private fact text out of the shared overview. Reopen it per model recipient.
    const phase1 = await host.snapshot(async tx => {
      const entropy = await scanDataEntropy(tx, nowMs);
      const watches = await listPendingWatches(tx);
      const backlog = await listInquiryBacklog(tx);
      const matchedIds = new Set(request.wakeHint?.directiveIds ?? []);
      const directives = (await listStandingDirectives(tx)).filter(row =>
        matchedIds.has(row.id) && row.directive.status === 'active');
      const dueWatches = watches.filter(({ watch }) => {
        const at = watchWakeAtMs(watch);
        return (at !== undefined && at <= wallNow && at <= watch.expiresAtMs) ||
          (eventKind !== undefined && watchMatchesEvent(watch, { kind: eventKind }, wallNow));
      });
      const dueIds = new Set(dueWatches.map(row => row.id));
      const revisit = beat === 'fast' ? [] : await listRevisitCandidates(tx);
      const dismissedKeys = await listActiveDismissals(tx, nowMs);
      const split = beatBudgetSplit(beat, deps.cruiseBudgetUsd ?? 0);
      const input: FacultyCruiseInput = {
        beat,
        currentDate: new Date(nowMs).toISOString().slice(0, 10),
        nowMs,
        maintenanceUsd: split.maintenanceUsd,
        explorationUsd: split.explorationUsd,
        overview: {
          pendingTodos: [],
          revisitCandidates: revisit.map(candidate => ({
            id: candidate.id,
            rev: candidate.rev,
            kind: candidate.kind,
            title: candidate.id,
            openContradictionCount: candidate.openContradictionCount,
          })),
          recentSignals: eventKind ? [{ kind: eventKind, summary: eventKind }] : [],
          dismissedKeys,
          inquiryBacklog: backlog
            .filter(row => row.entry.status !== 'verified' && row.entry.status !== 'dismissed')
            .map(row => ({ dedupKey: row.entry.dedupKey, kind: row.entry.kind, rationale: row.entry.kind })),
          entropyTop: entropy.map(item => ({
            dimension: item.dimension, subjectId: item.subjectId, detail: item.dimension, weight: item.weight,
          })),
          activeWatches: watches.filter(row => !dueIds.has(row.id) && row.watch.expiresAtMs > wallNow).map(row => ({
            dedupKey: row.watch.dedupKey,
            expiresAtMs: row.watch.expiresAtMs,
          })),
          firedWatches: dueWatches.map(({ watch }) => ({ dedupKey: watch.dedupKey, rationale: watch.trigger.kind })),
        },
        mandateTexts: [],
      };
      const nextWatchAtMs = watches
        .map(row => watchWakeAtMs(row.watch))
        .filter((fireAt): fireAt is number => fireAt !== undefined && fireAt > wallNow)
        .reduce((min, fireAt) => Math.min(min, fireAt), Number.POSITIVE_INFINITY);
      return { input, directives, dueWatches, entropy, expiredWatches: watches.filter(row => !dueIds.has(row.id) && row.watch.expiresAtMs <= wallNow), nextWatchAtMs: Number.isFinite(nextWatchAtMs) ? nextWatchAtMs : null };
    });
    if (signal.aborted) return { status: 'waiting' as const, recheckAtMs: nowMs + 60_000 };

    if (beat !== 'fast') await runDreamingCycle(nowMs, phase1.entropy, signal);
    const directiveIds = request.wakeHint?.directiveIds ?? [];
    const batches = Array.from({ length: Math.max(1, Math.ceil(directiveIds.length / MAX_NOW_CHILDREN_PER_CRUISE)) },
      (_, index) => directiveIds.slice(index * MAX_NOW_CHILDREN_PER_CRUISE, (index + 1) * MAX_NOW_CHILDREN_PER_CRUISE));
    let spawnedChildren = 0;
    let advanced = false;
    for (const [batchIndex, batch] of batches.entries()) {
      if (signal.aborted) break;
      const resolved = await runAuthorizedModelRoute('background', async (route, audit) => {
        // Bound the sum across provider hops even if a later activity replays a failed hop.
        const share = 0.5 ** (audit(undefined).fallbackHop + 1);
        const cruiseBudget = facultyModelBudget((deps.cruiseBudgetUsd ?? 0) * share / (2 * batches.length));
        const purpose = 'background-research';
        const live = async (tx: ReadTransaction) => {
          signal.throwIfAborted();
          if (!await isEnabled(tx) || await scanForegroundActive(tx)) {
            throw requestError(409, '后台教研已让路或已暂停。', 'yielded_to_foreground');
          }
        };
        const { input, facts } = await host.snapshot(async tx => {
          await live(tx);
          const read = createAuthorizedFactReader(tx, purpose, route.maySend);
          const facts = new Map<FactId, FactSnapshot>();
          const mandates: { id: string; rev: number; text: string }[] = [];
          for (const row of phase1.directives.filter(row => batch.includes(row.id))) {
            const fact = await readAvailable(() => read.fact(row.id, { mode: 'following' }));
            if (!fact || fact.type !== standingDirectiveType || fact.ref.rev !== row.rev) continue;
            facts.set(fact.ref.id, fact);
            mandates.push({ id: row.id, rev: row.rev, text: row.directive.text });
          }
          const revisitCandidates = [];
          for (const candidate of phase1.input.overview.revisitCandidates) {
            const opened = new Map<FactId, FactSnapshot>();
            const source = await readAvailable(() => resolveSource(tx, candidate.id, {
              recipient: 'workspace', purpose, maySend: route.maySend, track: fact => opened.set(fact.ref.id, fact),
            }, 'following'));
            if (!source || source.rev !== candidate.rev) continue;
            for (const [id, fact] of opened) facts.set(id, fact);
            revisitCandidates.push({ ...candidate, title: source.title });
          }
          return { facts, input: { ...phase1.input,
            maintenanceUsd: phase1.input.maintenanceUsd / (2 * batches.length),
            explorationUsd: phase1.input.explorationUsd / (2 * batches.length),
            overview: { ...phase1.input.overview, revisitCandidates }, mandates } };
        });
        const authorize = async (tx: ReadTransaction) => {
          await route.authorize?.();
          await live(tx);
          const read = createAuthorizedFactReader(tx, purpose, route.maySend);
          for (const fact of facts.values()) {
            const current = await read.fact(fact.ref.id, { mode: 'following' });
            if (current.ref.rev !== fact.ref.rev || current.accessEpoch !== fact.accessEpoch)
              throw requestError(409, '教研依据已变更。', 'basis_stale');
          }
        };
        const sourceFactIds = [...new Set([
          ...[...facts.values()].map(fact => fact.ref.id),
          ...facts.keys(),
          ...directiveIds,
          ...phase1.dueWatches.map(watch => watch.id),
        ])].sort();
        const result = await runDurableEndpointEffect(db, {
          learner: studioLearner, ownerId: stableId('studio-endpoint-effects'),
          label: FACULTY_CRUISE_EFFECT_LABEL,
          stepKey: stableId(cruiseKey, String(batchIndex), route.provider.activeProviderId, route.workspaceRevision),
          input: { beat, wakeRef: request.wakeRef ?? null, directiveIds },
        }, async (requestId, checkDispatch) => {
          const failure: { current?: { status: number; message: string; code?: string } } = {};
          const result = await confirmedEndpointCall(db, checkDispatch, facts.values(), route.maySend, async () => {
            const completed = await runBackgroundSkill(facultyCruiseSkill, input, {
              provider: route.provider, requestId, signal,
              transport: cruiseBudget(route.provider.activeProviderId, async () => {
                await route.authorize?.();
                signal.throwIfAborted();
              }),
            });
            return {
              ...completed, servedModelAudit: audit(completed.usage.reportedModel),
              sourceFactIds,
              witnesses: [...facts.values()].map(fact => ({ id: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch })),
              mandates: input.mandates.map(({ id, rev }) => ({ id, rev })),
              dueWatches: phase1.dueWatches.map(({ id, rev }) => ({ id, rev })),
            };
          }, failure, studioLearner, purpose, authorize, signal).catch(error => {
            const cause = error instanceof AgentError ? error.cause : error;
            if (!(cause instanceof ProviderTransportFailure) || signal.aborted) throw error;
            return { transportFailure: { code: cause.code, message: cause.message, status: cause.httpStatus ?? null }, sourceFactIds };
          });
          if (!result) {
            const detail = failure.current;
            throw detail ? requestError(detail.status, detail.message, detail.code) :
              requestError(502, '教研团未收到确定的模型回执。', 'effect_outcome_unknown');
          }
          return result as unknown as Json;
        }, { makeError: requestError, mapError: error => isRequestError(error) ? error : undefined, isKnownRequestError: isRequestError, authorize, signal }) as unknown as {
          transportFailure: { code: 'provider_timeout' | 'provider_unavailable'; message: string; status: number | null };
        } | {
          output: FacultyCruiseOutput; usage: { reportedModel?: string };
          witnesses: { id: FactId; rev: number; epoch: string }[]; mandates: { id: string; rev: number }[];
          dueWatches: { id: string; rev: number }[];
        };
        if ('transportFailure' in result) {
          const { code, message, status } = result.transportFailure;
          throw new ProviderTransportFailure(code, message, status ?? undefined);
        }
        return { result: { ...result, maySend: route.maySend }, ...(result.usage.reportedModel ? { servedModel: result.usage.reportedModel } : {}) };
      }, { signal, loadProvider: deps.loadProvider }).catch(error => {
        if (signal.aborted || error instanceof ProviderTransportFailure || isRequestError(error) && [403, 409, 503].includes(error.status) &&
          error.responseCode !== 'duplicate_request_conflict') return null;
        throw error;
      });
      if (!resolved || signal.aborted) continue;
      const dueWatches = phase1.dueWatches.filter(row => resolved.dueWatches.some(w => w.id === row.id && w.rev === row.rev));
      const application = await host.lockedTx(async tx => {
        if (!await isEnabled(tx) || await scanForegroundActive(tx) || signal.aborted) return;
        const read = createAuthorizedFactReader(tx, 'background-research', resolved.maySend);
        for (const w of resolved.witnesses) {
          const live = await readAvailable(() => read.fact(w.id, { mode: 'following' }));
          if (!live || live.ref.rev !== w.rev || live.accessEpoch !== w.epoch) return;
        }
        const application = await applyCruiseOutput(tx, resolved.output, cruiseKey, nowMs, dueWatches, signal);
        for (const row of phase1.expiredWatches) await consumeWatch(tx, row, 'cancelled');
        return application;
      });
      if (!application) continue;
      advanced ||= application.inquiriesProposed > 0;
      for (const decision of application.nowDecisions) {
        if (signal.aborted) break;
        const envelope = toOrchestratorDecisionEnvelope(decision);
        const mandate = resolved.mandates.find(row => row.id === decision.mandateId);
        if (decision.mandateId && !mandate) continue;
        let committed = false;
        if (deps.flywheel?.schedule && envelope.entrypoint) {
          const target = decision.targetArtifactId;
          committed = await deps.flywheel.schedule({
            beat, entrypoint: envelope.entrypoint, trigger: cruiseTrigger,
            ...(target && ulidExact.test(target) ? { subjectIds: [factId(target)] } : {}),
            budgetUsd: envelope.budgetUsd, signal,
          });
          if (committed && mandate) await host.lockedTx(tx =>
            markMandate(tx, mandate.id, mandate.rev, cruiseKey, new Date(now()).toISOString()));
        } else if (deps.jobs && decision.targetKind) {
          await deps.jobs.start(FACULTY_CHILD_JOB_KIND, {
            goal: decision.goal, scopeKey: decision.scopeKey, budgetUsd: decision.budgetUsd, cruiseKey,
            ...(decision.targetArtifactId ? { targetArtifactId: decision.targetArtifactId } : {}),
            targetKind: decision.targetKind, needsBlindReview: true,
            ...(mandate ? { mandateId: mandate.id, mandateRev: mandate.rev } : {}),
            requestId: stableId('faculty-child', cruiseKey, decision.dedupKey, mandate?.id ?? ''),
          });
          spawnedChildren++;
          committed = true;
        }
        if (!committed) continue;
        const due = dueWatches.find(row => row.watch.dedupKey === decision.dedupKey);
        if (due) await host.lockedTx(tx => consumeWatch(tx, due, 'fired'));
      }
    }

    if (signal.aborted) return { status: 'waiting' as const, recheckAtMs: nowMs + 60_000 };
    const recheckAtMs = phase1.nextWatchAtMs !== null
      ? Math.min(nowMs + BEAT_RECHECK_MS[beat], phase1.nextWatchAtMs)
      : nowMs + BEAT_RECHECK_MS[beat];
    if (spawnedChildren > 0 || advanced) {
      return { status: 'advanced' as const, spawnedChildren };
    }
    return { status: 'waiting' as const, recheckAtMs };
  }

  async function appendBlackboard(
    tx: DbTransaction,
    entry: { readonly kind: 'finding' | 'question'; readonly summary: string; readonly detail?: string; readonly refs: readonly { id: string; rev: number }[] },
    runId: string,
    scopeKey: string,
  ): Promise<void> {
    const entryId = stableFactId('blackboard-entry', learnerKey, runId, entry.summary.slice(0, 80));
    await commandHandle(tx)({
      actor: 'companion',
      purpose: 'background-research',
      type: recordBlackboardCommand,
      input: {
        action: 'append',
        id: entryId,
        entry: {
          kind: entry.kind, summary: entry.summary,
          ...(entry.detail ? { detail: entry.detail } : {}),
          refs: entry.refs, ownerRunId: runId, entryVersion: 1,
        },
      } as unknown as Json,
      requestId: `blackboard-${runId}-${scopeKey}-${entry.kind}`,
    }).catch(() => undefined);
  }

  const childHandler: DurableJobHandler = {
    lane: 'bg-staff-speculative',
    async run(ctx) {
      const raw = ctx.input as unknown as FacultyChildStepInput;
      const input = { ...raw, budgetUsd: Math.min(raw.budgetUsd, deps.cruiseBudgetUsd ?? 0) };
      const runId = `run-${ctx.requestId}`;
      if (!input.goal || !input.scopeKey || !Number.isFinite(input.budgetUsd) || input.budgetUsd <= 0) {
        return conformFlywheelStepOutcome({ status: 'dismissed', wroteFactRefs: [] });
      }
      ctx.signal.throwIfAborted();
      if (!await researchEnabled()) return conformFlywheelStepOutcome({ status: 'no_op', wroteFactRefs: [] });
      const runContext = { runId, signal: ctx.signal };
      if (input.mandateId && input.mandateRev) {
        const current = await host.snapshot(tx => readAvailable(() => host.read(tx, 'background-research').fact(factId(input.mandateId!), { mode: 'following' })));
        if (current?.type !== standingDirectiveType || current.ref.rev !== input.mandateRev ||
            standingDirective(current.value).status !== 'active')
          return conformFlywheelStepOutcome({ status: 'no_op', wroteFactRefs: [] });
      }
      const execution = await deps.childExecutor?.(input, runContext);
      const draft = execution?.draft;
      const draftId = draft && await deps.retainChildDraft?.(input, draft, runContext);
      const blind = draft && await deps.reviewChildArtifact?.(input, draft, runContext).catch(() => undefined);
      ctx.signal.throwIfAborted();
      const published = draft && blind?.verdict === 'pass'
        ? (await deps.publishChildArtifact?.(input, draft, { ...runContext, blindFindings: blind.findings.length }))?.wroteFactRefs ?? []
        : [];
      const refs = published.length ? published : execution?.wroteFactRefs ?? [];
      if (refs.length || draftId) {
        await host.lockedTx(async tx => {
          if (input.mandateId && input.mandateRev)
            await markMandate(tx, input.mandateId, input.mandateRev, runId, new Date(now()).toISOString());
          if (refs.length) await appendBlackboard(tx, { kind: 'finding', summary: execution!.summary, refs }, runId, input.scopeKey);
        });
      }
      return conformFlywheelStepOutcome({
        status: refs.length ? 'mutated' : draft ? 'watch_only' : 'no_op', wroteFactRefs: refs,
      });
    },
  };

  async function runChild(executionRef: string, signal: AbortSignal): Promise<void> {
    if (!deps.jobs) throw new Error('faculty child execution requires a durable job manager');
    await deps.jobs.executeByExecutionRef(executionRef, { signal });
  }

  /**
   * Wire into the parent server's work outbox wake: connector deltas and learning
   * events funnel here. The deterministic mandate pre-filter decides whether the
   * orchestrator wakes at all; event wakes classify as fast beats through the hint.
   */
  async function wakeOnEvent(client: TemporalClient, taskQueue: string, wakeRef: string, event: { readonly kind: string; readonly summary: string }): Promise<boolean> {
    if (!await researchEnabled()) return false;
    const { directiveIds, watchMatches } = await host.snapshot(async tx => ({
      directiveIds: matchStandingDirectives(await listStandingDirectives(tx), event).map(row => row.directiveId),
      watchMatches: (await listPendingWatches(tx)).some(row => watchMatchesEvent(row.watch, event, now())),
    }));
    if (!directiveIds.length && !watchMatches) return false;
    await startOrWakeFacultyOrchestrator(client, requestOrchestratorRef(), wakeRef, { taskQueue }, {
      beat: 'fast',
      eventKind: event.kind,
      directiveIds,
      source: 'event',
    });
    return true;
  }

  function requestOrchestratorRef(): string {
    return randomUUIDFromLearner();
  }

  function randomUUIDFromLearner(): string {
    const hex = createHash('sha256').update(`faculty-orchestrator:${learnerKey}`).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  }

  const durableHandlers: Readonly<Record<string, DurableJobHandler>> = {
    [FACULTY_CHILD_JOB_KIND]: childHandler,
  };

  return {
    advance,
    runChild,
    durableHandlers,
    wakeOnEvent,
    requestOrchestratorRef,
    scanEntropy: scanDataEntropy,
  };
}

export type FacultyOrchestrator = ReturnType<typeof openFacultyOrchestrator>;
