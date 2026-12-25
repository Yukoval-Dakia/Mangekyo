import {
  deletionWatermark,
  listLiveFactRows,
  listTombstonedIds,
  proveAuthDisjoint,
  readActiveMemoryHoldTargets,
  readAuthChangedTick,
  readEdgeDirectory,
  type Db,
  type ExternalSourceRecipient,
  type FactId,
  type FactSnapshot,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel/host-api';
import type {
  CodeSandboxRunRequest,
  ResolvedCodeSandboxRunner,
} from '@mangekyo/executor-code-sandbox';
import { PREEMPTED_REASON, type LanePreemptionController } from '@mangekyo/temporal';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { RequestError, studioHost } from '../core/identity.ts';
import {
  DEFAULT_BARRIER_POLL_MS,
  DEFAULT_BARRIER_SNAPSHOT_TIMEOUT_MS,
  DEFAULT_CANCEL_FORCE_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_PER_ROOT_BASIS,
  DEFAULT_MAX_TREE_SANDBOX_CALLS,
  DEFAULT_MAX_WORKER_SANDBOX_CALLS,
  DEFAULT_POOL_FLOORS,
  DEFAULT_SANDBOX_CALL_COST_MICROS,
  DEFAULT_WORKER_SNAPSHOT_TIMEOUT_MS,
  MAX_REPORT_FINDINGS,
  RESEARCH_PURPOSE,
  admitThreePoolBatch,
  createBoundedSnapshotGate,
  createTreeBudgetLedger,
  estimateModelCallMicros,
  isAllowedTool,
  isPlainRecord,
  isSafePositiveInt,
  resolveActualModelMicros,
  resolveAdmittedSandbox,
  sanitizeSandboxRequest,
  validateAdmissionConfig,
  validateWorkerSpec,
  type StructuredWorkerReport,
  type ValidatedWorkerSpec,
  type WorkerBudgetHandle,
  type WorkerCancelReceipt,
  type WorkerDispatchOutcome,
  type WorkerDispatchSpec,
  type WorkerExecutionContext,
  type WorkerExecutionOutput,
  type WorkerExecutor,
  type WorkerFactRefWitness,
  type WorkerGraphEdgeResult,
  type WorkerInFlightSnapshot,
  type WorkerModelRate,
  type WorkerModelRunner,
  type WorkerPoolFloors,
  type WorkerReadOnlyToolkit,
  type WorkerWriteViolation,
} from './worker-contracts.ts';
import {
  boundedBackgroundBlock,
  deepFreeze,
  discoverScopeClosureBaseline,
  extractEdgeEndpoints,
  openResearchModelRead,
  redactReportForCarePause,
  toWitnessRef,
  verifyWitnessClosure,
} from './worker-witness.ts';

export * from './worker-contracts.ts';
export * from './worker-witness.ts';

const BARRIER_TAPER_CHECK_INTERVAL_MS = 1_000;
const MAX_GRAPH_ANCHORS = 32;
const MAX_DISPATCH_BATCH_SIZE = 32;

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
  sandbox?: ResolvedCodeSandboxRunner | ((request: CodeSandboxRunRequest) => Promise<unknown>);
  sandboxEnv?: NodeJS.ProcessEnv;
  maxWorkerSandboxCalls?: number;
  maxTreeSandboxCalls?: number;
  sandboxCallCostMicros?: number;
  callModel?: WorkerModelRunner;
  modelRate?: WorkerModelRate;
  now?: () => number;
  barrierPollMs?: number;
  cancelForceTimeoutMs?: number;
  barrierSnapshotTimeoutMs?: number;
  workerSnapshotTimeoutMs?: number;
  reserveParentSpend?: (maximumMicros: number, local: boolean) => Promise<void>;
  localZeroCost?: boolean;
  onWorkerSettled?: (report: StructuredWorkerReport) => void;
}>;

type RunningWorkerEntry = {
  readonly spec: ValidatedWorkerSpec;
  readonly controller: AbortController;
  readonly startedAtMs: number;
  readonly baselineAuthTick: Tick;
  readonly baselineDeletionWatermark: string;
  readonly closureIds: Set<FactId>;
  readonly closureBaseline: Map<string, Readonly<{ rev: number; epoch: Tick }>>;
  readonly unheldAtStart: Set<string>;
  readonly promise: Promise<StructuredWorkerReport>;
  settled: boolean;
  cancelReason?: string;
  cancelStartedAt?: number;
};

