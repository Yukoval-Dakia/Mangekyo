import {
  factId,
  listLiveFactRows,
  newUlid,
  proveAuthDisjoint,
  readActiveMemoryHoldTargets,
  readAuthChangedTick,
  readEdgeDirectory,
  type Db,
  type ExternalSourceRecipient,
  type FactId,
  type Json,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { runCodeSandbox, type CodeSandboxRunRequest } from '@mangekyo/executor-code-sandbox';
import { PREEMPTED_REASON, type LanePreemptionController } from '@mangekyo/temporal';
import { RequestError, studioHost } from '../core/identity.ts';
import { openModelRead } from '../core/outbound-read.ts';
import { backgroundBlock } from './faculty-budget.ts';

export const RESEARCH_PURPOSE = 'background-research' as const;
export const WORKER_ALLOWED_TOOLS = [
  'inspect_authorized_fact',
  'query_graph',
  'run_sandbox',
] as const;
export type WorkerToolName = (typeof WORKER_ALLOWED_TOOLS)[number];

export const WORKER_POOLS = ['high_priority', 'long_horizon_prep', 'exploratory'] as const;
export type WorkerPool = (typeof WORKER_POOLS)[number];
export type WorkerContextMode = 'shared_brief' | 'blind';

export const MAX_WORKER_MODEL_CALLS = 6;
export const DEFAULT_MAX_CONCURRENCY = 4;
export const DEFAULT_MAX_PER_ROOT_BASIS = 2;
export const DEFAULT_BARRIER_POLL_MS = 20;

export type WorkerPoolFloors = Readonly<Record<WorkerPool, number>>;
export const DEFAULT_POOL_FLOORS: WorkerPoolFloors = {
  high_priority: 2,
  long_horizon_prep: 1,
  exploratory: 1,
};

export type WorkerFactRefWitness = Readonly<{
  id: FactId;
  rev: number;
  epoch: Tick;
  type: string;
}>;

export type WorkerWriteViolation = Readonly<{
  tool: string;
  atMs: number;
  reason: 'readonly_write_denied' | 'tool_not_allowed';
}>;

export type WorkerFindingPayload = Readonly<{
  sourceId?: FactId;
  chapterId?: string;
  conceptIds?: readonly FactId[];
  misconceptionKey?: string;
  targetFactId?: FactId;
  targetRev?: number;
  title?: string;
  summary: string;
  verdict?: 'supported' | 'refuted' | 'inconclusive';
  sandboxPassed?: boolean;
  autonomy?: 'green_reversible' | 'yellow_proposal';
  claim?: Json;
}>;

export type WorkerDispatchSpec = Readonly<{
  workerId?: string;
  trackId: string;
  rootBasis: string;
  pool: WorkerPool;
  goal: string;
  scope_fact_ids: readonly FactId[];
  allowed_tools: readonly string[];
  context_mode: WorkerContextMode;
  shared_brief?: string;
  upstream_conclusions?: readonly string[];
  budget_micros: number;
  max_model_calls: number;
}>;

export type ValidatedWorkerSpec = Readonly<{
  workerId: string;
  trackId: string;
  rootBasis: string;
  pool: WorkerPool;
  goal: string;
  scope_fact_ids: readonly FactId[];
  allowed_tools: readonly WorkerToolName[];
  context_mode: WorkerContextMode;
  shared_brief?: string;
  upstream_conclusions?: readonly string[];
  budget_micros: number;
  max_model_calls: number;
}>;

export type StructuredWorkerReport = Readonly<{
  workerId: string;
  trackId: string;
  rootBasis: string;
  pool: WorkerPool;
  context_mode: WorkerContextMode;
  status: 'completed' | 'cancelled' | 'budget_exceeded' | 'auth_aborted' | 'failed';
  summary: string;
  verdict?: 'supported' | 'refuted' | 'inconclusive' | 'needs_action';
  progressVerified: boolean;
  witnesses: readonly WorkerFactRefWitness[];
  rejectedWitnessIds: readonly FactId[];
  findings: readonly WorkerFindingPayload[];
  reservedMicros: number;
  spentMicros: number;
  releasedMicros: number;
  modelCallsUsed: number;
  writeViolations: readonly WorkerWriteViolation[];
  cancelReason?: string;
  startedAtMs: number;
  finishedAtMs: number;
  abortLatencyMs?: number;
}>;

export type WorkerInFlightSnapshot = Readonly<{
  workerId: string;
  trackId: string;
  rootBasis: string;
  pool: WorkerPool;
  context_mode: WorkerContextMode;
  reservedMicros: number;
  spentMicros: number;
  startedAtMs: number;
  scopeFactIds: readonly FactId[];
}>;

export type WorkerDispatchOutcome = Readonly<{
  admitted: readonly WorkerInFlightSnapshot[];
  deferred: readonly {
    readonly workerId: string;
    readonly trackId: string;
    readonly pool: WorkerPool;
    readonly reason: string;
  }[];
  rejected: readonly {
    readonly workerId: string;
    readonly trackId: string;
    readonly reason: string;
  }[];
}>;

export type WorkerCancelReceipt = Readonly<{
  workerId: string;
  cancelled: boolean;
  reason: string;
  spentMicros: number;
  releasedMicros: number;
  abortLatencyMs?: number;
}>;

export type WorkerExecutionOutput = Readonly<{
  summary: string;
  verdict?: StructuredWorkerReport['verdict'];
  progressVerified?: boolean;
  witnesses?: readonly WorkerFactRefWitness[];
  findings?: readonly WorkerFindingPayload[];
}>;

export type WorkerBudgetHandle = Readonly<{
  reservedMicros: number;
  maxModelCalls: number;
  spentMicros(): number;
  remainingMicros(): number;
  modelCallsUsed(): number;
  chargeModelCall(costMicros: number): void;
  beginPaidCall(estimatedMicros: number): Readonly<{
    commit(actualMicros: number): void;
    abortUnsettled(): void;
  }>;
}>;

export type WorkerGraphEdgeResult = Readonly<{
  edge: WorkerFactRefWitness;
  fromId: FactId;
  toId: FactId;
  relation: string;
}>;

export type WorkerReadOnlyToolkit = Readonly<{
  inspect_authorized_fact(id: FactId): Promise<Readonly<{ ref: WorkerFactRefWitness; value: Json }>>;
  query_graph(
    anchors: readonly FactId[],
    options?: Readonly<{
      direction?: 'out' | 'in' | 'both';
      relations?: readonly string[];
      limit?: number;
    }>,
  ): Promise<readonly WorkerGraphEdgeResult[]>;
  run_sandbox(request: CodeSandboxRunRequest): Promise<unknown>;
  invokeTool(toolName: string, args: unknown): Promise<unknown>;
  attemptWrite(commandType: string, payload?: unknown): never;
}>;

export type WorkerExecutionContext = Readonly<{
  workerId: string;
  trackId: string;
  rootBasis: string;
  pool: WorkerPool;
  goal: string;
  contextMode: WorkerContextMode;
  sharedBrief?: string;
  upstreamConclusions?: readonly string[];
  scopeFactIds: readonly FactId[];
  allowedTools: readonly WorkerToolName[];
  signal: AbortSignal;
  budget: WorkerBudgetHandle;
  tools: WorkerReadOnlyToolkit;
}>;

export type WorkerExecutor = (ctx: WorkerExecutionContext) => Promise<WorkerExecutionOutput>;

export type TreeBudgetSnapshot = Readonly<{
  parentMicros: number;
  activeReservedMicros: number;
  settledSpentMicros: number;
  remainingMicros: number;
  totalAllocatedMicros: number;
}>;

const isAllowedTool = (tool: string): tool is WorkerToolName =>
  (WORKER_ALLOWED_TOOLS as readonly string[]).includes(tool);

const isWorkerPool = (pool: string): pool is WorkerPool =>
  (WORKER_POOLS as readonly string[]).includes(pool);

const isSafePositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const isSafeNonNegInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function validateWorkerSpec(
  spec: WorkerDispatchSpec,
): { readonly ok: true; readonly spec: ValidatedWorkerSpec } | { readonly ok: false; readonly reason: string } {
  if (!spec.trackId?.trim() || !spec.rootBasis?.trim() || !spec.goal?.trim()) {
    return { ok: false, reason: 'invalid_spec_identity' };
  }
  if (!isWorkerPool(spec.pool)) {
    return { ok: false, reason: 'invalid_pool' };
  }
  if (spec.context_mode !== 'shared_brief' && spec.context_mode !== 'blind') {
    return { ok: false, reason: 'invalid_context_mode' };
  }
  if (!isSafePositiveInt(spec.budget_micros)) {
    return { ok: false, reason: 'invalid_budget' };
  }
  if (!isSafePositiveInt(spec.max_model_calls) || spec.max_model_calls > MAX_WORKER_MODEL_CALLS) {
    return { ok: false, reason: 'invalid_max_model_calls' };
  }
  if (!Array.isArray(spec.allowed_tools) || spec.allowed_tools.length === 0) {
    return { ok: false, reason: 'empty_allowed_tools' };
  }
  const allowedTools: WorkerToolName[] = [];
  for (const tool of spec.allowed_tools) {
    if (typeof tool !== 'string' || !isAllowedTool(tool)) {
      return { ok: false, reason: 'tool_not_allowed' };
    }
    if (!allowedTools.includes(tool)) allowedTools.push(tool);
  }
  if (!Array.isArray(spec.scope_fact_ids) || spec.scope_fact_ids.length === 0) {
    return { ok: false, reason: 'empty_scope_fact_ids' };
  }
  const scopeFactIds: FactId[] = [];
  for (const rawId of spec.scope_fact_ids) {
    if (typeof rawId !== 'string' || !rawId.trim()) {
      return { ok: false, reason: 'invalid_scope_fact_id' };
    }
    const id = factId(rawId.trim());
    if (!scopeFactIds.includes(id)) scopeFactIds.push(id);
  }
  const isBlind = spec.context_mode === 'blind';
  return {
    ok: true,
    spec: {
      workerId: spec.workerId?.trim() || newUlid(),
      trackId: spec.trackId.trim(),
      rootBasis: spec.rootBasis.trim(),
      pool: spec.pool,
      goal: spec.goal.trim().slice(0, 600),
      scope_fact_ids: scopeFactIds,
      allowed_tools: allowedTools,
      context_mode: spec.context_mode,
      ...(!isBlind && spec.shared_brief ? { shared_brief: spec.shared_brief.slice(0, 1200) } : {}),
      ...(!isBlind && spec.upstream_conclusions?.length
        ? { upstream_conclusions: spec.upstream_conclusions.slice(0, 8).map(c => c.slice(0, 240)) }
        : {}),
      budget_micros: spec.budget_micros,
      max_model_calls: spec.max_model_calls,
    },
  };
}

type ChildLedgerState = {
  readonly reservedMicros: number;
  spentMicros: number;
  unsettledMicros: number;
  settled: boolean;
};

export function createTreeBudgetLedger(parentBudgetMicros: number) {
  if (!isSafeNonNegInt(parentBudgetMicros)) {
    throw new RequestError(400, '父级微美元预算无效。', 'invalid_budget');
  }
  const children = new Map<string, ChildLedgerState>();
  let activeReservedMicros = 0;
  let settledSpentMicros = 0;

  const remainingMicros = () => parentBudgetMicros - activeReservedMicros - settledSpentMicros;

  function reserve(workerId: string, childMicros: number): void {
    if (!isSafePositiveInt(childMicros) || children.has(workerId)) {
      throw new RequestError(409, '子工作体微美元预留无效。', 'invalid_budget');
    }
    if (childMicros > remainingMicros()) {
      throw new RequestError(409, '子预算超出父预算上限。', 'budget_exceeded');
    }
    activeReservedMicros += childMicros;
    children.set(workerId, { reservedMicros: childMicros, spentMicros: 0, unsettledMicros: 0, settled: false });
  }

  function charge(workerId: string, costMicros: number): void {
    const entry = children.get(workerId);
    if (!entry || entry.settled) {
      throw new RequestError(409, '子工作体已结算，无法继续扣费。', 'budget_exceeded');
    }
    if (!isSafeNonNegInt(costMicros)) {
      throw new RequestError(409, '模型调用缺少合法微美元定价。', 'unpriced_model_call');
    }
    if (entry.spentMicros + entry.unsettledMicros + costMicros > entry.reservedMicros) {
      throw new RequestError(409, '子工作体已超出微美元封顶。', 'budget_exceeded');
    }
    entry.spentMicros += costMicros;
  }

  function beginUnsettled(workerId: string, estimatedMicros: number): void {
    const entry = children.get(workerId);
    if (!entry || entry.settled) {
      throw new RequestError(409, '子工作体已结算，无法发起扣费调用。', 'budget_exceeded');
    }
    if (!isSafeNonNegInt(estimatedMicros)) {
      throw new RequestError(409, '预估微美元定价无效。', 'unpriced_model_call');
    }
    if (entry.spentMicros + entry.unsettledMicros + estimatedMicros > entry.reservedMicros) {
      throw new RequestError(409, '预估调用超出子预算封顶。', 'budget_exceeded');
    }
    entry.unsettledMicros += estimatedMicros;
  }

  function commitUnsettled(workerId: string, estimatedMicros: number, actualMicros: number): void {
    const entry = children.get(workerId);
    if (!entry || entry.settled) return;
    entry.unsettledMicros = Math.max(0, entry.unsettledMicros - estimatedMicros);
    if (!isSafeNonNegInt(actualMicros)) {
      entry.spentMicros = entry.reservedMicros;
      throw new RequestError(409, '模型实际费用缺失，按预留保守结算。', 'budget_exceeded');
    }
    if (entry.spentMicros + actualMicros > entry.reservedMicros) {
      entry.spentMicros = entry.reservedMicros;
      throw new RequestError(409, '实际消耗超出子预算，按预留保守结算。', 'budget_exceeded');
    }
    entry.spentMicros += actualMicros;
  }

  function settle(workerId: string): Readonly<{ reservedMicros: number; spentMicros: number; releasedMicros: number }> {
    const entry = children.get(workerId);
    if (!entry) return { reservedMicros: 0, spentMicros: 0, releasedMicros: 0 };
    if (entry.settled) {
      return {
        reservedMicros: entry.reservedMicros,
        spentMicros: entry.spentMicros,
        releasedMicros: entry.reservedMicros - entry.spentMicros,
      };
    }
    const conservativeSpent = Math.min(entry.reservedMicros, entry.spentMicros + entry.unsettledMicros);
    entry.spentMicros = conservativeSpent;
    entry.unsettledMicros = 0;
    entry.settled = true;
    activeReservedMicros -= entry.reservedMicros;
    settledSpentMicros += conservativeSpent;
    return {
      reservedMicros: entry.reservedMicros,
      spentMicros: conservativeSpent,
      releasedMicros: entry.reservedMicros - conservativeSpent,
    };
  }

  function spentOf(workerId: string): number {
    const entry = children.get(workerId);
    return entry ? Math.min(entry.reservedMicros, entry.spentMicros + entry.unsettledMicros) : 0;
  }

  function snapshot(): TreeBudgetSnapshot {
    return {
      parentMicros: parentBudgetMicros,
      activeReservedMicros,
      settledSpentMicros,
      remainingMicros: remainingMicros(),
      totalAllocatedMicros: activeReservedMicros + settledSpentMicros,
    };
  }

  return { reserve, charge, beginUnsettled, commitUnsettled, settle, spentOf, snapshot };
}

export type ThreePoolAdmissionOptions = Readonly<{
  maxConcurrency: number;
  maxPerRootBasis: number;
  poolFloors: WorkerPoolFloors;
  exploratoryEnabled: boolean;
  waitingTrackIds?: ReadonlySet<string>;
}>;

export function admitThreePoolBatch(
  candidates: readonly ValidatedWorkerSpec[],
  active: readonly Pick<WorkerInFlightSnapshot, 'pool' | 'rootBasis'>[],
  options: ThreePoolAdmissionOptions,
): Readonly<{
  admitted: readonly ValidatedWorkerSpec[];
  deferred: readonly { readonly spec: ValidatedWorkerSpec; readonly reason: string }[];
}> {
  const maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency));
  const rawBasisCap = Math.max(1, Math.min(2, Math.floor(options.maxPerRootBasis)));
  const maxPerRootBasis = maxConcurrency >= 2 ? Math.min(rawBasisCap, maxConcurrency - 1) : 1;
  const activeByPool: Record<WorkerPool, number> = { high_priority: 0, long_horizon_prep: 0, exploratory: 0 };
  const activeByBasis = new Map<string, number>();
  let totalActive = active.length;
  for (const item of active) {
    activeByPool[item.pool] += 1;
    activeByBasis.set(item.rootBasis, (activeByBasis.get(item.rootBasis) ?? 0) + 1);
  }
  const floors: Record<WorkerPool, number> = {
    high_priority: Math.max(0, options.poolFloors.high_priority),
    long_horizon_prep: Math.max(0, options.poolFloors.long_horizon_prep),
    exploratory: options.exploratoryEnabled ? Math.max(0, options.poolFloors.exploratory) : 0,
  };
  const admitted: ValidatedWorkerSpec[] = [];
  const deferred: { readonly spec: ValidatedWorkerSpec; readonly reason: string }[] = [];
  const eligible: ValidatedWorkerSpec[] = [];
  for (const spec of candidates) {
    if (options.waitingTrackIds?.has(spec.trackId)) {
      deferred.push({ spec, reason: 'track_in_wait_backoff' });
      continue;
    }
    if (spec.pool === 'exploratory' && !options.exploratoryEnabled) {
      deferred.push({ spec, reason: 'exploratory_zeroed' });
      continue;
    }
    eligible.push(spec);
  }
  const taken = new Set<string>();
  const canTakeBasis = (basis: string) => (activeByBasis.get(basis) ?? 0) < maxPerRootBasis;
  const take = (spec: ValidatedWorkerSpec) => {
    taken.add(spec.workerId);
    admitted.push(spec);
    totalActive += 1;
    activeByPool[spec.pool] += 1;
    activeByBasis.set(spec.rootBasis, (activeByBasis.get(spec.rootBasis) ?? 0) + 1);
  };
  // Pass 1: honor each pool's guaranteed floor quota before any elastic borrowing.
  for (const pool of WORKER_POOLS) {
    for (const spec of eligible) {
      if (spec.pool !== pool || taken.has(spec.workerId)) continue;
      if (totalActive >= maxConcurrency) break;
      if (activeByPool[pool] >= floors[pool]) break;
      if (!canTakeBasis(spec.rootBasis)) continue;
      take(spec);
    }
  }
  // Pass 2: elastic idle borrowing across remaining free slots (priority order, still bounded by rootBasis).
  for (const pool of WORKER_POOLS) {
    for (const spec of eligible) {
      if (spec.pool !== pool || taken.has(spec.workerId)) continue;
      if (totalActive >= maxConcurrency) break;
      if (!canTakeBasis(spec.rootBasis)) continue;
      take(spec);
    }
  }
  for (const spec of eligible) {
    if (taken.has(spec.workerId)) continue;
    const reason = !canTakeBasis(spec.rootBasis) ? 'root_basis_cap' : 'concurrency_limit';
    deferred.push({ spec, reason });
  }
  return { admitted, deferred };
}

