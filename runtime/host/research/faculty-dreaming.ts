import { ProviderTransportFailure } from '@mangekyo/executor-llm-transport';
import { AgentError, cleanText, isRecord } from '@mangekyo/executor-agent-platform';
import {
  isLocalZeroCostProvider, runBackgroundSkill, type BackgroundSkill,
} from '@mangekyo/teaching/authoring-shared';
import {
  facultyCruiseSkill, type FacultyInquiryProposalOutput,
} from '@mangekyo/teaching/skills/faculty-orchestrator-skill';
import { MAINTENANCE_SNAPSHOT_LIMITS } from '@mangekyo/teaching/skills/maintenance-skill';
import {
  createAuthorizedFactReader, factId, listEffectRows, readAvailable, recordCompletedEffect,
  stableId as kernelStableId, type Db, type DbTransaction, type FactId, type FactSnapshot, type Json,
  type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import type { DataEntropyDimension, EntropyDebtItem } from '@mangekyo/module-companion/views/data-entropy';
import {
  dreamingOutcomeState, dreamingOutcomeType, recordDreamingOutcomeCommand,
} from '@mangekyo/module-companion/views/dreaming-outcome';
import type { InquiryKind } from '@mangekyo/module-companion/views/inquiry-backlog';
import { isoDayAt } from '@mangekyo/module-plan/views/today-extras';
import type { ExternalSourceRecipient } from '../core/context.ts';
import {
  confirmedEndpointCall, isRequestError, requestError, runAuthorizedModelRoute,
} from '../core/endpoint-kit.ts';
import { createStudioExternalSourceGuard } from '../core/external-source-host.ts';
import { facultyModelRate, type FacultySpendReservation } from '../core/faculty-model-budget.ts';
import { runDurableEndpointEffect } from '../core/http-kit.ts';
import { stableId, studioHost, studioLearner, ulidExact } from '../core/identity.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { recheckFactBasis, trySync } from './research-shared.ts';
import { agentSources, backgroundBlock, quietReason, schedule_agent_job } from './schedule-agent-job.ts';
import { createBoundedEvidenceReadTool } from './wave-c-bounded-evidence.ts';

export const FACULTY_DREAMING_EFFECT_LABEL = 'faculty-dreaming-v1';
export const DREAM_INQUIRY_PREFIX = 'dream-inquiry-';

const FACULTY_DREAMING_ADVISORY_LABEL = 'faculty-dreaming-advisory-v1';
const PURPOSE = 'background-research';
const DREAMING_OWNER = stableId('faculty-dreaming');
const DAILY_BUDGET_OWNER = stableId('faculty-daily-budget');
const DAILY_BUDGET_LABEL = 'faculty-daily-budget-v1';
const DREAMING_MAX_PROPOSALS = 4;
const DREAMING_SINGLE_CAP_USD = 0.5;
const DREAMING_CYCLE_SHARE = 0.5;
const DREAMING_MIN_YIELD = 1.8;
const DREAMING_MIN_UTILITY = 9;
const LEGACY_LINT_PREFIXES = {
  orphan_page: 'dream-lint-orphan_page-',
  coverage_gap: 'dream-lint-coverage_gap-',
} as const;

export type DreamingTerminalState = 'proposed' | 'explicit_noop' | 'zero_benefit' | 'skipped' | 'cancelled' | 'failed';
export type DreamingCycleResult = Readonly<{
  terminalState: DreamingTerminalState; reason: string; proposedCount: number;
  allocatedBudgetUsd: number; dedupKeys: readonly string[]; modelCalls: number; replayed: boolean;
}>;
export type DreamingCandidate = Readonly<{
  subjectId: string; dimension: DataEntropyDimension; causes: readonly DataEntropyDimension[];
  detail: string; ageDays: number; weight: number; defaultKind: InquiryKind;
  allowedKinds: readonly InquiryKind[]; estimatedCostUsd: number;
  duplicateCount: number; duplicationRate: number; expectedYield: number; netUtility: number;
  pendingKinds: readonly InquiryKind[];
}>;
export type DreamingAdvisory = Readonly<{
  inquiryProposals: readonly Readonly<{
    kind: string; subjectIds: readonly string[]; rationale: string; suggestedSmallBudget: number;
  }>[];
  noAction?: true;
  skipReason?: string;
}>;
export type DreamingBacklogLite = Readonly<{
  dedupKey: string; kind: InquiryKind; status: string; subjectIds: readonly string[];
}>;

type DreamingEffectAdvisory =
  | { transportFailure: { code: 'provider_timeout' | 'provider_unavailable'; message: string; status: number | null } }
  | { invalidAdvisory: { code: string; message: string } }
  | {
      advisory: DreamingAdvisory; usage: { reportedModel?: string };
      witnesses: { id: FactId; rev: number; epoch: string }[];
    };

const isExplicitNoopAdvisory = (advisory: DreamingAdvisory): boolean =>
  advisory.noAction === true || (advisory.inquiryProposals.length === 0 && Boolean(advisory.skipReason?.trim()));

const DREAMING_CAUSE_SPEC: Readonly<Record<DataEntropyDimension, Readonly<{
  defaultKind: InquiryKind; allowedKinds: readonly InquiryKind[]; estimatedCostUsd: number;
}>>> = {
  disputed_playbooks: {
    defaultKind: 'resolve_textbook_contradiction',
    allowedKinds: ['resolve_textbook_contradiction', 'investigate_repeatedly_failing_concept'],
    estimatedCostUsd: 0.18,
  },
  stale_exam_specs: {
    defaultKind: 'reverify_stale_exam_spec',
    allowedKinds: ['reverify_stale_exam_spec', 'reconcile_school_vs_official_rubric'],
    estimatedCostUsd: 0.12,
  },
  expired_local_overlays: {
    defaultKind: 'reconcile_school_vs_official_rubric',
    allowedKinds: ['reconcile_school_vs_official_rubric', 'reverify_stale_exam_spec'],
    estimatedCostUsd: 0.15,
  },
  ready_for_lift_recompute: {
    defaultKind: 'investigate_repeatedly_failing_concept',
    allowedKinds: ['investigate_repeatedly_failing_concept'],
    estimatedCostUsd: 0.1,
  },
  stale_verified_playbooks: {
    defaultKind: 'investigate_repeatedly_failing_concept',
    allowedKinds: ['investigate_repeatedly_failing_concept', 'reverify_stale_exam_spec'],
    estimatedCostUsd: 0.14,
  },
  orphan_knowledge_nodes: {
    defaultKind: 'revive_orphaned_knowledge',
    allowedKinds: ['revive_orphaned_knowledge', 'free_exploration'],
    estimatedCostUsd: 0.08,
  },
  unverified_questions: {
    defaultKind: 'investigate_repeatedly_failing_concept',
    allowedKinds: ['investigate_repeatedly_failing_concept', 'reconcile_school_vs_official_rubric'],
    estimatedCostUsd: 0.12,
  },
  stale_memory_assertions: {
    defaultKind: 'investigate_repeatedly_failing_concept',
    allowedKinds: ['investigate_repeatedly_failing_concept', 'resolve_textbook_contradiction'],
    estimatedCostUsd: 0.1,
  },
  bloated_textbook_pages: {
    defaultKind: 'resolve_textbook_contradiction',
    allowedKinds: ['resolve_textbook_contradiction', 'free_exploration'],
    estimatedCostUsd: 0.22,
  },
  unclustered_questions: {
    defaultKind: 'free_exploration',
    allowedKinds: ['free_exploration', 'investigate_repeatedly_failing_concept'],
    estimatedCostUsd: 0.2,
  },
};

const legacyLintKey = (debt: EntropyDebtItem) => {
  const kind = debt.dimension === 'orphan_knowledge_nodes' ? 'orphan_page' : 'coverage_gap';
  return (LEGACY_LINT_PREFIXES[kind] + debt.subjectId).slice(0, 160);
};

export const dreamingDedupKey = (kind: InquiryKind, subjectId: string) =>
  `${DREAM_INQUIRY_PREFIX}${kind}-${subjectId}`.slice(0, 160);

export function selectDreamingCandidates(input: Readonly<{
  entropy: readonly EntropyDebtItem[];
  backlog: readonly DreamingBacklogLite[];
  dismissedKeys: readonly string[];
  activeWatchKeys: readonly string[];
  heldIds: ReadonlySet<string>;
  reduced?: boolean;
}>): { readonly candidates: readonly DreamingCandidate[]; readonly filteredLowBenefit: number } {
  const blocked = new Set([...input.dismissedKeys, ...input.activeWatchKeys]);
  const grouped = new Map<string, EntropyDebtItem[]>();
  for (const debt of input.entropy) {
    if (input.heldIds.has(debt.subjectId) || blocked.has(debt.subjectId) || blocked.has(legacyLintKey(debt))) continue;
    const list = grouped.get(debt.subjectId) ?? [];
    list.push(debt);
    grouped.set(debt.subjectId, list);
  }
  const candidates: DreamingCandidate[] = [];
  let filteredLowBenefit = 0;
  for (const [subjectId, debts] of grouped) {
    const ordered = [...debts].sort((a, b) => b.weight - a.weight);
    const primary = ordered[0]!;
    const spec = DREAMING_CAUSE_SPEC[primary.dimension];
    const allowedKinds = [...new Set(ordered.flatMap(d => DREAMING_CAUSE_SPEC[d.dimension].allowedKinds))];
    const openForSubject = input.backlog.filter(
      e => (e.status === 'queued' || e.status === 'advancing') && e.subjectIds.includes(subjectId),
    );
    const pendingKinds = [...new Set(openForSubject.map(e => e.kind))];
    const openDream = openForSubject.some(
      e => e.dedupKey.startsWith(DREAM_INQUIRY_PREFIX) || e.dedupKey.startsWith('dream-lint-'),
    );
    const remainingKinds = allowedKinds.filter(
      k => !pendingKinds.includes(k) && !blocked.has(dreamingDedupKey(k, subjectId)),
    );
    if (openDream || !remainingKinds.length) continue;
    const duplicateCount = openForSubject.length + Math.max(0, ordered.length - 1);
    const duplicationRate = Math.min(1, duplicateCount / 3);
    const expectedYield = Math.round(primary.weight * (1 - 0.45 * duplicationRate) * 100) / 100;
    const netUtility = Math.round((expectedYield / Math.max(0.05, spec.estimatedCostUsd)) * 100) / 100;
    if (expectedYield < DREAMING_MIN_YIELD || netUtility < DREAMING_MIN_UTILITY) {
      filteredLowBenefit += 1;
      continue;
    }
    candidates.push({
      subjectId, dimension: primary.dimension, causes: [...new Set(ordered.map(d => d.dimension))],
      detail: primary.detail.slice(0, 300), ageDays: primary.ageDays, weight: primary.weight,
      defaultKind: remainingKinds[0]!, allowedKinds: remainingKinds, estimatedCostUsd: spec.estimatedCostUsd,
      duplicateCount, duplicationRate, expectedYield, netUtility, pendingKinds,
    });
  }
  const cap = input.reduced
    ? MAINTENANCE_SNAPSHOT_LIMITS.reduced.concepts
    : MAINTENANCE_SNAPSHOT_LIMITS.initial.concepts;
  candidates.sort((a, b) =>
    b.netUtility - a.netUtility || b.expectedYield - a.expectedYield || a.subjectId.localeCompare(b.subjectId));
  return { candidates: candidates.slice(0, cap), filteredLowBenefit };
}

export function arbitrateDreamingProposals(input: Readonly<{
  candidates: readonly DreamingCandidate[];
  advisory: DreamingAdvisory;
  totalCapUsd: number;
  singleCapUsd: number;
  backlog: readonly DreamingBacklogLite[];
  dismissedKeys: readonly string[];
  activeWatchKeys: readonly string[];
  heldIds: ReadonlySet<string>;
}>): {
  readonly terminalState: 'proposed' | 'explicit_noop' | 'failed';
  readonly reason: string;
  readonly proposals: readonly FacultyInquiryProposalOutput[];
  readonly allocatedBudgetUsd: number;
} {
  if (isExplicitNoopAdvisory(input.advisory)) {
    return {
      terminalState: 'explicit_noop',
      reason: input.advisory.skipReason?.trim() || 'model_explicit_noop',
      proposals: [], allocatedBudgetUsd: 0,
    };
  }
  if (!input.advisory.inquiryProposals.length) {
    return {
      terminalState: 'failed',
      reason: 'invalid_advisory',
      proposals: [], allocatedBudgetUsd: 0,
    };
  }
  const bySubject = new Map(input.candidates.map(c => [c.subjectId, c]));
  const blocked = new Set([...input.dismissedKeys, ...input.activeWatchKeys]);
  const knownKeys = new Set(input.backlog.map(b => b.dedupKey));
  const usedSubjects = new Set<string>();
  const singleCents = Math.max(0, Math.floor(Math.min(input.singleCapUsd, DREAMING_SINGLE_CAP_USD) * 100));
  let remainingCents = Math.max(0, Math.floor(input.totalCapUsd * 100));
  const proposals: FacultyInquiryProposalOutput[] = [];

  for (const raw of input.advisory.inquiryProposals) {
    if (proposals.length >= DREAMING_MAX_PROPOSALS || remainingCents < 1 || singleCents < 1) break;
    const validSubjects = [...new Set(raw.subjectIds.filter(id => bySubject.has(id) && !input.heldIds.has(id)))];
    const primaryId = validSubjects[0];
    if (!primaryId || usedSubjects.has(primaryId)) continue;
    const cand = bySubject.get(primaryId)!;
    if (!cand.allowedKinds.includes(raw.kind as InquiryKind)) continue;
    const kind = raw.kind as InquiryKind;
    const dedupKey = dreamingDedupKey(kind, primaryId);
    if (blocked.has(dedupKey) || knownKeys.has(dedupKey)) continue;
    const dupKind = input.backlog.some(
      b => (b.status === 'queued' || b.status === 'advancing') && b.kind === kind && b.subjectIds.includes(primaryId),
    );
    if (dupKind) continue;
    const reqUsd = typeof raw.suggestedSmallBudget === 'number' && Number.isFinite(raw.suggestedSmallBudget)
      ? raw.suggestedSmallBudget : 0;
    if (reqUsd <= 0) continue;
    const allocCents = Math.min(Math.floor(reqUsd * 100), singleCents, remainingCents);
    if (allocCents < 1) continue;
    const rationale = cleanText(raw.rationale, 600) || cand.detail;
    remainingCents -= allocCents;
    usedSubjects.add(primaryId);
    knownKeys.add(dedupKey);
    proposals.push({
      dedupKey, kind, subjectIds: validSubjects.slice(0, 6), rationale, suggestedSmallBudget: allocCents / 100,
    });
  }
  const allocatedBudgetUsd = proposals.reduce((sum, p) => sum + Math.round(p.suggestedSmallBudget * 100), 0) / 100;
  return proposals.length
    ? { terminalState: 'proposed', reason: 'arbitrated', proposals, allocatedBudgetUsd }
    : {
        terminalState: 'explicit_noop',
        reason: input.advisory.skipReason || 'no_admissible_proposals',
        proposals: [], allocatedBudgetUsd: 0,
      };
}

type DreamingAdvisorInput = Readonly<{
  currentDate: string;
  budgets: Readonly<{ totalCapUsd: number; singleCapUsd: number }>;
  candidates: readonly DreamingCandidate[];
  dismissedKeys: readonly string[];
  existingBacklogCount: number;
}>;

const dreamingSystemPrompt = (): string => {
  const msg = facultyCruiseSkill.buildPrompt({
    beat: 'slow', currentDate: '', nowMs: 0, maintenanceUsd: 0, explorationUsd: 0,
    overview: {
      pendingTodos: [], revisitCandidates: [], recentSignals: [], dismissedKeys: [],
      inquiryBacklog: [], entropyTop: [], activeWatches: [], firedWatches: [],
    },
  })[0];
  return typeof msg?.content === 'string' ? msg.content : '';
};

const dreamingAdvisorSkill: BackgroundSkill<DreamingAdvisorInput, DreamingAdvisory> = {
  id: 'faculty-dreaming-v1',
  recipe: 'faculty-orchestrator-skill',
  mode: 'background_light',
  maxTokens: 1024,
  autoRepairRounds: 0,
  buildPrompt: input => [
    { role: 'system', content: dreamingSystemPrompt() },
    { role: 'user', content: JSON.stringify({ mode: 'dreaming_selection', ...input }) },
  ],
  parse: extracted => {
    const rawList = Array.isArray(extracted.inquiryProposals) ? extracted.inquiryProposals : [];
    const proposals = rawList.flatMap(item => {
      if (!isRecord(item) || typeof item.kind !== 'string' || !Array.isArray(item.subjectIds)) return [];
      const subjectIds = item.subjectIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
      const rationale = cleanText(item.rationale, 600);
      const budget = typeof item.suggestedSmallBudget === 'number' && Number.isFinite(item.suggestedSmallBudget)
        ? item.suggestedSmallBudget : 0;
      return subjectIds.length ? [{ kind: item.kind.trim(), subjectIds, rationale, suggestedSmallBudget: budget }] : [];
    });
    const skipReason = typeof extracted.skipReason === 'string' ? cleanText(extracted.skipReason, 240) : undefined;
    const noAction = extracted.noAction === true || (proposals.length === 0 && Boolean(skipReason));
    if (!noAction && proposals.length === 0) {
      throw new AgentError('model_failed', '夜间教研响应缺少有效提案或显式无动作说明。', {
        cause: 'invalid_advisory',
      });
    }
    return {
      inquiryProposals: proposals,
      ...(noAction ? { noAction: true as const } : {}),
      ...(skipReason ? { skipReason } : {}),
    };
  },
};

export type ExecuteDreamingContext = Readonly<{
  db: Db;
  learnerKey: string;
  now: () => number;
  dreamingStateId: () => FactId;
  configured: (tx: ReadTransaction) => Promise<boolean>;
  isEnabled: (tx: ReadTransaction) => Promise<boolean>;
  readBudgetUsd: (tx: ReadTransaction) => Promise<number>;
  checkAdmission: (
    outcomes: readonly { readonly wroteFactCount: number; readonly failed: boolean; readonly atMs: number }[],
    nowMs: number,
  ) => { readonly status: 'run' } | { readonly status: 'skip'; readonly reason: string };
  listBacklog: (tx: ReadTransaction, held: ReadonlySet<string>) => Promise<readonly DreamingBacklogLite[]>;
  listDismissals: (
    tx: ReadTransaction, held: ReadonlySet<string>, nowMs: number,
  ) => Promise<readonly { readonly key: string }[]>;
  listWatches: (tx: ReadTransaction, held: ReadonlySet<string>) => Promise<readonly {
    readonly watch: { readonly dedupKey: string; readonly expiresAtMs: number };
  }[]>;
  proposeInquiries: (tx: DbTransaction, proposals: readonly FacultyInquiryProposalOutput[]) => Promise<number>;
  emit: (tx: DbTransaction, type: string, input: unknown, requestId: string) => Promise<unknown>;
  loadProvider?: NonNullable<Parameters<typeof runAuthorizedModelRoute>[2]>['loadProvider'];
  reserveSpend?: FacultySpendReservation;
  externalSourceGuard?: ReturnType<typeof createStudioExternalSourceGuard>;
}>;

async function readDailyReservedMicros(tx: ReadTransaction, wallNow: number): Promise<number> {
  const day = isoDayAt(new Date(wallNow).toISOString(), Intl.DateTimeFormat().resolvedOptions().timeZone)!;
  const [row] = await listEffectRows(tx, {
    ownerId: DAILY_BUDGET_OWNER, label: DAILY_BUDGET_LABEL, stepKey: day, limit: 1,
  });
  return row ? Number((row.result as { reserved?: number }).reserved ?? 0) : 0;
}

export async function executeDreamingCycle(
  ctx: ExecuteDreamingContext,
  nowMs: number,
  entropy: readonly EntropyDebtItem[],
  basis: readonly FactSnapshot[],
  signal: AbortSignal,
  opts?: Readonly<{ cycleKey?: string; reduced?: boolean; dreamingBudgetUsd?: number }>,
): Promise<DreamingCycleResult> {
  const host = studioHost(ctx.db);
  const empty = (terminalState: DreamingTerminalState, reason: string, modelCalls = 0): DreamingCycleResult => ({
    terminalState, reason, proposedCount: 0, allocatedBudgetUsd: 0, dedupKeys: [], modelCalls, replayed: false,
  });
  if (signal.aborted) return empty('cancelled', 'aborted');
  const externalGuard = ctx.externalSourceGuard ?? createStudioExternalSourceGuard(ctx.db);
  const basisMap = new Map(basis.map(f => [f.ref.id as string, f]));
  const cycleKey = opts?.cycleKey ?? stableId(
    'dreaming-cycle', ctx.learnerKey, String(nowMs),
    ...[...entropy].map(d => `${d.dimension}:${d.subjectId}`).sort(),
  );
  const readSettled = async (tx: ReadTransaction) => {
    const [prior] = await listEffectRows(tx, {
      ownerId: DREAMING_OWNER, label: FACULTY_DREAMING_EFFECT_LABEL, stepKey: cycleKey, limit: 1,
    });
    if (prior?.state !== 'done' || !isRecord(prior.result)) return;
    const result = prior.result as unknown as DreamingCycleResult;
    if (result.dedupKeys.length) {
      const live = await ctx.listBacklog(tx, await listMemoryHolds(tx));
      if (result.dedupKeys.some(key => !live.some(entry => entry.dedupKey === key)))
        return { ...empty('cancelled', 'basis_revoked_or_stale'), replayed: true };
    }
    return { ...result, modelCalls: 0, replayed: true };
  };
  const settleNoop = (terminalState: 'zero_benefit' | 'explicit_noop', reason: string, modelCalls: number) =>
    host.lockedTx(async tx => {
      if (signal.aborted) return empty('cancelled', 'aborted', modelCalls);
      const prior = await readSettled(tx);
      if (prior) return prior;
      if (!(await ctx.isEnabled(tx))) return empty('skipped', 'disabled_or_paused', modelCalls);
      const id = ctx.dreamingStateId();
      if ((await listMemoryHolds(tx)).has(id)) return empty('skipped', 'memory_hold', modelCalls);
      const res = empty(terminalState, reason, modelCalls);
      await ctx.emit(
        tx, recordDreamingOutcomeCommand,
        { id, record: { atMs: nowMs, failed: false, wroteFactCount: 0, netReduction: 0 } },
        `dream-outcome-${kernelStableId(cycleKey, terminalState)}`,
      ).catch(() => undefined);
      await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
        ownerKind: 'session', ownerId: DREAMING_OWNER, label: FACULTY_DREAMING_EFFECT_LABEL,
        stepKey: cycleKey, input: { nowMs }, result: res as unknown as Json,
      }));
      return res;
    });

  const pre = await host.snapshot(async tx => {
    if (!(await ctx.configured(tx))) return { kind: 'stop' as const, res: empty('skipped', 'research_disabled') };
    const blocked = await backgroundBlock(tx, ctx.now());
    if (blocked) return { kind: 'stop' as const, res: empty('skipped', blocked) };
    const held = await listMemoryHolds(tx);
    const id = ctx.dreamingStateId();
    if (held.has(id)) return { kind: 'stop' as const, res: empty('skipped', 'memory_hold') };
    const prior = await readSettled(tx);
    if (prior) return { kind: 'stop' as const, res: prior };
    const row = await readAvailable(() => host.read(tx, PURPOSE).fact(id, { mode: 'following' }));
    if (row && row.type !== dreamingOutcomeType) {
      return { kind: 'stop' as const, res: empty('skipped', 'invalid_dreaming_state') };
    }
    const outcomes = (row && trySync(() => dreamingOutcomeState(row.value).outcomes)) || [];
    const adm = ctx.checkAdmission(outcomes, nowMs);
    if (adm.status === 'skip') return { kind: 'stop' as const, res: empty('skipped', adm.reason) };

    const [backlog, dismissals, watches, configuredUsd, reservedTodayMicros] = await Promise.all([
      ctx.listBacklog(tx, held), ctx.listDismissals(tx, held, nowMs),
      ctx.listWatches(tx, held), ctx.readBudgetUsd(tx), readDailyReservedMicros(tx, ctx.now()),
    ]);
    const dismissedKeys = dismissals.map(d => d.key);
    const activeWatchKeys = watches.filter(w => w.watch.expiresAtMs > ctx.now()).map(w => w.watch.dedupKey);
    const selected = selectDreamingCandidates({
      entropy, backlog, dismissedKeys, activeWatchKeys, heldIds: held, ...(opts?.reduced ? { reduced: true } : {}),
    });
    return {
      kind: 'go' as const, ...selected, backlog, dismissedKeys, activeWatchKeys,
      configuredUsd: opts?.dreamingBudgetUsd ?? configuredUsd, reservedTodayMicros,
    };
  });
  if (signal.aborted) return empty('cancelled', 'aborted');
  if (pre.kind === 'stop') return pre.res;
  if (!pre.candidates.length) {
    return pre.filteredLowBenefit > 0
      ? settleNoop('zero_benefit', 'low_benefit_all_skipped', 0)
      : empty('skipped', 'no_eligible_candidates');
  }

  let modelCalls = 0;
  const verifyExternalFacts = async (facts: Iterable<FactSnapshot>, maySend: ExternalSourceRecipient) => {
    for (const fact of facts) {
      if (!externalGuard.isExternalSource(fact)) continue;
      try {
        await externalGuard.readScope(studioLearner, { signal }).read(async (tx, check) => {
          await externalGuard.verifyFact(tx, fact, PURPOSE, check, false, maySend);
        });
      } catch (error) {
        signal.throwIfAborted();
        if (isRequestError(error)) throw error;
        throw requestError(409, '外部来源不可用或已撤权。', 'external_source_revoked');
      }
    }
  };

  let routed: {
    advisory: DreamingAdvisory; witnesses: { id: FactId; rev: number; epoch: string }[];
    maySend: ExternalSourceRecipient; totalCapUsd: number; singleCapUsd: number; localFree: boolean;
    candidates: readonly DreamingCandidate[]; facts: Map<FactId, FactSnapshot>;
  } | null = null;
  try {
    routed = await runAuthorizedModelRoute('background', async (route, audit) => {
      signal.throwIfAborted();
      const localFree = isLocalZeroCostProvider(route.provider);
      const rate = facultyModelRate(route.provider.activeProviderId, route.provider);
      if (!rate) throw requestError(409, '后台整理缺少可核对的模型价格。', 'model_price_unverified');
      const effectiveDailyUsd = pre.configuredUsd;
      const remainingDailyUsd = effectiveDailyUsd > 0
        ? Math.max(0, (Math.round(effectiveDailyUsd * 1_000_000) - pre.reservedTodayMicros) / 1_000_000) : 0;
      if (!localFree && (effectiveDailyUsd <= 0 || remainingDailyUsd < 0.01)) {
        throw requestError(409, '今天的后台整理额度不足。', 'faculty_budget_exhausted');
      }
      const cycleShare = Math.max(0.01, Math.floor(effectiveDailyUsd * DREAMING_CYCLE_SHARE * 100) / 100);
      const totalCapUsd = localFree && effectiveDailyUsd <= 0 ? 0.4 : Math.min(remainingDailyUsd, cycleShare);
      const singleCapUsd = Math.min(DREAMING_SINGLE_CAP_USD, totalCapUsd);
      const live = async (tx: ReadTransaction) => {
        signal.throwIfAborted();
        if (!(await ctx.isEnabled(tx))) throw requestError(409, '后台教研已让路或已暂停。', 'yielded_to_foreground');
      };
      const gathered = await host.snapshot(async tx => {
        await live(tx);
        const held = await listMemoryHolds(tx);
        const facts = new Map<FactId, FactSnapshot>();
        const eligible: DreamingCandidate[] = [];
        for (const c of pre.candidates) {
          if (held.has(c.subjectId)) continue;
          const snap = basisMap.get(c.subjectId);
          if (snap) {
            if (!route.maySend(snap)) continue;
            facts.set(snap.ref.id, snap);
          } else if (ulidExact.test(c.subjectId)) {
            const cur = await readAvailable(() =>
              createAuthorizedFactReader(tx, PURPOSE, route.maySend).fact(factId(c.subjectId), { mode: 'following' }));
            if (!cur || held.has(cur.ref.id)) continue;
            facts.set(cur.ref.id, cur);
          }
          eligible.push(c);
        }
        const allowedFacts = new Map(facts);
        for (const f of basis) facts.set(f.ref.id, f);
        if (facts.size) await recheckFactBasis(tx, PURPOSE, facts.values(), route.maySend);
        return { facts, allowedFacts, eligible };
      });
      if (!gathered.eligible.length) throw requestError(409, '候选依据已撤权或不可用。', 'basis_stale');
      await verifyExternalFacts(gathered.facts.values(), route.maySend);
      const authorize = async (tx: ReadTransaction) => {
        await route.authorize?.();
        await live(tx);
        if (gathered.facts.size) await recheckFactBasis(tx, PURPOSE, gathered.facts.values(), route.maySend);
      };
      const callBudgetUsd = localFree && effectiveDailyUsd <= 0 ? 0 : totalCapUsd;
      const dreamBudget = schedule_agent_job.budget(ctx.db, callBudgetUsd, ctx.reserveSpend);
      const advisorInput: DreamingAdvisorInput = {
        currentDate: new Date(nowMs).toISOString().slice(0, 10),
        budgets: { totalCapUsd, singleCapUsd },
        candidates: gathered.eligible,
        dismissedKeys: pre.dismissedKeys,
        existingBacklogCount: pre.backlog.length,
      };
      let dispatched = false;
      const effectRes = (await runDurableEndpointEffect(
        ctx.db,
        {
          learner: studioLearner, ownerId: DREAMING_OWNER, label: FACULTY_DREAMING_ADVISORY_LABEL,
          stepKey: stableId(cycleKey, route.provider.activeProviderId, route.workspaceRevision),
          input: { cycleKey, nowMs, subjects: gathered.eligible.map(c => c.subjectId) },
        },
        async (requestId, checkDispatch) => {
          const failure: { current?: { status: number; message: string; code?: string } } = {};
          const outcome = await confirmedEndpointCall(
            ctx.db, checkDispatch, gathered.facts.values(), route.maySend,
            async () => {
              dispatched = true;
              modelCalls += 1;
              const sources = agentSources(gathered.facts.values());
              const evidenceRead = createBoundedEvidenceReadTool({
                db: ctx.db, purpose: PURPOSE, allowedFacts: gathered.allowedFacts, maySend: route.maySend, authorize,
              });
              const completed = await schedule_agent_job.execute(ctx.db, {
                skillId: dreamingAdvisorSkill.id, sources, signal,
                basisDigest: stableId('dreaming', cycleKey, JSON.stringify(sources)),
              }, sig => runBackgroundSkill(dreamingAdvisorSkill, advisorInput, {
                provider: route.provider, requestId, signal: sig, evidenceRead,
                transport: dreamBudget(route.provider.activeProviderId, async () => {
                  await verifyExternalFacts(gathered.facts.values(), route.maySend);
                  await host.snapshot(authorize);
                }),
              }), r => r.output.inquiryProposals.length > 0 || isExplicitNoopAdvisory(r.output));
              return {
                advisory: completed.output, usage: completed.usage,
                servedModelAudit: audit(completed.usage.reportedModel),
                witnesses: [...gathered.facts.values()].map(f => ({
                  id: f.ref.id, rev: f.ref.rev, epoch: f.accessEpoch,
                })),
              };
            },
            failure, studioLearner, PURPOSE, authorize, signal,
          ).catch(error => {
            if (signal.aborted) throw error;
            const cause = error instanceof AgentError ? error.cause : error;
            if (cause instanceof ProviderTransportFailure) {
              return {
                transportFailure: { code: cause.code, message: cause.message, status: cause.httpStatus ?? null },
              };
            }
            if (error instanceof AgentError && error.code === 'model_failed') {
              const code = error.cause === 'invalid_advisory' ? 'invalid_advisory' : 'model_failed';
              return { invalidAdvisory: { code, message: error.message } };
            }
            throw error;
          });
          if (!outcome) {
            const d = failure.current;
            throw d ? requestError(d.status, d.message, d.code)
              : requestError(502, '夜间教研未收到回执。', 'effect_outcome_unknown');
          }
          return outcome as unknown as Json;
        },
        {
          makeError: requestError, mapError: e => (isRequestError(e) ? e : undefined),
          isKnownRequestError: isRequestError, authorize, signal,
          localZeroCost: localFree, hasDispatched: () => dispatched,
        },
      )) as unknown as DreamingEffectAdvisory;
      if ('transportFailure' in effectRes) {
        const tf = effectRes.transportFailure;
        throw new ProviderTransportFailure(tf.code, tf.message, tf.status ?? undefined);
      }
      if ('invalidAdvisory' in effectRes) {
        throw requestError(502, effectRes.invalidAdvisory.message, effectRes.invalidAdvisory.code);
      }
      return {
        result: {
          advisory: effectRes.advisory, witnesses: effectRes.witnesses, maySend: route.maySend,
          totalCapUsd, singleCapUsd, localFree, candidates: gathered.eligible, facts: gathered.facts,
        },
        ...(effectRes.usage.reportedModel ? { servedModel: effectRes.usage.reportedModel } : {}),
      };
    }, { signal, loadProvider: ctx.loadProvider });
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
      return empty('cancelled', 'aborted', modelCalls);
    }
    const code = (isRequestError(error) ? error.responseCode : undefined) ?? quietReason(error);
    if (code === 'effect_outcome_unknown') {
      const settled = await host.snapshot(readSettled).catch(() => undefined);
      return settled ?? empty('skipped', 'concurrent_in_progress', modelCalls);
    }
    if (code === 'model_price_unverified') return empty('skipped', 'unpriced_model', modelCalls);
    if (code === 'faculty_budget_exhausted' || code === 'cruise_budget_zero') {
      return empty('skipped', 'budget_exhausted', modelCalls);
    }
    if (code === 'external_source_revoked') {
      return empty('cancelled', 'external_source_revoked', modelCalls);
    }
    if (code === 'basis_stale' || (isRequestError(error) && error.status === 403)) {
      return empty('cancelled', 'basis_revoked_or_stale', modelCalls);
    }
    if (
      code === 'care_paused' || code === 'exam_taper' || code === 'yielded_to_foreground' ||
      code === 'research_disabled' || code === 'circuit_breaker_open' || code === 'provider_not_authorized' ||
      (isRequestError(error) && error.status === 503)
    ) {
      return empty('skipped', code ?? 'provider_unavailable', modelCalls);
    }
    await host.lockedTx(async tx => {
      if (signal.aborted || !(await ctx.isEnabled(tx))) return;
      const id = ctx.dreamingStateId();
      if ((await listMemoryHolds(tx)).has(id)) return;
      await ctx.emit(
        tx, recordDreamingOutcomeCommand,
        { id, record: { atMs: nowMs, failed: true, wroteFactCount: 0, netReduction: 0 } },
        `dream-outcome-${kernelStableId(cycleKey, 'failed')}`,
      ).catch(() => undefined);
    }).catch(() => undefined);
    const failCode = code ?? (error instanceof ProviderTransportFailure ? error.code : 'model_failed');
    return empty('failed', failCode, modelCalls);
  }

  if (!routed || signal.aborted) return empty('cancelled', 'aborted', modelCalls);
  const chosen = arbitrateDreamingProposals({
    candidates: routed.candidates, advisory: routed.advisory,
    totalCapUsd: routed.totalCapUsd, singleCapUsd: routed.singleCapUsd,
    backlog: pre.backlog, dismissedKeys: pre.dismissedKeys, activeWatchKeys: pre.activeWatchKeys,
    heldIds: new Set(),
  });
  if (chosen.terminalState === 'failed') {
    await host.lockedTx(async tx => {
      if (signal.aborted || !(await ctx.isEnabled(tx))) return;
      const id = ctx.dreamingStateId();
      if ((await listMemoryHolds(tx)).has(id)) return;
      await ctx.emit(
        tx, recordDreamingOutcomeCommand,
        { id, record: { atMs: nowMs, failed: true, wroteFactCount: 0, netReduction: 0 } },
        `dream-outcome-${kernelStableId(cycleKey, 'failed')}`,
      ).catch(() => undefined);
    }).catch(() => undefined);
    return empty('failed', chosen.reason, modelCalls);
  }
  if (chosen.terminalState === 'explicit_noop') return settleNoop('explicit_noop', chosen.reason, modelCalls);

  const verifiedSubjectIds = new Set(chosen.proposals.flatMap(p => p.subjectIds));
  const selectedFacts = [...routed.facts.values()];
  try {
    await verifyExternalFacts(selectedFacts, routed.maySend);
  } catch {
    return empty('cancelled', 'external_source_revoked', modelCalls);
  }

  return host.lockedTx(async tx => {
    if (signal.aborted) return empty('cancelled', 'aborted', modelCalls);
    const prior = await readSettled(tx);
    if (prior) return prior;
    if (!(await ctx.isEnabled(tx))) return empty('skipped', 'disabled_or_paused', modelCalls);
    const held = await listMemoryHolds(tx);
    const id = ctx.dreamingStateId();
    if (held.has(id)) return empty('skipped', 'memory_hold', modelCalls);
    const row = await readAvailable(() => host.read(tx, PURPOSE).fact(id, { mode: 'following' }));
    if (row && row.type !== dreamingOutcomeType) return empty('skipped', 'invalid_dreaming_state', modelCalls);
    const outcomes = (row && trySync(() => dreamingOutcomeState(row.value).outcomes)) || [];
    const adm = ctx.checkAdmission(outcomes, nowMs);
    if (adm.status === 'skip') return empty('skipped', adm.reason, modelCalls);

    const witnessById = new Map(routed.witnesses.map(w => [String(w.id), w]));
    const lockRead = createAuthorizedFactReader(tx, PURPOSE, f => !held.has(f.ref.id) && routed.maySend(f));
    const lockVerifiedIds = new Set<string>();
    for (const f of selectedFacts) {
      const w = witnessById.get(String(f.ref.id));
      if (!w) return empty('cancelled', 'basis_revoked_or_stale', modelCalls);
      const cur = await readAvailable(() => lockRead.fact(w.id, { mode: 'following' }));
      if (!cur || cur.ref.rev !== w.rev || cur.accessEpoch !== w.epoch) {
        return empty('cancelled', 'basis_revoked_or_stale', modelCalls);
      }
      if (externalGuard.isExternalSource(cur) && typeof externalGuard.checkFact === 'function') {
        try {
          await externalGuard.checkFact(tx, cur, PURPOSE, routed.maySend);
        } catch {
          return empty('cancelled', 'external_source_revoked', modelCalls);
        }
      }
      lockVerifiedIds.add(String(w.id));
    }
    const [liveBacklog, liveDismissals, liveWatches, liveReservedMicros] = await Promise.all([
      ctx.listBacklog(tx, held), ctx.listDismissals(tx, held, nowMs),
      ctx.listWatches(tx, held), readDailyReservedMicros(tx, ctx.now()),
    ]);
    const liveRemainingDailyUsd = pre.configuredUsd > 0
      ? Math.max(0, (Math.round(pre.configuredUsd * 1_000_000) - liveReservedMicros) / 1_000_000) : 0;
    const effectiveTotalCap = routed.localFree && pre.configuredUsd <= 0
      ? routed.totalCapUsd : Math.min(routed.totalCapUsd, liveRemainingDailyUsd);
    const finalArbitrated = arbitrateDreamingProposals({
      candidates: routed.candidates, advisory: routed.advisory,
      totalCapUsd: effectiveTotalCap, singleCapUsd: Math.min(routed.singleCapUsd, effectiveTotalCap),
      backlog: liveBacklog, dismissedKeys: liveDismissals.map(d => d.key),
      activeWatchKeys: liveWatches.filter(w => w.watch.expiresAtMs > ctx.now()).map(w => w.watch.dedupKey),
      heldIds: held,
    });
    if (!finalArbitrated.proposals.length) {
      return empty('cancelled', 'basis_stale', modelCalls);
    }
    const finalSubjectIds = new Set(finalArbitrated.proposals.flatMap(p => p.subjectIds));
    for (const sid of finalSubjectIds) {
      if (!verifiedSubjectIds.has(sid)) {
        return empty('cancelled', 'basis_stale', modelCalls);
      }
      if ((routed.facts.has(factId(sid)) || ulidExact.test(sid)) && !lockVerifiedIds.has(sid)) {
        return empty('cancelled', 'basis_stale', modelCalls);
      }
    }
    // wroteFactCount tracks dreaming inquiry proposals for circuit breaking only, never delivery or learning lift.
    const count = finalArbitrated.proposals.length
      ? await ctx.proposeInquiries(tx, finalArbitrated.proposals) : 0;
    const terminalState: DreamingTerminalState = count > 0 ? 'proposed' : 'explicit_noop';
    const settled: DreamingCycleResult = {
      terminalState, reason: count > 0 ? 'proposed' : finalArbitrated.reason,
      proposedCount: count, allocatedBudgetUsd: count > 0 ? finalArbitrated.allocatedBudgetUsd : 0,
      dedupKeys: count > 0 ? finalArbitrated.proposals.map(p => p.dedupKey) : [],
      modelCalls, replayed: false,
    };
    await ctx.emit(
      tx, recordDreamingOutcomeCommand,
      { id, record: { atMs: nowMs, failed: false, wroteFactCount: count, netReduction: 0 } },
      `dream-outcome-${kernelStableId(cycleKey, String(count))}`,
    ).catch(() => undefined);
    await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, {
      ownerKind: 'session', ownerId: DREAMING_OWNER, label: FACULTY_DREAMING_EFFECT_LABEL,
      stepKey: cycleKey, input: { nowMs }, result: settled as unknown as Json,
    }));
    return settled;
  });
}