export function openWorkerPrimitivesRuntime(deps: WorkerPrimitivesDeps) {
  const host = studioHost(deps.db);
  const now = deps.now ?? Date.now;
  const maySend: ExternalSourceRecipient = deps.maySend ?? (() => true);
  const admittedSandbox = resolveAdmittedSandbox(deps.sandbox, deps.sandboxEnv ?? process.env);
  const maxConcurrency = deps.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  const maxPerRootBasis = deps.maxPerRootBasis ?? DEFAULT_MAX_PER_ROOT_BASIS;
  const poolFloors: WorkerPoolFloors = { ...DEFAULT_POOL_FLOORS, ...deps.poolFloors };
  validateAdmissionConfig({ maxConcurrency, maxPerRootBasis, poolFloors });

  const maxWorkerSandboxCalls = deps.maxWorkerSandboxCalls ?? DEFAULT_MAX_WORKER_SANDBOX_CALLS;
  const maxTreeSandboxCalls = deps.maxTreeSandboxCalls ?? DEFAULT_MAX_TREE_SANDBOX_CALLS;
  const sandboxCallCostMicros = deps.sandboxCallCostMicros ?? DEFAULT_SANDBOX_CALL_COST_MICROS;
  if (
    !isSafePositiveInt(maxWorkerSandboxCalls)
    || !isSafePositiveInt(maxTreeSandboxCalls)
    || !isSafePositiveInt(sandboxCallCostMicros)
  ) {
    throw new RequestError(400, '沙箱调用上限或成本配置无效。', 'invalid_sandbox_config');
  }
  const barrierPollMs = deps.barrierPollMs ?? DEFAULT_BARRIER_POLL_MS;
  if (typeof barrierPollMs !== 'number' || !Number.isFinite(barrierPollMs) || barrierPollMs < 5) {
    throw new RequestError(400, 'barrierPollMs 配置无效。', 'invalid_concurrency_config');
  }
  const cancelForceTimeoutMs = deps.cancelForceTimeoutMs ?? DEFAULT_CANCEL_FORCE_TIMEOUT_MS;
  const barrierSnapshotTimeoutMs =
    deps.barrierSnapshotTimeoutMs ?? DEFAULT_BARRIER_SNAPSHOT_TIMEOUT_MS;
  const workerSnapshotTimeoutMs =
    deps.workerSnapshotTimeoutMs ?? DEFAULT_WORKER_SNAPSHOT_TIMEOUT_MS;
  if (
    !isSafePositiveInt(cancelForceTimeoutMs)
    || !isSafePositiveInt(barrierSnapshotTimeoutMs)
    || !isSafePositiveInt(workerSnapshotTimeoutMs)
  ) {
    throw new RequestError(400, '超时配置必须为正整数。', 'invalid_concurrency_config');
  }

  const ledger = createTreeBudgetLedger(deps.parentBudgetMicros, {
    localZeroCost: deps.localZeroCost === true,
  });
  const modelPricing = {
    localZeroCost: deps.localZeroCost === true,
    ...(deps.modelRate ? { modelRate: deps.modelRate } : {}),
  };
  const treeController = new AbortController();
  const inFlight = new Map<string, RunningWorkerEntry>();
  const settledReports = new Map<string, StructuredWorkerReport>();
  const settledWaiters: Array<() => void> = [];
  const workerSnapshotGate = createBoundedSnapshotGate();
  const barrierSnapshotGate = createBoundedSnapshotGate();

  let dispatchTail: Promise<void> = Promise.resolve();
  let parentReserved = false;
  let parentReservePromise: Promise<void> | undefined;
  let treeBaselineAuthTick: Tick | null = null;
  let lastTaperCheckAtMs = 0;
  let treeSandboxCallsUsed = 0;
  let treeAbortReasonValue: string | undefined;
  let treeAbortStartedAt: number | undefined;
  let barrierTimer: ReturnType<typeof setInterval> | undefined;
  let checkingBarrier = false;

  async function withDispatchLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = dispatchTail;
    let release!: () => void;
    dispatchTail = new Promise<void>(resolve => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async function ensureParentReserved(): Promise<void> {
    if (parentReserved || !deps.reserveParentSpend || deps.parentBudgetMicros <= 0) return;
    if (!parentReservePromise) {
      parentReservePromise = deps
        .reserveParentSpend(deps.parentBudgetMicros, Boolean(deps.localZeroCost))
        .then(() => {
          parentReserved = true;
        })
        .finally(() => {
          if (!parentReserved) parentReservePromise = undefined;
        });
    }
    await parentReservePromise;
  }

  async function runGatedSnapshot<T>(
    gate: ReturnType<typeof createBoundedSnapshotGate>,
    read: (tx: ReadTransaction) => Promise<T>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const unlock = await gate.acquire(signal);
    const snapshotPromise = host.snapshot(read).finally(unlock);
    snapshotPromise.catch(() => undefined);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const racePromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new RequestError(504, '快照读取超时。', 'snapshot_timeout'));
      }, timeoutMs);
      if (signal) {
        onAbort = () =>
          reject(signal.reason ?? new RequestError(409, '子工作体已取消。', 'cancelled'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    racePromise.catch(() => undefined);
    try {
      return await Promise.race([snapshotPromise, racePromise]);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  const runWorkerSnapshot = <T>(read: (tx: ReadTransaction) => Promise<T>, signal?: AbortSignal) =>
    runGatedSnapshot(workerSnapshotGate, read, workerSnapshotTimeoutMs, signal);

  const runBarrierSnapshot = <T>(read: (tx: ReadTransaction) => Promise<T>) =>
    runGatedSnapshot(
      barrierSnapshotGate,
      read,
      barrierSnapshotTimeoutMs,
      treeController.signal,
    );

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
    if (inFlight.size === 0) {
      treeBaselineAuthTick = null;
      lastTaperCheckAtMs = 0;
      if (barrierTimer) {
        clearInterval(barrierTimer);
        barrierTimer = undefined;
      }
    }
  };

  const syncLateSettlement = (
    workerId: string,
    receipt?: Readonly<{ reservedMicros: number; spentMicros: number; releasedMicros: number }>,
  ) => {
    if (!receipt) return;
    const existing = settledReports.get(workerId);
    if (!existing) return;
    settledReports.set(workerId, {
      ...existing,
      spentMicros: receipt.spentMicros,
      releasedMicros: receipt.releasedMicros,
    });
  };

  const runBarrierCheck = async () => {
    if (checkingBarrier || inFlight.size === 0 || treeController.signal.aborted) return;
    if (deps.preemption?.isInteractiveActive()) {
      triggerTreeAbort(PREEMPTED_REASON);
      return;
    }
    checkingBarrier = true;
    try {
      const entries = [...inFlight.values()];
      const allClosureIds = [...new Set(entries.flatMap(e => [...e.closureIds]))];
      const wallNow = now();
      const reason = await runBarrierSnapshot(async tx => {
        const currentTick = await readAuthChangedTick(tx);
        const authMoved = entries.some(e => e.baselineAuthTick !== currentTick);
        const checkTaper =
          lastTaperCheckAtMs === 0
          || wallNow - lastTaperCheckAtMs >= BARRIER_TAPER_CHECK_INTERVAL_MS
          || authMoved;
        const blocked = await boundedBackgroundBlock(tx, wallNow, checkTaper);
        if (checkTaper) lastTaperCheckAtMs = wallNow;
        if (blocked) return blocked;
        if (!allClosureIds.length) return undefined;

        const currentWatermark = await deletionWatermark(tx);
        for (const entry of entries) {
          if (currentWatermark !== entry.baselineDeletionWatermark) return 'auth_revoked';
        }
        const tombstoned = await listTombstonedIds(tx, 'fact', allClosureIds);
        if (tombstoned.size > 0) return 'auth_revoked';

        for (const entry of entries) {
          if (currentTick !== entry.baselineAuthTick) {
            const proof = await proveAuthDisjoint(
              tx,
              entry.baselineAuthTick,
              [...entry.closureIds],
            );
            if (!proof.disjoint) return 'auth_revoked';
          }
        }
        const held = await readActiveMemoryHoldTargets(tx);
        for (const entry of entries) {
          for (const id of entry.unheldAtStart) {
            if (held.has(id)) return 'memory_held';
          }
        }
        const liveRows = await listLiveFactRows(tx, {
          ids: allClosureIds,
          purpose: RESEARCH_PURPOSE,
        });
        const liveMap = new Map(liveRows.map(row => [row.id as string, row]));
        for (const entry of entries) {
          for (const [id, base] of entry.closureBaseline) {
            const cur = liveMap.get(id);
            if (!cur || cur.currentRev !== base.rev || cur.accessEpoch !== base.epoch) {
              return 'auth_revoked';
            }
          }
        }
        return undefined;
      });
      // The snapshot can outlive every worker it checked. Harvest revalidates settled reports separately.
      if (reason && entries.some(entry => !entry.settled)) triggerTreeAbort(reason);
    } catch {
      // Transient snapshot failure/timeout during barrier poll retries on next tick.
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

  function launchWorker(
    spec: ValidatedWorkerSpec,
    baselineAuthTick: Tick,
    baselineDeletionWatermark: string,
    closureIds: readonly FactId[],
    closureBaseline: ReadonlyMap<string, Readonly<{ rev: number; epoch: Tick }>>,
    unheldAtStart: ReadonlySet<string>,
  ): WorkerInFlightSnapshot {
    const controller = new AbortController();
    const signal = AbortSignal.any([treeController.signal, controller.signal]);
    const startedAtMs = now();
    const violations: WorkerWriteViolation[] = [];
    const observedWitnesses = new Map<string, WorkerFactRefWitness>();
    const activeToolPromises = new Set<Promise<unknown>>();
    let modelCalls = 0;
    let sandboxCalls = 0;

    const trackedClosureIds = new Set<FactId>(closureIds);
    const trackedBaseline = new Map(closureBaseline);
    const trackedUnheld = new Set(unheldAtStart);

    const trackObservedFact = (fact: FactSnapshot) => {
      const ref = toWitnessRef(fact);
      observedWitnesses.set(`${ref.id}:${ref.rev}:${ref.epoch}:${ref.type}`, ref);
      trackedClosureIds.add(ref.id);
      if (!trackedBaseline.has(ref.id)) {
        trackedBaseline.set(ref.id, { rev: ref.rev, epoch: ref.epoch });
      }
      trackedUnheld.add(ref.id);
    };

    const trackInFlightCall = <T>(promise: Promise<T>): Promise<T> => {
      const settled = promise.then(
        () => undefined,
        () => undefined,
      );
      activeToolPromises.add(settled);
      void settled.finally(() => activeToolPromises.delete(settled));
      return promise;
    };

    const scopeSet = new Set<string>(spec.scope_fact_ids);
    const allowedSet = new Set<string>(spec.allowed_tools);

    const rejectWrite = (tool: string, reason: WorkerWriteViolation['reason']): never => {
      violations.push({ tool, atMs: now(), reason });
      throw new RequestError(403, '只读子工作体禁止写入事实或调用未授权工具。', reason);
    };

    const inspect_authorized_fact: WorkerReadOnlyToolkit['inspect_authorized_fact'] = async id => {
      signal.throwIfAborted();
      if (!allowedSet.has('inspect_authorized_fact')) {
        rejectWrite('inspect_authorized_fact', 'tool_not_allowed');
      }
      if (!scopeSet.has(id)) {
        throw new RequestError(403, '事实不在子工作体最小权限范围内。', 'scope_fact_denied');
      }
      return runWorkerSnapshot(async tx => {
        const blocked = await boundedBackgroundBlock(tx, now(), true);
        if (blocked) throw new RequestError(409, '后台整理已暂停。', blocked);
        const held = await readActiveMemoryHoldTargets(tx);
        if (held.has(id)) throw new RequestError(403, '该事实已暂缓，不可读取。', 'memory_held');
        const { read } = await openResearchModelRead(tx, maySend, held);
        const fact = await read.fact(id, { mode: 'following' });
        trackObservedFact(fact);
        return { ref: toWitnessRef(fact), value: fact.value };
      }, signal);
    };

    const query_graph: WorkerReadOnlyToolkit['query_graph'] = async (anchors, options) => {
      signal.throwIfAborted();
      if (!allowedSet.has('query_graph')) rejectWrite('query_graph', 'tool_not_allowed');
      if (
        !Array.isArray(anchors)
        || anchors.length === 0
        || anchors.length > MAX_GRAPH_ANCHORS
        || anchors.some(id => typeof id !== 'string' || !scopeSet.has(id))
      ) {
        throw new RequestError(403, '图谱查询锚点超出最小权限范围。', 'scope_fact_denied');
      }
      return runWorkerSnapshot(async tx => {
        const blocked = await boundedBackgroundBlock(tx, now(), true);
        if (blocked) throw new RequestError(409, '后台整理已暂停。', blocked);
        const held = await readActiveMemoryHoldTargets(tx);
        const { read } = await openResearchModelRead(tx, maySend, held);
        for (const anchorId of anchors) {
          if (held.has(anchorId)) {
            throw new RequestError(403, '图谱锚点已暂缓，不可读取。', 'memory_held');
          }
          trackObservedFact(await read.fact(anchorId, { mode: 'following' }));
        }
        const limit = Math.min(32, Math.max(1, Math.floor(options?.limit ?? 16)));
        const edges = await readEdgeDirectory(tx, {
          anchors,
          direction: options?.direction ?? 'both',
          ...(options?.relations ? { relations: options.relations } : {}),
          purpose: RESEARCH_PURPOSE,
          limit,
        });
        const results: WorkerGraphEdgeResult[] = [];
        for (const row of edges) {
          if (!scopeSet.has(row.id) || held.has(row.id)) continue;
          let edgeFact: FactSnapshot;
          try {
            edgeFact = await read.fact(row.id, { mode: 'following' });
          } catch {
            continue;
          }
          const { fromId, toId, relation } = extractEdgeEndpoints(edgeFact.value);
          if (!fromId || !toId || !relation) continue;
          if (!scopeSet.has(fromId) || !scopeSet.has(toId)) continue;
          if (held.has(fromId) || held.has(toId)) continue;
          let fromFact: FactSnapshot;
          let toFact: FactSnapshot;
          try {
            fromFact = await read.fact(fromId, { mode: 'following' });
            toFact = await read.fact(toId, { mode: 'following' });
          } catch {
            continue;
          }
          trackObservedFact(edgeFact);
          trackObservedFact(fromFact);
          trackObservedFact(toFact);
          results.push({
            edge: toWitnessRef(edgeFact),
            fromId: fromFact.ref.id,
            toId: toFact.ref.id,
            relation,
          });
        }
        return results;
      }, signal);
    };

    const run_sandbox: WorkerReadOnlyToolkit['run_sandbox'] = async request => {
      signal.throwIfAborted();
      if (!allowedSet.has('run_sandbox')) rejectWrite('run_sandbox', 'tool_not_allowed');
      if (!admittedSandbox) {
        throw new RequestError(403, '代码沙箱未通过安全准入，拒绝执行。', 'sandbox_unavailable');
      }
      const sanitized = sanitizeSandboxRequest(request, signal);
      if (sandboxCalls >= maxWorkerSandboxCalls) {
        throw new RequestError(409, '子工作体沙箱调用次数超限。', 'sandbox_call_limit_exceeded');
      }
      if (treeSandboxCallsUsed >= maxTreeSandboxCalls) {
        throw new RequestError(409, '整树沙箱调用次数超限。', 'tree_sandbox_limit_exceeded');
      }
      ledger.beginUnsettled(spec.workerId, sandboxCallCostMicros);
      sandboxCalls += 1;
      treeSandboxCallsUsed += 1;
      let settledCall = false;
      const runPromise = Promise.resolve()
        .then(() => admittedSandbox.run(sanitized))
        .then(output => {
          if (!settledCall) {
            settledCall = true;
            const rec = ledger.commitUnsettled(
              spec.workerId,
              sandboxCallCostMicros,
              sandboxCallCostMicros,
            );
            syncLateSettlement(spec.workerId, rec);
          }
          return output;
        })
        .catch(error => {
          if (!settledCall) {
            settledCall = true;
            ledger.abortUnsettledCall(spec.workerId, sandboxCallCostMicros);
            syncLateSettlement(
              spec.workerId,
              entry?.settled ? ledger.settle(spec.workerId) : undefined,
            );
          }
          throw error;
        });
      return trackInFlightCall(runPromise);
    };

    const callModel: WorkerExecutionContext['callModel'] = async request => {
      signal.throwIfAborted();
      if (!deps.callModel) {
        throw new RequestError(403, '未配置受管模型调用入口。', 'model_unavailable');
      }
      if (!isPlainRecord(request) || typeof request.prompt !== 'string' || !request.prompt.trim()) {
        throw new RequestError(400, '模型调用请求无效。', 'invalid_model_request');
      }
      if (modelCalls >= spec.max_model_calls) {
        throw new RequestError(409, '子工作体模型调用次数超限。', 'model_call_limit_exceeded');
      }
      const { estimatedMicros, localZeroCostReceipt } = estimateModelCallMicros(request, modelPricing);
      ledger.beginUnsettled(spec.workerId, estimatedMicros, { localZeroCostReceipt });
      modelCalls += 1;
      let settledCall = false;
      const runner = deps.callModel;
      const callPromise = Promise.resolve()
        .then(() => runner(request, signal))
        .then(receipt => {
          const actual = resolveActualModelMicros(receipt, modelPricing);
          if (!settledCall) {
            settledCall = true;
            const rec = ledger.commitUnsettled(
              spec.workerId,
              estimatedMicros,
              actual.actualMicros,
              { localZeroCostReceipt: actual.localZeroCostReceipt },
            );
            syncLateSettlement(spec.workerId, rec);
          }
          return receipt.output;
        })
        .catch(error => {
          if (!settledCall) {
            settledCall = true;
            ledger.abortUnsettledCall(spec.workerId, estimatedMicros);
            syncLateSettlement(
              spec.workerId,
              entry?.settled ? ledger.settle(spec.workerId) : undefined,
            );
          }
          throw error;
        });
      return trackInFlightCall(callPromise);
    };

    const invokeTool: WorkerReadOnlyToolkit['invokeTool'] = async (toolName, args) => {
      signal.throwIfAborted();
      if (typeof toolName !== 'string' || !isAllowedTool(toolName)) {
        rejectWrite(String(toolName), 'readonly_write_denied');
      }
      if (!allowedSet.has(toolName)) rejectWrite(toolName, 'tool_not_allowed');
      if (toolName === 'inspect_authorized_fact') {
        const id = isPlainRecord(args) && typeof args.id === 'string' ? (args.id as FactId) : undefined;
        if (!id) throw new RequestError(400, '缺少事实标识。', 'invalid_args');
        return inspect_authorized_fact(id);
      }
      if (toolName === 'query_graph') {
        const q = isPlainRecord(args) ? args : {};
        return query_graph(
          Array.isArray(q.anchors) ? (q.anchors as readonly FactId[]) : [],
          q as Parameters<WorkerReadOnlyToolkit['query_graph']>[1],
        );
      }
      return run_sandbox(args as Parameters<WorkerReadOnlyToolkit['run_sandbox']>[0]);
    };

    const budget: WorkerBudgetHandle = {
      reservedMicros: spec.budget_micros,
      maxModelCalls: spec.max_model_calls,
      spentMicros: () => ledger.spentOf(spec.workerId),
      remainingMicros: () => Math.max(0, spec.budget_micros - ledger.spentOf(spec.workerId)),
      modelCallsUsed: () => modelCalls,
      sandboxCallsUsed: () => sandboxCalls,
      chargeModelCall(costMicros: number) {
        signal.throwIfAborted();
        if (modelCalls >= spec.max_model_calls) {
          throw new RequestError(409, '子工作体模型调用次数超限。', 'model_call_limit_exceeded');
        }
        ledger.charge(spec.workerId, costMicros, { localZeroCostReceipt: false });
        modelCalls += 1;
      },
      beginPaidCall(estimatedMicros: number) {
        signal.throwIfAborted();
        if (modelCalls >= spec.max_model_calls) {
          throw new RequestError(409, '子工作体模型调用次数超限。', 'model_call_limit_exceeded');
        }
        ledger.beginUnsettled(spec.workerId, estimatedMicros, { localZeroCostReceipt: false });
        modelCalls += 1;
        let finished = false;
        return {
          commit(actualMicros: number) {
            if (finished) return;
            finished = true;
            const rec = ledger.commitUnsettled(spec.workerId, estimatedMicros, actualMicros, {
              localZeroCostReceipt: false,
            });
            syncLateSettlement(spec.workerId, rec);
          },
          abortUnsettled() {
            if (finished) return;
            finished = true;
            ledger.abortUnsettledCall(spec.workerId, estimatedMicros);
            if (entry?.settled) syncLateSettlement(spec.workerId, ledger.settle(spec.workerId));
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
      tools: {
        inspect_authorized_fact,
        query_graph,
        run_sandbox,
        invokeTool,
        attemptWrite: commandType => rejectWrite(commandType, 'readonly_write_denied'),
      },
      callModel,
    };

    let entry!: RunningWorkerEntry;
    const finalize = (
      status: StructuredWorkerReport['status'],
      output: Partial<WorkerExecutionOutput>,
      verified: readonly WorkerFactRefWitness[],
      rejected: readonly FactId[],
      verifiedClosureIds: readonly FactId[],
      wm: string | undefined,
      cancelReason?: string,
      stillRunning = false,
      revokedReason?: string,
    ): StructuredWorkerReport => {
      if (entry.settled) return settledReports.get(spec.workerId)!;
      entry.settled = true;
      const settled = ledger.settle(spec.workerId, { stillRunning });
      const abortRef = entry.cancelStartedAt ?? treeAbortStartedAt;
      const abortLatencyMs =
        (status === 'cancelled' || status === 'auth_aborted') && abortRef !== undefined
          ? Math.max(0, Math.round(performance.now() - abortRef))
          : undefined;
      const witnessRevoked = status === 'completed' && revokedReason !== undefined;
      const boundedFindings = witnessRevoked
        ? []
        : (output.findings ?? []).slice(0, MAX_REPORT_FINDINGS);
      const verifiedProgress =
        status === 'completed'
        && !witnessRevoked
        && rejected.length === 0
        && Boolean(output.progressVerified ?? (verified.length > 0 || boundedFindings.length > 0))
        && (verified.length > 0 || boundedFindings.some(f => f.sandboxPassed === true));
      const report: StructuredWorkerReport = {
        workerId: spec.workerId,
        trackId: spec.trackId,
        rootBasis: spec.rootBasis,
        pool: spec.pool,
        context_mode: spec.context_mode,
        scopeFactIds: [...spec.scope_fact_ids],
        verifiedClosureIds: [...verifiedClosureIds],
        ...(wm !== undefined ? { deletionWatermark: wm } : {}),
        status,
        summary: witnessRevoked
          ? revokedReason
          : (output.summary ?? cancelReason ?? status).slice(0, 600),
        ...(output.verdict ? { verdict: output.verdict } : {}),
        progressVerified: verifiedProgress,
        witnesses: verified,
        rejectedWitnessIds: rejected,
        findings: status === 'completed' ? boundedFindings : [],
        reservedMicros: settled.reservedMicros,
        spentMicros: settled.spentMicros,
        releasedMicros: settled.releasedMicros,
        modelCallsUsed: modelCalls,
        sandboxCallsUsed: sandboxCalls,
        writeViolations: [...violations],
        ...(cancelReason ? { cancelReason } : {}),
        startedAtMs,
        finishedAtMs: now(),
        ...(abortLatencyMs !== undefined ? { abortLatencyMs } : {}),
      };
      inFlight.delete(spec.workerId);
      settledReports.set(spec.workerId, report);
      stopBarrierIfIdle();
      deps.onWorkerSettled?.(deepFreeze(report));
      notifyWaiters();
      return report;
    };

    const runPromise = (async (): Promise<StructuredWorkerReport> => {
      let execFinished = false;
      const execPromise = Promise.resolve()
        .then(() => deps.executor(ctx))
        .finally(() => {
          execFinished = true;
        });
      execPromise.catch(() => undefined);

      const waitAllToolsSettled = () =>
        activeToolPromises.size > 0
          ? Promise.all([...activeToolPromises]).then(() => undefined)
          : Promise.resolve();

      const fullStopPromise = execPromise.then(
        async value => {
          await waitAllToolsSettled();
          return { ok: true as const, value };
        },
        async error => {
          await waitAllToolsSettled();
          return { ok: false as const, error };
        },
      );

      let forceTimer: ReturnType<typeof setTimeout> | undefined;
      let onAbortStartGrace: (() => void) | undefined;
      const forceDeadline = new Promise<{ readonly ok: 'force_timeout' }>(resolve => {
        onAbortStartGrace = () => {
          if (forceTimer || execFinished) return;
          forceTimer = setTimeout(() => resolve({ ok: 'force_timeout' }), cancelForceTimeoutMs);
        };
        if (signal.aborted) onAbortStartGrace();
        else signal.addEventListener('abort', onAbortStartGrace, { once: true });
      });

      const outcome = await Promise.race([fullStopPromise, forceDeadline]);
      if (forceTimer) clearTimeout(forceTimer);
      if (onAbortStartGrace) signal.removeEventListener('abort', onAbortStartGrace);

      if (outcome.ok === 'force_timeout') {
        const reason = entry.cancelReason ?? treeAbortReasonValue ?? 'cancelled';
        const status = treeController.signal.aborted ? 'auth_aborted' : 'cancelled';
        const report = finalize(status, {}, [], [], [], undefined, reason, true);
        void fullStopPromise.finally(() => {
          syncLateSettlement(spec.workerId, ledger.releaseForceHold(spec.workerId));
        });
        return report;
      }

      if (signal.aborted) {
        const reason = entry.cancelReason ?? treeAbortReasonValue ?? 'cancelled';
        const status = treeController.signal.aborted ? 'auth_aborted' : 'cancelled';
        return finalize(status, {}, [], [], [], undefined, reason, false);
      }

      if (!outcome.ok) {
        const error = outcome.error;
        const code = error instanceof RequestError ? error.responseCode : undefined;
        if (
          code === 'budget_exceeded'
          || code === 'unpriced_model_call'
          || code === 'model_call_limit_exceeded'
          || code === 'sandbox_call_limit_exceeded'
          || code === 'tree_sandbox_limit_exceeded'
        ) {
          return finalize('budget_exceeded', { summary: code }, [], [], [], undefined, code);
        }
        const message = error instanceof Error ? error.message : String(error);
        return finalize('failed', { summary: message }, [], [], [], undefined, code ?? 'worker_failed');
      }

      const output = outcome.value;
      const combined = new Map<string, WorkerFactRefWitness>(observedWitnesses);
      for (const w of output.witnesses ?? []) {
        if (w && typeof w.id === 'string') {
          combined.set(`${w.id}:${w.rev}:${w.epoch}:${w.type}`, w);
        }
      }
      const claimed = [...combined.values()];
      try {
        const closure = await runWorkerSnapshot(tx =>
          verifyWitnessClosure(tx, spec.scope_fact_ids, claimed, maySend, {
            expectedDeletionWatermark: baselineDeletionWatermark,
            nowMs: now(),
          }),
        );
        if (closure.blockedReason) {
          triggerTreeAbort(closure.blockedReason);
          return finalize(
            'auth_aborted',
            {},
            [],
            closure.rejected,
            [],
            closure.deletionWatermark,
            closure.blockedReason,
          );
        }
        if (signal.aborted) {
          const reason = entry.cancelReason ?? treeAbortReasonValue ?? 'cancelled';
          const status = treeController.signal.aborted ? 'auth_aborted' : 'cancelled';
          return finalize(status, {}, [], [], [], closure.deletionWatermark, reason);
        }
        const revoked =
          closure.rejected.length > 0
          || (closure.verified.length === 0 && claimed.length > 0);
        return finalize(
          'completed',
          output,
          closure.verified,
          closure.rejected,
          closure.closureIds,
          closure.deletionWatermark,
          undefined,
          false,
          revoked ? (closure.failureReason ?? 'witness_revoked') : undefined,
        );
      } catch (error) {
        const code = error instanceof RequestError ? error.responseCode : undefined;
        if (signal.aborted) {
          const reason = entry.cancelReason ?? treeAbortReasonValue ?? code ?? 'cancelled';
          const status = treeController.signal.aborted ? 'auth_aborted' : 'cancelled';
          return finalize(status, {}, [], [], [], undefined, reason);
        }
        const message = error instanceof Error ? error.message : String(error);
        return finalize(
          'failed',
          { summary: message },
          [],
          [],
          [],
          undefined,
          code ?? 'closure_check_failed',
        );
      }
    })();

    entry = {
      spec,
      controller,
      startedAtMs,
      baselineAuthTick,
      baselineDeletionWatermark,
      closureIds: trackedClosureIds,
      closureBaseline: trackedBaseline,
      unheldAtStart: trackedUnheld,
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
    return withDispatchLock(async () => {
      if (!Array.isArray(specs)) {
        return {
          admitted: [],
          deferred: [],
          rejected: [{ workerId: 'invalid', trackId: '', reason: 'invalid_spec' }],
        };
      }
      const safeId = (raw: unknown) =>
        isPlainRecord(raw) && typeof raw.workerId === 'string' && raw.workerId.trim()
          ? raw.workerId.trim().slice(0, 64)
          : 'invalid';
      const safeTrack = (raw: unknown) =>
        isPlainRecord(raw) && typeof raw.trackId === 'string' ? raw.trackId.trim().slice(0, 128) : '';

      if (deps.preemption?.isInteractiveActive()) triggerTreeAbort(PREEMPTED_REASON);
      if (treeController.signal.aborted) {
        return {
          admitted: [],
          deferred: [],
          rejected: specs.map(s => ({
            workerId: safeId(s),
            trackId: safeTrack(s),
            reason: treeAbortReasonValue ?? 'tree_aborted',
          })),
        };
      }

      const valid: ValidatedWorkerSpec[] = [];
      const rejected: { readonly workerId: string; readonly trackId: string; readonly reason: string }[] = [];
      const batchSeenIds = new Set<string>();
      const batch = specs.slice(0, MAX_DISPATCH_BATCH_SIZE);
      for (const extra of specs.slice(MAX_DISPATCH_BATCH_SIZE)) {
        rejected.push({
          workerId: safeId(extra),
          trackId: safeTrack(extra),
          reason: 'dispatch_batch_limit_exceeded',
        });
      }
      for (const raw of batch) {
        const checked = validateWorkerSpec(raw);
        if (!checked.ok) {
          rejected.push({ workerId: safeId(raw), trackId: safeTrack(raw), reason: checked.reason });
          continue;
        }
        if (
          inFlight.has(checked.spec.workerId)
          || settledReports.has(checked.spec.workerId)
          || batchSeenIds.has(checked.spec.workerId)
        ) {
          rejected.push({
            workerId: checked.spec.workerId,
            trackId: checked.spec.trackId,
            reason: 'duplicate_worker_id',
          });
          continue;
        }
        batchSeenIds.add(checked.spec.workerId);
        valid.push(checked.spec);
      }
      const activeSnapshots = [...inFlight.values()].map(e => ({
        pool: e.spec.pool,
        rootBasis: e.spec.rootBasis,
      }));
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

      await ensureParentReserved();
      if (deps.preemption?.isInteractiveActive()) triggerTreeAbort(PREEMPTED_REASON);
      if (treeController.signal.aborted) {
        return {
          admitted: [],
          deferred,
          rejected: [
            ...rejected,
            ...slotted.map(s => ({
              workerId: s.workerId,
              trackId: s.trackId,
              reason: treeAbortReasonValue ?? 'tree_aborted',
            })),
          ],
        };
      }

      const precheck = await runWorkerSnapshot(async tx => {
        const blocked = await boundedBackgroundBlock(tx, now(), true);
        if (blocked) return { kind: 'blocked' as const, blocked };
        const authTick = await readAuthChangedTick(tx);
        const wm = await deletionWatermark(tx);
        const held = await readActiveMemoryHoldTargets(tx);
        const closures = new Map<string, Awaited<ReturnType<typeof discoverScopeClosureBaseline>>>();
        for (const spec of slotted) {
          closures.set(
            spec.workerId,
            await discoverScopeClosureBaseline(tx, spec.scope_fact_ids, maySend, held),
          );
        }
        return { kind: 'ok' as const, authTick, wm, closures };
      });
      if (precheck.kind === 'blocked') {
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
      if (deps.preemption?.isInteractiveActive()) triggerTreeAbort(PREEMPTED_REASON);
      if (treeController.signal.aborted) {
        return {
          admitted: [],
          deferred,
          rejected: [
            ...rejected,
            ...slotted.map(s => ({
              workerId: s.workerId,
              trackId: s.trackId,
              reason: treeAbortReasonValue ?? 'tree_aborted',
            })),
          ],
        };
      }

      if (treeBaselineAuthTick === null) treeBaselineAuthTick = precheck.authTick;
      const admitted: WorkerInFlightSnapshot[] = [];
      for (const spec of slotted) {
        try {
          ledger.reserve(spec.workerId, spec.budget_micros);
        } catch (error) {
          const reason = error instanceof RequestError
            ? (error.responseCode ?? 'budget_exceeded')
            : 'budget_exceeded';
          rejected.push({ workerId: spec.workerId, trackId: spec.trackId, reason });
          continue;
        }
        const info = precheck.closures.get(spec.workerId)!;
        admitted.push(
          launchWorker(
            spec,
            precheck.authTick,
            precheck.wm,
            info.closureIds,
            info.baseline,
            info.unheldAtStart,
          ),
        );
      }
      return { admitted, deferred, rejected };
    });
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
    await runWorkerSnapshot(async tx => {
      const carePaused = (await readCarePauseStatus(tx, now())).active;
      for (const id of ids) {
        const report = settledReports.get(id);
        if (!report) continue;
        if (carePaused) {
          refreshed.push(deepFreeze(redactReportForCarePause(report)));
        } else if (report.status === 'completed' && report.witnesses.length > 0) {
          const closure = await verifyWitnessClosure(
            tx,
            report.scopeFactIds,
            report.witnesses,
            maySend,
            {
              ...(report.deletionWatermark !== undefined
                ? { expectedDeletionWatermark: report.deletionWatermark }
                : {}),
              nowMs: now(),
            },
          );
          const mergedRejected = [...new Set([...report.rejectedWitnessIds, ...closure.rejected])];
          const revoked =
            closure.rejected.length > 0
            || (closure.verified.length === 0 && report.witnesses.length > 0);
          const progressVerified =
            !revoked
            && report.progressVerified
            && (closure.verified.length > 0 || report.findings.some(f => f.sandboxPassed === true));
          refreshed.push(
            deepFreeze({
              ...report,
              ...(revoked
                ? { summary: closure.failureReason ?? 'witness_revoked', findings: [] }
                : {}),
              witnesses: closure.verified,
              verifiedClosureIds: closure.closureIds,
              rejectedWitnessIds: mergedRejected,
              progressVerified,
            }),
          );
        } else {
          refreshed.push(deepFreeze(report));
        }
        if (options?.drain) settledReports.delete(id);
      }
    });
    return refreshed;
  }

  function ack_worker_reports(workerIds: readonly string[]): void {
    for (const id of workerIds) settledReports.delete(id);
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
      scopeFactIds: [...entry.spec.scope_fact_ids],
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
    ack_worker_reports,
    cancel_workers,
    abortTree,
    inFlight: inFlightSnapshots,
    budgetSnapshot: ledger.snapshot,
    treeBaselineAuthTick: () => treeBaselineAuthTick,
    treeSignal: treeController.signal,
    treeAbortReason: () => treeAbortReasonValue,
    waitForAnySettled,
    waitForAllSettled,
    dispose,
  };
}

export type WorkerPrimitivesRuntime = ReturnType<typeof openWorkerPrimitivesRuntime>;