export async function verifyWitnessClosure(
  tx: ReadTransaction,
  scopeFactIds: readonly FactId[],
  witnesses: readonly WorkerFactRefWitness[],
  maySend: ExternalSourceRecipient,
): Promise<Readonly<{ verified: readonly WorkerFactRefWitness[]; rejected: readonly FactId[] }>> {
  const scopeSet = new Set<string>(scopeFactIds);
  const held = await readActiveMemoryHoldTargets(tx);
  const { read } = await openModelRead(tx, RESEARCH_PURPOSE, maySend, undefined, held);
  const verified: WorkerFactRefWitness[] = [];
  const rejected: FactId[] = [];
  const seen = new Set<string>();
  for (const witness of witnesses) {
    const key = `${witness.id}:${witness.rev}:${witness.epoch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!scopeSet.has(witness.id) || held.has(witness.id)) {
      rejected.push(witness.id);
      continue;
    }
    try {
      const fact = await read.fact(witness.id, { mode: 'following' });
      if (fact.ref.rev !== witness.rev || fact.accessEpoch !== witness.epoch || fact.type !== witness.type) {
        rejected.push(witness.id);
        continue;
      }
      verified.push(witness);
    } catch {
      rejected.push(witness.id);
    }
  }
  return { verified, rejected };
}

export type WorkerPrimitivesDeps = Readonly<{
  db: Db;
  parentBudgetMicros: number;
  executor: WorkerExecutor;
  maxConcurrency?: number;
  maxPerRootBasis?: number;
  poolFloors?: Partial<WorkerPoolFloors>;
  exploratoryEnabled?: boolean;
  maySend?: ExternalSourceRecipient;
  preemption?: LanePreemptionController;
  sandbox?: (request: CodeSandboxRunRequest) => Promise<unknown>;
  now?: () => number;
  barrierPollMs?: number;
  reserveParentSpend?: (maximumMicros: number, local: boolean) => Promise<void>;
  localZeroCost?: boolean;
  onWorkerSettled?: (report: StructuredWorkerReport) => void;
}>;

type RunningWorkerEntry = {
  readonly spec: ValidatedWorkerSpec;
  readonly controller: AbortController;
  readonly startedAtMs: number;
  readonly scopeBaseline: ReadonlyMap<string, Readonly<{ rev: number; epoch: Tick }>>;
  readonly unheldAtStart: ReadonlySet<string>;
  readonly promise: Promise<StructuredWorkerReport>;
  settled: boolean;
  cancelReason?: string;
  cancelStartedAt?: number;
};

export function openWorkerPrimitivesRuntime(deps: WorkerPrimitivesDeps) {
  const host = studioHost(deps.db);
  const now = deps.now ?? Date.now;
  const maySend: ExternalSourceRecipient = deps.maySend ?? (() => true);
  const sandbox = deps.sandbox ?? runCodeSandbox;
  const maxConcurrency = deps.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  const maxPerRootBasis = deps.maxPerRootBasis ?? DEFAULT_MAX_PER_ROOT_BASIS;
  const poolFloors: WorkerPoolFloors = { ...DEFAULT_POOL_FLOORS, ...deps.poolFloors };
  const barrierPollMs = Math.max(5, deps.barrierPollMs ?? DEFAULT_BARRIER_POLL_MS);
  const ledger = createTreeBudgetLedger(deps.parentBudgetMicros);
  const treeController = new AbortController();
  const inFlight = new Map<string, RunningWorkerEntry>();
  const settledReports = new Map<string, StructuredWorkerReport>();
  const settledWaiters: Array<() => void> = [];
  const snapshotQueue: Array<() => void> = [];
  let activeSnapshots = 0;
  let baselineAuthTick: Tick | null = null;
  let parentReserved = false;
  let treeAbortReasonValue: string | undefined;
  let treeAbortStartedAt: number | undefined;
  let barrierTimer: ReturnType<typeof setInterval> | undefined;
  let checkingBarrier = false;

  // Keep at most 1 worker/barrier DB snapshot checked out at a time so PG pool
  // always retains idle connections for kernel liveReadCheck and orchestrator lockedTx.
  async function runBoundedSnapshot<T>(
    read: (tx: ReadTransaction) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (activeSnapshots >= 1) {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = snapshotQueue.indexOf(wake);
          if (idx >= 0) snapshotQueue.splice(idx, 1);
          reject(signal?.reason ?? new RequestError(409, '子工作体已取消。', 'cancelled'));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        snapshotQueue.push(wake);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    signal?.throwIfAborted();
    activeSnapshots += 1;
    try {
      return await host.snapshot(read);
    } finally {
      activeSnapshots -= 1;
      snapshotQueue.shift()?.();
    }
  }

  const notifyWaiters = () => {
    while (settledWaiters.length) settledWaiters.pop()?.();
  };

  const triggerTreeAbort = (reason: string) => {
    if (treeController.signal.aborted) return;
    treeAbortReasonValue = reason;
    treeAbortStartedAt = performance.now();
    const error = new RequestError(409, '后台教研整树已熔断。', reason);
    treeController.abort(error);
    for (const entry of inFlight.values()) {
      entry.cancelReason ??= reason;
      entry.cancelStartedAt ??= treeAbortStartedAt;
      if (!entry.controller.signal.aborted) entry.controller.abort(error);
    }
  };

  const preemptRegistration = deps.preemption?.registerPreemptible(treeController.signal);
  if (preemptRegistration) {
    const onPreempt = () => {
      const reason = preemptRegistration.signal.reason instanceof Error
        ? preemptRegistration.signal.reason.message
        : PREEMPTED_REASON;
      triggerTreeAbort(reason || PREEMPTED_REASON);
    };
    if (preemptRegistration.signal.aborted) onPreempt();
    else preemptRegistration.signal.addEventListener('abort', onPreempt, { once: true });
  }

  const stopBarrierIfIdle = () => {
    if (inFlight.size === 0 && barrierTimer) {
      clearInterval(barrierTimer);
      barrierTimer = undefined;
    }
  };

  const runBarrierCheck = async () => {
    if (checkingBarrier || inFlight.size === 0 || treeController.signal.aborted) return;
    checkingBarrier = true;
    try {
      const reason = await runBoundedSnapshot(async tx => {
        const blocked = await backgroundBlock(tx, now());
        if (blocked) return blocked;
        const scopeIds = [...new Set([...inFlight.values()].flatMap(e => e.spec.scope_fact_ids))];
        if (!scopeIds.length) return undefined;
        const currentTick = await readAuthChangedTick(tx);
        if (baselineAuthTick !== null && currentTick !== baselineAuthTick) {
          const proof = await proveAuthDisjoint(tx, baselineAuthTick, scopeIds);
          if (!proof.disjoint) return 'auth_revoked';
        }
        const held = await readActiveMemoryHoldTargets(tx);
        for (const entry of inFlight.values()) {
          for (const id of entry.unheldAtStart) {
            if (held.has(id)) return 'memory_held';
          }
        }
        const liveRows = await listLiveFactRows(tx, { ids: scopeIds, purpose: RESEARCH_PURPOSE });
        const liveMap = new Map(liveRows.map(row => [row.id as string, row]));
        for (const entry of inFlight.values()) {
          for (const [id, base] of entry.scopeBaseline) {
            const cur = liveMap.get(id);
            if (!cur || cur.currentRev !== base.rev || cur.accessEpoch !== base.epoch) {
              return 'auth_revoked';
            }
          }
        }
        return undefined;
      });
      if (reason) triggerTreeAbort(reason);
    } catch {
      // Transient snapshot failure during barrier check does not drop workers; next tick retries.
    } finally {
      checkingBarrier = false;
      stopBarrierIfIdle();
    }
  };

  const ensureBarrierPolling = () => {
    if (barrierTimer || inFlight.size === 0 || treeController.signal.aborted) return;
    barrierTimer = setInterval(() => {
      void runBarrierCheck();
    }, barrierPollMs);
  };

  function createToolkit(
    spec: ValidatedWorkerSpec,
    signal: AbortSignal,
    violations: WorkerWriteViolation[],
    observedWitnesses: Map<string, WorkerFactRefWitness>,
  ): WorkerReadOnlyToolkit {
    const scopeSet = new Set<string>(spec.scope_fact_ids);
    const allowedSet = new Set<string>(spec.allowed_tools);

    const rejectWrite = (tool: string, reason: WorkerWriteViolation['reason']): never => {
      violations.push({ tool, atMs: now(), reason });
      throw new RequestError(403, '只读子工作体禁止写入事实或调用未授权工具。', reason);
    };

    const inspect_authorized_fact: WorkerReadOnlyToolkit['inspect_authorized_fact'] = async id => {
      signal.throwIfAborted();
      if (!allowedSet.has('inspect_authorized_fact')) rejectWrite('inspect_authorized_fact', 'tool_not_allowed');
      if (!scopeSet.has(id)) {
        throw new RequestError(403, '事实不在子工作体最小权限范围内。', 'scope_fact_denied');
      }
      return runBoundedSnapshot(async tx => {
        const blocked = await backgroundBlock(tx, now());
        if (blocked) throw new RequestError(409, '后台整理已暂停。', blocked);
        const held = await readActiveMemoryHoldTargets(tx);
        if (held.has(id)) throw new RequestError(403, '该事实已暂缓，不可读取。', 'memory_held');
        const { read } = await openModelRead(tx, RESEARCH_PURPOSE, maySend, undefined, held);
        const fact = await read.fact(id, { mode: 'following' });
        const ref: WorkerFactRefWitness = {
          id: fact.ref.id,
          rev: fact.ref.rev,
          epoch: fact.accessEpoch,
          type: fact.type,
        };
        observedWitnesses.set(`${ref.id}:${ref.rev}:${ref.epoch}`, ref);
        return { ref, value: fact.value };
      }, signal);
    };

    const query_graph: WorkerReadOnlyToolkit['query_graph'] = async (anchors, options) => {
      signal.throwIfAborted();
      if (!allowedSet.has('query_graph')) rejectWrite('query_graph', 'tool_not_allowed');
      if (!anchors.length || anchors.some(id => !scopeSet.has(id))) {
        throw new RequestError(403, '图谱查询锚点超出最小权限范围。', 'scope_fact_denied');
      }
      return runBoundedSnapshot(async tx => {
        const blocked = await backgroundBlock(tx, now());
        if (blocked) throw new RequestError(409, '后台整理已暂停。', blocked);
        const held = await readActiveMemoryHoldTargets(tx);
        const edges = await readEdgeDirectory(tx, {
          anchors,
          direction: options?.direction ?? 'both',
          ...(options?.relations ? { relations: options.relations } : {}),
          purpose: RESEARCH_PURPOSE,
          limit: Math.min(32, Math.max(1, options?.limit ?? 16)),
        });
        const results: WorkerGraphEdgeResult[] = [];
        for (const row of edges) {
          if (held.has(row.id)) continue;
          const data = row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : null;
          const fromObj = data?.from as { sourceUse?: { id?: string } } | undefined;
          const toObj = data?.to as { sourceUse?: { id?: string } } | undefined;
          const fromId = fromObj?.sourceUse?.id as FactId | undefined;
          const toId = toObj?.sourceUse?.id as FactId | undefined;
          const relation = typeof data?.kind === 'string' ? data.kind : '';
          if (!fromId || !toId || !relation) continue;
          if (!scopeSet.has(fromId) || !scopeSet.has(toId) || held.has(fromId) || held.has(toId)) continue;
          const edgeRef: WorkerFactRefWitness = {
            id: row.id,
            rev: row.currentRev,
            epoch: row.accessEpoch,
            type: row.type,
          };
          results.push({ edge: edgeRef, fromId, toId, relation });
        }
        return results;
      }, signal);
    };

    const run_sandbox: WorkerReadOnlyToolkit['run_sandbox'] = async request => {
      signal.throwIfAborted();
      if (!allowedSet.has('run_sandbox')) rejectWrite('run_sandbox', 'tool_not_allowed');
      return sandbox({ ...request, signal });
    };

    const invokeTool: WorkerReadOnlyToolkit['invokeTool'] = async (toolName, args) => {
      signal.throwIfAborted();
      if (!isAllowedTool(toolName)) rejectWrite(toolName, 'readonly_write_denied');
      if (!allowedSet.has(toolName)) rejectWrite(toolName, 'tool_not_allowed');
      if (toolName === 'inspect_authorized_fact') {
        const id = (args as { id?: FactId } | null)?.id;
        if (!id) throw new RequestError(400, '缺少事实标识。', 'invalid_args');
        return inspect_authorized_fact(id);
      }
      if (toolName === 'query_graph') {
        const q = args as {
          anchors?: readonly FactId[];
          direction?: 'out' | 'in' | 'both';
          relations?: readonly string[];
          limit?: number;
        } | null;
        return query_graph(q?.anchors ?? [], q ?? undefined);
      }
      return run_sandbox(args as CodeSandboxRunRequest);
    };

    return {
      inspect_authorized_fact,
      query_graph,
      run_sandbox,
      invokeTool,
      attemptWrite: commandType => rejectWrite(commandType, 'readonly_write_denied'),
    };
  }

  function launchWorker(
    spec: ValidatedWorkerSpec,
    scopeBaseline: ReadonlyMap<string, Readonly<{ rev: number; epoch: Tick }>>,
    unheldAtStart: ReadonlySet<string>,
  ): WorkerInFlightSnapshot {
    const controller = new AbortController();
    const signal = AbortSignal.any([treeController.signal, controller.signal]);
    const startedAtMs = now();
    const violations: WorkerWriteViolation[] = [];
    const observedWitnesses = new Map<string, WorkerFactRefWitness>();
    let modelCalls = 0;

    const budget: WorkerBudgetHandle = {
      reservedMicros: spec.budget_micros,
      maxModelCalls: spec.max_model_calls,
      spentMicros: () => ledger.spentOf(spec.workerId),
      remainingMicros: () => spec.budget_micros - ledger.spentOf(spec.workerId),
      modelCallsUsed: () => modelCalls,
      chargeModelCall(costMicros: number) {
        signal.throwIfAborted();
        if (modelCalls >= spec.max_model_calls) {
          throw new RequestError(409, '子工作体模型调用次数超限。', 'model_call_limit_exceeded');
        }
        ledger.charge(spec.workerId, costMicros);
        modelCalls += 1;
      },
      beginPaidCall(estimatedMicros: number) {
        signal.throwIfAborted();
        if (modelCalls >= spec.max_model_calls) {
          throw new RequestError(409, '子工作体模型调用次数超限。', 'model_call_limit_exceeded');
        }
        ledger.beginUnsettled(spec.workerId, estimatedMicros);
        modelCalls += 1;
        let finished = false;
        return {
          commit(actualMicros: number) {
            if (finished) return;
            finished = true;
            ledger.commitUnsettled(spec.workerId, estimatedMicros, actualMicros);
          },
          abortUnsettled() {
            if (finished) return;
            finished = true;
            // Conservative settlement: leave unsettledMicros until worker settles.
          },
        };
      },
    };

    const ctx: WorkerExecutionContext = {
      workerId: spec.workerId,
      trackId: spec.trackId,
      rootBasis: spec.rootBasis,
      pool: spec.pool,
      goal: spec.goal,
      contextMode: spec.context_mode,
      ...(spec.context_mode === 'shared_brief' && spec.shared_brief !== undefined
        ? { sharedBrief: spec.shared_brief }
        : {}),
      ...(spec.context_mode === 'shared_brief' && spec.upstream_conclusions !== undefined
        ? { upstreamConclusions: spec.upstream_conclusions }
        : {}),
      scopeFactIds: spec.scope_fact_ids,
      allowedTools: spec.allowed_tools,
      signal,
      budget,
      tools: createToolkit(spec, signal, violations, observedWitnesses),
    };

    let entry!: RunningWorkerEntry;
    const finalize = (
      status: StructuredWorkerReport['status'],
      output: Partial<WorkerExecutionOutput>,
      verified: readonly WorkerFactRefWitness[],
      rejected: readonly FactId[],
      cancelReason?: string,
    ): StructuredWorkerReport => {
      if (entry.settled) return settledReports.get(spec.workerId)!;
      entry.settled = true;
      const settled = ledger.settle(spec.workerId);
      const abortRef = entry.cancelStartedAt ?? treeAbortStartedAt;
      const abortLatencyMs = (status === 'cancelled' || status === 'auth_aborted') && abortRef !== undefined
        ? Math.max(0, Math.round(performance.now() - abortRef))
        : undefined;
      const verifiedProgress = status === 'completed'
        && Boolean(output.progressVerified ?? (verified.length > 0 || (output.findings?.length ?? 0) > 0))
        && (verified.length > 0 || (output.findings?.some(f => f.sandboxPassed === true) ?? false));
      const report: StructuredWorkerReport = {
        workerId: spec.workerId,
        trackId: spec.trackId,
        rootBasis: spec.rootBasis,
        pool: spec.pool,
        context_mode: spec.context_mode,
        status,
        summary: (output.summary ?? cancelReason ?? status).slice(0, 600),
        ...(output.verdict ? { verdict: output.verdict } : {}),
        progressVerified: verifiedProgress,
        witnesses: verified,
        rejectedWitnessIds: rejected,
        findings: output.findings ?? [],
        reservedMicros: settled.reservedMicros,
        spentMicros: settled.spentMicros,
        releasedMicros: settled.releasedMicros,
        modelCallsUsed: modelCalls,
        writeViolations: [...violations],
        ...(cancelReason ? { cancelReason } : {}),
        startedAtMs,
        finishedAtMs: now(),
        ...(abortLatencyMs !== undefined ? { abortLatencyMs } : {}),
      };
      inFlight.delete(spec.workerId);
      settledReports.set(spec.workerId, report);
      stopBarrierIfIdle();
      deps.onWorkerSettled?.(report);
      notifyWaiters();
      return report;
    };

    const runPromise = (async (): Promise<StructuredWorkerReport> => {
      const abortRace = new Promise<never>((_, reject) => {
        const onAbort = () => reject(signal.reason ?? new RequestError(409, '子工作体已取消。', 'cancelled'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
      // Prevent unhandled rejection when the worker finishes before abortRace rejects.
      abortRace.catch(() => undefined);
      const execPromise = Promise.resolve().then(() => deps.executor(ctx));
      execPromise.catch(() => undefined);
      try {
        const output = await Promise.race([execPromise, abortRace]);
        if (signal.aborted) {
          const reason = entry.cancelReason ?? treeAbortReasonValue ?? 'cancelled';
          const status = treeController.signal.aborted ? 'auth_aborted' : 'cancelled';
          return finalize(status, {}, [], [], reason);
        }
        const claimed = output.witnesses?.length ? output.witnesses : [...observedWitnesses.values()];
        const closure = await runBoundedSnapshot(
          tx => verifyWitnessClosure(tx, spec.scope_fact_ids, claimed, maySend),
        );
        return finalize('completed', output, closure.verified, closure.rejected);
      } catch (error) {
        const code = error instanceof RequestError ? error.responseCode : undefined;
        if (signal.aborted) {
          const reason = entry.cancelReason ?? treeAbortReasonValue ?? code ?? 'cancelled';
          const status = treeController.signal.aborted ? 'auth_aborted' : 'cancelled';
          return finalize(status, {}, [], [], reason);
        }
        if (code === 'budget_exceeded' || code === 'unpriced_model_call' || code === 'model_call_limit_exceeded') {
          return finalize('budget_exceeded', { summary: code }, [], [], code);
        }
        const message = error instanceof Error ? error.message : String(error);
        return finalize('failed', { summary: message }, [], [], code ?? 'worker_failed');
      }
    })();

    entry = {
      spec,
      controller,
      startedAtMs,
      scopeBaseline,
      unheldAtStart,
      promise: runPromise,
      settled: false,
    };
    inFlight.set(spec.workerId, entry);
    ensureBarrierPolling();
    return {
      workerId: spec.workerId,
      trackId: spec.trackId,
      rootBasis: spec.rootBasis,
      pool: spec.pool,
      context_mode: spec.context_mode,
      reservedMicros: spec.budget_micros,
      spentMicros: 0,
      startedAtMs,
      scopeFactIds: spec.scope_fact_ids,
    };
  }

  async function dispatch_workers(
    specs: readonly WorkerDispatchSpec[],
    options?: Readonly<{ waitingTrackIds?: ReadonlySet<string>; exploratoryEnabled?: boolean }>,
  ): Promise<WorkerDispatchOutcome> {
    if (treeController.signal.aborted) {
      return {
        admitted: [],
        deferred: [],
        rejected: specs.map(s => ({
          workerId: s.workerId ?? 'unknown',
          trackId: s.trackId,
          reason: treeAbortReasonValue ?? 'tree_aborted',
        })),
      };
    }
    if (!parentReserved && deps.reserveParentSpend && deps.parentBudgetMicros > 0) {
      await deps.reserveParentSpend(deps.parentBudgetMicros, Boolean(deps.localZeroCost));
      parentReserved = true;
    }
    const valid: ValidatedWorkerSpec[] = [];
    const rejected: { readonly workerId: string; readonly trackId: string; readonly reason: string }[] = [];
    for (const raw of specs) {
      const checked = validateWorkerSpec(raw);
      if (!checked.ok) {
        rejected.push({ workerId: raw.workerId ?? 'invalid', trackId: raw.trackId ?? '', reason: checked.reason });
        continue;
      }
      if (inFlight.has(checked.spec.workerId) || settledReports.has(checked.spec.workerId)) {
        rejected.push({
          workerId: checked.spec.workerId,
          trackId: checked.spec.trackId,
          reason: 'duplicate_worker_id',
        });
        continue;
      }
      valid.push(checked.spec);
    }
    const activeSnapshots = [...inFlight.values()].map(e => ({ pool: e.spec.pool, rootBasis: e.spec.rootBasis }));
    const { admitted: slotted, deferred: poolDeferred } = admitThreePoolBatch(valid, activeSnapshots, {
      maxConcurrency,
      maxPerRootBasis,
      poolFloors,
      exploratoryEnabled: options?.exploratoryEnabled ?? deps.exploratoryEnabled ?? true,
      ...(options?.waitingTrackIds ? { waitingTrackIds: options.waitingTrackIds } : {}),
    });
    const deferred = poolDeferred.map(({ spec, reason }) => ({
      workerId: spec.workerId,
      trackId: spec.trackId,
      pool: spec.pool,
      reason,
    }));
    if (!slotted.length) return { admitted: [], deferred, rejected };

    const allScopeIds = [...new Set(slotted.flatMap(s => s.scope_fact_ids))];
    const precheck = await runBoundedSnapshot(async tx => {
      const blocked = await backgroundBlock(tx, now());
      if (blocked) return { blocked } as const;
      const authTick = await readAuthChangedTick(tx);
      const held = await readActiveMemoryHoldTargets(tx);
      const liveRows = await listLiveFactRows(tx, { ids: allScopeIds, purpose: RESEARCH_PURPOSE });
      const liveMap = new Map(liveRows.map(r => [r.id as string, { rev: r.currentRev, epoch: r.accessEpoch }]));
      return { blocked: undefined, authTick, held, liveMap } as const;
    });
    if (precheck.blocked) {
      triggerTreeAbort(precheck.blocked);
      return {
        admitted: [],
        deferred,
        rejected: [
          ...rejected,
          ...slotted.map(s => ({ workerId: s.workerId, trackId: s.trackId, reason: precheck.blocked })),
        ],
      };
    }
    if (baselineAuthTick === null) baselineAuthTick = precheck.authTick;

    const admitted: WorkerInFlightSnapshot[] = [];
    for (const spec of slotted) {
      try {
        ledger.reserve(spec.workerId, spec.budget_micros);
      } catch (error) {
        const reason = error instanceof RequestError ? (error.responseCode ?? 'budget_exceeded') : 'budget_exceeded';
        rejected.push({ workerId: spec.workerId, trackId: spec.trackId, reason });
        continue;
      }
      const scopeBaseline = new Map<string, Readonly<{ rev: number; epoch: Tick }>>();
      const unheldAtStart = new Set<string>();
      for (const id of spec.scope_fact_ids) {
        if (!precheck.held.has(id)) unheldAtStart.add(id);
        const live = precheck.liveMap.get(id);
        if (live) scopeBaseline.set(id, live);
      }
      admitted.push(launchWorker(spec, scopeBaseline, unheldAtStart));
    }
    return { admitted, deferred, rejected };
  }

  async function inspect_worker_reports(
    workerIds?: readonly string[],
    options?: Readonly<{ drain?: boolean }>,
  ): Promise<readonly StructuredWorkerReport[]> {
    const ids = workerIds
      ? workerIds.filter(id => settledReports.has(id))
      : [...settledReports.keys()];
    if (!ids.length) return [];
    const refreshed: StructuredWorkerReport[] = [];
    await runBoundedSnapshot(async tx => {
      for (const id of ids) {
        const report = settledReports.get(id);
        if (!report) continue;
        if (report.status === 'completed' && report.witnesses.length > 0) {
          const scope = report.witnesses.map(w => w.id);
          const closure = await verifyWitnessClosure(tx, scope, report.witnesses, maySend);
          const mergedRejected = [...new Set([...report.rejectedWitnessIds, ...closure.rejected])];
          const progressVerified = report.progressVerified
            && (closure.verified.length > 0 || report.findings.some(f => f.sandboxPassed === true));
          refreshed.push({
            ...report,
            witnesses: closure.verified,
            rejectedWitnessIds: mergedRejected,
            progressVerified,
          });
        } else {
          refreshed.push(report);
        }
        if (options?.drain) settledReports.delete(id);
      }
    });
    return refreshed;
  }

  async function cancel_workers(
    workerIds: readonly string[],
    reason: string,
  ): Promise<readonly WorkerCancelReceipt[]> {
    const receipts: WorkerCancelReceipt[] = [];
    const cancelReason = reason.trim() || 'cancelled';
    const pending: Promise<void>[] = [];
    for (const id of workerIds) {
      const entry = inFlight.get(id);
      if (!entry) {
        const done = settledReports.get(id);
        receipts.push({
          workerId: id,
          cancelled: false,
          reason: done ? 'already_settled' : 'not_found',
          spentMicros: done?.spentMicros ?? 0,
          releasedMicros: done?.releasedMicros ?? 0,
        });
        continue;
      }
      entry.cancelReason = cancelReason;
      entry.cancelStartedAt = performance.now();
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new RequestError(409, '子工作体已止损取消。', cancelReason));
      }
      pending.push(
        entry.promise.then(report => {
          receipts.push({
            workerId: id,
            cancelled: true,
            reason: cancelReason,
            spentMicros: report.spentMicros,
            releasedMicros: report.releasedMicros,
            ...(report.abortLatencyMs !== undefined ? { abortLatencyMs: report.abortLatencyMs } : {}),
          });
        }),
      );
    }
    await Promise.all(pending);
    return receipts;
  }

  async function abortTree(reason: string): Promise<readonly WorkerCancelReceipt[]> {
    const ids = [...inFlight.keys()];
    triggerTreeAbort(reason);
    const results = await Promise.all(
      ids.map(async id => {
        const entry = inFlight.get(id);
        const report = entry ? await entry.promise : settledReports.get(id);
        return {
          workerId: id,
          cancelled: Boolean(report && (report.status === 'auth_aborted' || report.status === 'cancelled')),
          reason,
          spentMicros: report?.spentMicros ?? 0,
          releasedMicros: report?.releasedMicros ?? 0,
          ...(report?.abortLatencyMs !== undefined ? { abortLatencyMs: report.abortLatencyMs } : {}),
        };
      }),
    );
    stopBarrierIfIdle();
    return results;
  }

  function inFlightSnapshots(): readonly WorkerInFlightSnapshot[] {
    return [...inFlight.values()].map(entry => ({
      workerId: entry.spec.workerId,
      trackId: entry.spec.trackId,
      rootBasis: entry.spec.rootBasis,
      pool: entry.spec.pool,
      context_mode: entry.spec.context_mode,
      reservedMicros: entry.spec.budget_micros,
      spentMicros: ledger.spentOf(entry.spec.workerId),
      startedAtMs: entry.startedAtMs,
      scopeFactIds: entry.spec.scope_fact_ids,
    }));
  }

  function waitForAnySettled(timeoutMs = 5_000): Promise<boolean> {
    if (settledReports.size > 0) return Promise.resolve(true);
    if (inFlight.size === 0) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      settledWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  async function waitForAllSettled(timeoutMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (inFlight.size > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const pending = [...inFlight.values()].map(entry => entry.promise);
      const timer = new Promise<boolean>(resolve => setTimeout(() => resolve(false), remaining));
      const ok = await Promise.race([Promise.all(pending).then(() => true), timer]);
      if (!ok) return false;
    }
    return true;
  }

  async function dispose(): Promise<void> {
    if (barrierTimer) {
      clearInterval(barrierTimer);
      barrierTimer = undefined;
    }
    if (inFlight.size > 0) await abortTree('runtime_disposed');
    preemptRegistration?.dispose();
  }

  return {
    dispatch_workers,
    inspect_worker_reports,
    cancel_workers,
    abortTree,
    inFlight: inFlightSnapshots,
    budgetSnapshot: ledger.snapshot,
    treeSignal: treeController.signal,
    treeAbortReason: () => treeAbortReasonValue,
    waitForAnySettled,
    waitForAllSettled,
    dispose,
  };
}

export type WorkerPrimitivesRuntime = ReturnType<typeof openWorkerPrimitivesRuntime>;
