import {
  factId,
  newUlid,
  type FactId,
  type Json,
  type Tick,
} from '@mangekyo/kernel/host-api';
import {
  resolveCodeSandboxRunner,
  type CodeSandboxCaseInput,
  type CodeSandboxLimitsInput,
  type CodeSandboxRunRequest,
  type ResolvedCodeSandboxRunner,
} from '@mangekyo/executor-code-sandbox';
import { RequestError } from '../core/identity.ts';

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
export const DEFAULT_MAX_WORKER_SANDBOX_CALLS = 4;
export const DEFAULT_MAX_TREE_SANDBOX_CALLS = 12;
export const DEFAULT_SANDBOX_CALL_COST_MICROS = 10;
export const DEFAULT_MAX_CONCURRENCY = 4;
export const DEFAULT_MAX_PER_ROOT_BASIS = 2;
export const DEFAULT_BARRIER_POLL_MS = 20;
export const DEFAULT_CANCEL_FORCE_TIMEOUT_MS = 150;
export const DEFAULT_BARRIER_SNAPSHOT_TIMEOUT_MS = 100;
export const DEFAULT_WORKER_SNAPSHOT_TIMEOUT_MS = 1_500;

export const MAX_WORKER_ID_LEN = 64;
export const MAX_TRACK_ID_LEN = 128;
export const MAX_ROOT_BASIS_LEN = 128;
export const MAX_GOAL_LEN = 600;
export const MAX_SHARED_BRIEF_LEN = 1_200;
export const MAX_UPSTREAM_CONCLUSIONS = 16;
export const MAX_UPSTREAM_CONCLUSION_LEN = 240;
export const MAX_SCOPE_FACT_IDS = 32;
export const MAX_REPORT_WITNESSES = 64;
export const MAX_REPORT_FINDINGS = 32;
export const MAX_CLOSURE_DEPTH = 6;
export const MAX_CLOSURE_NODES = 64;
export const MAX_SANDBOX_SOURCE_BYTES = 64 * 1024;
export const MAX_SANDBOX_CASES = 16;
export const MAX_SANDBOX_CASE_INPUT_BYTES = 16 * 1024;
export const MAX_SANDBOX_TIMEOUT_MS = 5_000;
export const MAX_SANDBOX_MEMORY_MB = 256;
export const MAX_SANDBOX_OUTPUT_BYTES = 16_384;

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
  scopeFactIds: readonly FactId[];
  verifiedClosureIds: readonly FactId[];
  deletionWatermark?: string;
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
  sandboxCallsUsed?: number;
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

export type WorkerModelCallRequest = Readonly<{
  prompt: string;
  maxTokens?: number;
  estimatedMicros?: number;
  meta?: Json;
}>;

export type WorkerModelUsage = Readonly<{
  inputTokens: number;
  outputTokens: number;
}>;

export type WorkerModelReceipt = Readonly<{
  output: Json;
  usage?: WorkerModelUsage;
  costMicros?: number;
  localZeroCost?: boolean;
}>;

export type WorkerModelRate = Readonly<{
  inputPerMillion: number;
  outputPerMillion: number;
}>;

export type WorkerModelRunner = (
  request: WorkerModelCallRequest,
  signal: AbortSignal,
) => Promise<WorkerModelReceipt>;

export type WorkerBudgetHandle = Readonly<{
  reservedMicros: number;
  maxModelCalls: number;
  spentMicros(): number;
  remainingMicros(): number;
  modelCallsUsed(): number;
  sandboxCallsUsed(): number;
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

export type WorkerSandboxSafeRequest = Readonly<{
  language: CodeSandboxRunRequest['language'];
  sourceCode: string;
  limits: CodeSandboxLimitsInput;
  cases: readonly CodeSandboxCaseInput[];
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
  run_sandbox(request: WorkerSandboxSafeRequest): Promise<unknown>;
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
  callModel(request: WorkerModelCallRequest): Promise<Json>;
}>;

export type WorkerExecutor = (ctx: WorkerExecutionContext) => Promise<WorkerExecutionOutput>;

export type TreeBudgetSnapshot = Readonly<{
  parentMicros: number;
  activeReservedMicros: number;
  settledSpentMicros: number;
  remainingMicros: number;
  totalAllocatedMicros: number;
}>;

export const isAllowedTool = (tool: string): tool is WorkerToolName =>
  (WORKER_ALLOWED_TOOLS as readonly string[]).includes(tool);

export const isWorkerPool = (pool: string): pool is WorkerPool =>
  (WORKER_POOLS as readonly string[]).includes(pool);

export const isSafePositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export const isSafeNonNegInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function validateWorkerSpec(
  spec: WorkerDispatchSpec,
): { readonly ok: true; readonly spec: ValidatedWorkerSpec } | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(spec)) return { ok: false, reason: 'invalid_spec' };
  if (spec.workerId !== undefined) {
    if (typeof spec.workerId !== 'string') return { ok: false, reason: 'invalid_worker_id' };
    const trimmedId = spec.workerId.trim();
    if (!trimmedId || trimmedId.length > MAX_WORKER_ID_LEN) {
      return { ok: false, reason: 'invalid_worker_id' };
    }
  }
  if (
    typeof spec.trackId !== 'string'
    || typeof spec.rootBasis !== 'string'
    || typeof spec.goal !== 'string'
  ) {
    return { ok: false, reason: 'invalid_spec_identity' };
  }
  const trackId = spec.trackId.trim();
  const rootBasis = spec.rootBasis.trim();
  const goal = spec.goal.trim();
  if (!trackId || trackId.length > MAX_TRACK_ID_LEN) return { ok: false, reason: 'invalid_spec_identity' };
  if (!rootBasis || rootBasis.length > MAX_ROOT_BASIS_LEN) return { ok: false, reason: 'invalid_spec_identity' };
  if (!goal || goal.length > MAX_GOAL_LEN) return { ok: false, reason: 'invalid_spec_identity' };
  if (typeof spec.pool !== 'string' || !isWorkerPool(spec.pool)) return { ok: false, reason: 'invalid_pool' };
  if (spec.context_mode !== 'shared_brief' && spec.context_mode !== 'blind') {
    return { ok: false, reason: 'invalid_context_mode' };
  }
  if (!isSafePositiveInt(spec.budget_micros)) return { ok: false, reason: 'invalid_budget' };
  if (!isSafePositiveInt(spec.max_model_calls) || spec.max_model_calls > MAX_WORKER_MODEL_CALLS) {
    return { ok: false, reason: 'invalid_max_model_calls' };
  }
  if (!Array.isArray(spec.allowed_tools) || spec.allowed_tools.length === 0) {
    return { ok: false, reason: 'empty_allowed_tools' };
  }
  if (spec.allowed_tools.length > WORKER_ALLOWED_TOOLS.length * 2) {
    return { ok: false, reason: 'too_many_allowed_tools' };
  }
  const allowedTools: WorkerToolName[] = [];
  for (const tool of spec.allowed_tools) {
    if (typeof tool !== 'string' || !isAllowedTool(tool)) return { ok: false, reason: 'tool_not_allowed' };
    if (!allowedTools.includes(tool)) allowedTools.push(tool);
  }
  if (!Array.isArray(spec.scope_fact_ids) || spec.scope_fact_ids.length === 0) {
    return { ok: false, reason: 'empty_scope_fact_ids' };
  }
  if (spec.scope_fact_ids.length > MAX_SCOPE_FACT_IDS) {
    return { ok: false, reason: 'scope_fact_ids_limit_exceeded' };
  }
  const scopeFactIds: FactId[] = [];
  for (const rawId of spec.scope_fact_ids) {
    if (typeof rawId !== 'string' || !rawId.trim()) return { ok: false, reason: 'invalid_scope_fact_id' };
    let id: FactId;
    try {
      id = factId(rawId.trim());
    } catch {
      return { ok: false, reason: 'invalid_scope_fact_id' };
    }
    if (!scopeFactIds.includes(id)) scopeFactIds.push(id);
  }
  if (spec.shared_brief !== undefined) {
    if (typeof spec.shared_brief !== 'string') return { ok: false, reason: 'invalid_shared_brief' };
    if (spec.shared_brief.length > MAX_SHARED_BRIEF_LEN) return { ok: false, reason: 'shared_brief_too_long' };
  }
  let validatedConclusions: string[] | undefined;
  if (spec.upstream_conclusions !== undefined) {
    if (!Array.isArray(spec.upstream_conclusions)) {
      return { ok: false, reason: 'invalid_upstream_conclusions' };
    }
    if (spec.upstream_conclusions.length > MAX_UPSTREAM_CONCLUSIONS) {
      return { ok: false, reason: 'upstream_conclusions_limit_exceeded' };
    }
    validatedConclusions = [];
    for (const item of spec.upstream_conclusions) {
      if (typeof item !== 'string' || item.length > MAX_UPSTREAM_CONCLUSION_LEN) {
        return { ok: false, reason: 'invalid_upstream_conclusions' };
      }
      validatedConclusions.push(item);
    }
  }
  const isBlind = spec.context_mode === 'blind';
  const workerId = typeof spec.workerId === 'string' && spec.workerId.trim()
    ? spec.workerId.trim()
    : newUlid();
  return {
    ok: true,
    spec: {
      workerId,
      trackId,
      rootBasis,
      pool: spec.pool,
      goal,
      scope_fact_ids: scopeFactIds,
      allowed_tools: allowedTools,
      context_mode: spec.context_mode,
      ...(!isBlind && spec.shared_brief ? { shared_brief: spec.shared_brief } : {}),
      ...(!isBlind && validatedConclusions?.length ? { upstream_conclusions: validatedConclusions } : {}),
      budget_micros: spec.budget_micros,
      max_model_calls: spec.max_model_calls,
    },
  };
}

const SANDBOX_FORBIDDEN_KEYS = [
  'allowUnsafeProcessMode',
  'mode',
  'containerImage',
  'signal',
  'totalTimeoutMs',
  'entrypoint',
] as const;
const SANDBOX_ALLOWED_KEYS = ['language', 'sourceCode', 'limits', 'cases'] as const;
const SANDBOX_LIMIT_KEYS = ['timeoutMs', 'memoryMb', 'maxOutputBytes'] as const;
const SANDBOX_CASE_KEYS = ['caseId', 'input'] as const;
const SANDBOX_LANGUAGES = ['python', 'javascript', 'typescript'] as const;

export function resolveAdmittedSandbox(
  sandbox?: ResolvedCodeSandboxRunner | ((request: CodeSandboxRunRequest) => Promise<unknown>),
  env: NodeJS.ProcessEnv = process.env,
): ResolvedCodeSandboxRunner | undefined {
  if (sandbox === undefined) return resolveCodeSandboxRunner(env);
  if (typeof sandbox === 'function') return resolveCodeSandboxRunner(env, sandbox);
  if (isPlainRecord(sandbox) && typeof sandbox.run === 'function') {
    if (sandbox.mode === 'container' && typeof sandbox.image === 'string' && sandbox.image.trim()) {
      return resolveCodeSandboxRunner(
        { ...env, MANGEKYO_CODE_SANDBOX_IMAGE: sandbox.image.trim() },
        sandbox.run,
      );
    }
    return resolveCodeSandboxRunner(env, sandbox.run);
  }
  return undefined;
}

export function sanitizeSandboxRequest(raw: unknown, signal: AbortSignal): CodeSandboxRunRequest {
  if (!isPlainRecord(raw)) throw new RequestError(400, '沙箱请求格式无效。', 'invalid_sandbox_args');
  for (const key of Object.keys(raw)) {
    if ((SANDBOX_FORBIDDEN_KEYS as readonly string[]).includes(key)) {
      throw new RequestError(403, `沙箱请求禁止控制字段：${key}。`, 'sandbox_forbidden_field');
    }
    if (!(SANDBOX_ALLOWED_KEYS as readonly string[]).includes(key)) {
      throw new RequestError(400, `沙箱请求包含未允许字段：${key}。`, 'invalid_sandbox_args');
    }
  }
  const language = raw.language;
  if (typeof language !== 'string' || !(SANDBOX_LANGUAGES as readonly string[]).includes(language)) {
    throw new RequestError(400, '沙箱语言不在白名单内。', 'invalid_sandbox_args');
  }
  if (
    typeof raw.sourceCode !== 'string'
    || Buffer.byteLength(raw.sourceCode, 'utf8') > MAX_SANDBOX_SOURCE_BYTES
  ) {
    throw new RequestError(400, '沙箱源码无效或超出大小上限。', 'invalid_sandbox_args');
  }
  if (!isPlainRecord(raw.limits)) throw new RequestError(400, '沙箱资源限制无效。', 'invalid_sandbox_args');
  for (const key of Object.keys(raw.limits)) {
    if (!(SANDBOX_LIMIT_KEYS as readonly string[]).includes(key)) {
      throw new RequestError(400, `沙箱资源限制包含未允许字段：${key}。`, 'invalid_sandbox_args');
    }
  }
  const { timeoutMs, memoryMb, maxOutputBytes } = raw.limits;
  if (!isSafePositiveInt(timeoutMs) || !isSafePositiveInt(memoryMb) || !isSafePositiveInt(maxOutputBytes)) {
    throw new RequestError(400, '沙箱资源限制必须为正整数。', 'invalid_sandbox_args');
  }
  const clampedLimits: CodeSandboxLimitsInput = {
    timeoutMs: Math.min(MAX_SANDBOX_TIMEOUT_MS, Math.max(100, timeoutMs)),
    memoryMb: Math.min(MAX_SANDBOX_MEMORY_MB, Math.max(32, memoryMb)),
    maxOutputBytes: Math.min(MAX_SANDBOX_OUTPUT_BYTES, Math.max(256, maxOutputBytes)),
  };
  if (!Array.isArray(raw.cases) || raw.cases.length > MAX_SANDBOX_CASES) {
    throw new RequestError(400, '沙箱测试用例数量无效或超限。', 'invalid_sandbox_args');
  }
  const seenCaseIds = new Set<string>();
  const sanitizedCases: CodeSandboxCaseInput[] = [];
  for (let i = 0; i < raw.cases.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(raw.cases, i)) {
      throw new RequestError(400, '沙箱用例禁止稀疏数组。', 'invalid_sandbox_args');
    }
    const entry = raw.cases[i];
    if (!isPlainRecord(entry)) throw new RequestError(400, '沙箱用例格式无效。', 'invalid_sandbox_args');
    for (const key of Object.keys(entry)) {
      if (!(SANDBOX_CASE_KEYS as readonly string[]).includes(key)) {
        throw new RequestError(400, `沙箱用例包含未允许字段：${key}。`, 'invalid_sandbox_args');
      }
    }
    if (typeof entry.caseId !== 'string' || !entry.caseId.trim() || entry.caseId.trim().length > 128) {
      throw new RequestError(400, '沙箱用例标识无效。', 'invalid_sandbox_args');
    }
    const caseId = entry.caseId.trim();
    if (/[\x00-\x1f\x7f]/.test(caseId) || seenCaseIds.has(caseId)) {
      throw new RequestError(400, '沙箱用例标识重复或包含控制字符。', 'invalid_sandbox_args');
    }
    seenCaseIds.add(caseId);
    if (
      typeof entry.input !== 'string'
      || Buffer.byteLength(entry.input, 'utf8') > MAX_SANDBOX_CASE_INPUT_BYTES
    ) {
      throw new RequestError(400, '沙箱用例输入无效或超长。', 'invalid_sandbox_args');
    }
    sanitizedCases.push({ caseId, input: entry.input });
  }
  return {
    language: language as CodeSandboxRunRequest['language'],
    sourceCode: raw.sourceCode,
    limits: clampedLimits,
    cases: sanitizedCases,
    signal,
  };
}

export function estimateModelCallMicros(
  request: WorkerModelCallRequest,
  options: Readonly<{ localZeroCost?: boolean; modelRate?: WorkerModelRate }>,
): Readonly<{ estimatedMicros: number; localZeroCostReceipt: boolean }> {
  if (options.localZeroCost === true) {
    return { estimatedMicros: 0, localZeroCostReceipt: true };
  }
  if (options.modelRate) {
    const { inputPerMillion, outputPerMillion } = options.modelRate;
    if (
      !Number.isFinite(inputPerMillion)
      || !Number.isFinite(outputPerMillion)
      || inputPerMillion < 0
      || outputPerMillion < 0
    ) {
      throw new RequestError(409, '模型费率无效。', 'unpriced_model_call');
    }
    const promptBytes = Buffer.byteLength(request.prompt, 'utf8');
    const maxTokens = isSafePositiveInt(request.maxTokens) ? request.maxTokens : 512;
    const estimated = Math.max(
      1,
      Math.ceil((promptBytes + 128) * inputPerMillion + maxTokens * outputPerMillion),
    );
    return { estimatedMicros: estimated, localZeroCostReceipt: false };
  }
  if (isSafePositiveInt(request.estimatedMicros)) {
    return { estimatedMicros: request.estimatedMicros, localZeroCostReceipt: false };
  }
  throw new RequestError(409, '受管模型调用缺少合法预估微美元定价。', 'unpriced_model_call');
}

export function resolveActualModelMicros(
  receipt: Readonly<{
    usage?: WorkerModelUsage;
    costMicros?: number;
    localZeroCost?: boolean;
  }>,
  options: Readonly<{ localZeroCost?: boolean; modelRate?: WorkerModelRate }>,
): Readonly<{ actualMicros: number; localZeroCostReceipt: boolean }> {
  if (receipt.localZeroCost === true) {
    if (options.localZeroCost === true) {
      return { actualMicros: 0, localZeroCostReceipt: true };
    }
    throw new RequestError(409, '未启用本地零成本路由，拒绝零定价回执。', 'unpriced_model_call');
  }
  if (receipt.usage && options.modelRate) {
    const { inputTokens, outputTokens } = receipt.usage;
    if (
      typeof inputTokens === 'number'
      && typeof outputTokens === 'number'
      && Number.isFinite(inputTokens)
      && Number.isFinite(outputTokens)
      && inputTokens >= 0
      && outputTokens >= 0
    ) {
      const computed = Math.max(
        1,
        Math.ceil(
          inputTokens * options.modelRate.inputPerMillion
          + outputTokens * options.modelRate.outputPerMillion,
        ),
      );
      return { actualMicros: computed, localZeroCostReceipt: false };
    }
  }
  if (isSafePositiveInt(receipt.costMicros)) {
    return { actualMicros: receipt.costMicros, localZeroCostReceipt: false };
  }
  throw new RequestError(409, '模型回执缺少合法正数微美元定价。', 'unpriced_model_call');
}

export type TreeBudgetLedgerOptions = Readonly<{ localZeroCost?: boolean }>;
export type TreeBudgetChargeOptions = Readonly<{ localZeroCostReceipt?: boolean }>;

type ChildLedgerState = {
  readonly reservedMicros: number;
  spentMicros: number;
  unsettledMicros: number;
  pendingUnsettledCalls: number;
  forceHeld: boolean;
  settled: boolean;
  released: boolean;
};

export function createTreeBudgetLedger(
  parentBudgetMicros: number,
  options: TreeBudgetLedgerOptions = {},
) {
  if (!isSafeNonNegInt(parentBudgetMicros)) {
    throw new RequestError(400, '父级微美元预算无效。', 'invalid_budget');
  }
  const allowHostZeroCost = options.localZeroCost === true;
  const children = new Map<string, ChildLedgerState>();
  let activeReservedMicros = 0;
  let settledSpentMicros = 0;

  const isLegalCost = (amount: unknown, opts?: TreeBudgetChargeOptions): amount is number => {
    if (isSafePositiveInt(amount)) return true;
    return amount === 0 && allowHostZeroCost && opts?.localZeroCostReceipt === true;
  };
  const remainingMicros = () => parentBudgetMicros - activeReservedMicros - settledSpentMicros;
  const finalizeReleaseIfReady = (entry: ChildLedgerState): void => {
    if (!entry.settled || entry.released) return;
    if (entry.pendingUnsettledCalls > 0 || entry.forceHeld) return;
    entry.released = true;
    activeReservedMicros -= entry.reservedMicros;
    settledSpentMicros += entry.spentMicros;
  };
  const receiptOf = (entry: ChildLedgerState) => {
    if (!entry.released && (entry.pendingUnsettledCalls > 0 || entry.forceHeld)) {
      const heldSpent = entry.forceHeld
        ? entry.reservedMicros
        : Math.min(entry.reservedMicros, entry.spentMicros + entry.unsettledMicros);
      return { reservedMicros: entry.reservedMicros, spentMicros: heldSpent, releasedMicros: 0 };
    }
    return {
      reservedMicros: entry.reservedMicros,
      spentMicros: entry.spentMicros,
      releasedMicros: Math.max(0, entry.reservedMicros - entry.spentMicros),
    };
  };

  function reserve(workerId: string, childMicros: number): void {
    if (!isSafePositiveInt(childMicros) || children.has(workerId)) {
      throw new RequestError(409, '子工作体微美元预留无效。', 'invalid_budget');
    }
    if (childMicros > remainingMicros()) {
      throw new RequestError(409, '子预算超出父预算上限。', 'budget_exceeded');
    }
    activeReservedMicros += childMicros;
    children.set(workerId, {
      reservedMicros: childMicros,
      spentMicros: 0,
      unsettledMicros: 0,
      pendingUnsettledCalls: 0,
      forceHeld: false,
      settled: false,
      released: false,
    });
  }

  function charge(workerId: string, costMicros: number, opts?: TreeBudgetChargeOptions): void {
    const entry = children.get(workerId);
    if (!entry || entry.settled) {
      throw new RequestError(409, '子工作体已结算，无法继续扣费。', 'budget_exceeded');
    }
    if (!isLegalCost(costMicros, opts)) {
      throw new RequestError(409, '模型调用缺少合法正数微美元定价。', 'unpriced_model_call');
    }
    if (entry.spentMicros + entry.unsettledMicros + costMicros > entry.reservedMicros) {
      throw new RequestError(409, '子工作体已超出微美元封顶。', 'budget_exceeded');
    }
    entry.spentMicros += costMicros;
  }

  function beginUnsettled(
    workerId: string,
    estimatedMicros: number,
    opts?: TreeBudgetChargeOptions,
  ): void {
    const entry = children.get(workerId);
    if (!entry || entry.settled) {
      throw new RequestError(409, '子工作体已结算，无法发起扣费调用。', 'budget_exceeded');
    }
    if (!isLegalCost(estimatedMicros, opts)) {
      throw new RequestError(409, '预估微美元定价无效。', 'unpriced_model_call');
    }
    if (entry.spentMicros + entry.unsettledMicros + estimatedMicros > entry.reservedMicros) {
      throw new RequestError(409, '预估调用超出子预算封顶。', 'budget_exceeded');
    }
    entry.unsettledMicros += estimatedMicros;
    entry.pendingUnsettledCalls += 1;
  }

  function commitUnsettled(
    workerId: string,
    estimatedMicros: number,
    actualMicros: number,
    opts?: TreeBudgetChargeOptions,
  ) {
    const entry = children.get(workerId);
    if (!entry) return undefined;
    const prevSpent = entry.spentMicros;
    entry.unsettledMicros = Math.max(0, entry.unsettledMicros - estimatedMicros);
    entry.pendingUnsettledCalls = Math.max(0, entry.pendingUnsettledCalls - 1);
    if (!isLegalCost(actualMicros, opts)) {
      entry.spentMicros = entry.reservedMicros;
      if (entry.released) settledSpentMicros += Math.max(0, entry.spentMicros - prevSpent);
      else finalizeReleaseIfReady(entry);
      if (!entry.settled) {
        throw new RequestError(409, '模型实际费用缺失，按预留保守结算。', 'unpriced_model_call');
      }
      return receiptOf(entry);
    }
    const nextSpent = entry.spentMicros + actualMicros;
    if (entry.settled) {
      entry.spentMicros = nextSpent;
      if (entry.released) settledSpentMicros += nextSpent - prevSpent;
      else finalizeReleaseIfReady(entry);
      return receiptOf(entry);
    }
    if (nextSpent > entry.reservedMicros) {
      entry.spentMicros = entry.reservedMicros;
      throw new RequestError(409, '实际消耗超出子预算，按预留保守结算。', 'budget_exceeded');
    }
    entry.spentMicros = nextSpent;
    return receiptOf(entry);
  }

  function abortUnsettledCall(workerId: string, estimatedMicros: number): void {
    const entry = children.get(workerId);
    if (!entry) return;
    const prevSpent = entry.spentMicros;
    entry.unsettledMicros = Math.max(0, entry.unsettledMicros - estimatedMicros);
    entry.pendingUnsettledCalls = Math.max(0, entry.pendingUnsettledCalls - 1);
    entry.spentMicros = Math.min(entry.reservedMicros, entry.spentMicros + estimatedMicros);
    if (entry.released) settledSpentMicros += Math.max(0, entry.spentMicros - prevSpent);
    else finalizeReleaseIfReady(entry);
  }

  function releaseForceHold(workerId: string) {
    const entry = children.get(workerId);
    if (!entry) return undefined;
    entry.forceHeld = false;
    finalizeReleaseIfReady(entry);
    return receiptOf(entry);
  }

  function settle(workerId: string, opts?: Readonly<{ stillRunning?: boolean }>) {
    const entry = children.get(workerId);
    if (!entry) return { reservedMicros: 0, spentMicros: 0, releasedMicros: 0 };
    if (opts?.stillRunning) entry.forceHeld = true;
    entry.settled = true;
    finalizeReleaseIfReady(entry);
    return receiptOf(entry);
  }

  function spentOf(workerId: string): number {
    const entry = children.get(workerId);
    if (!entry) return 0;
    if (entry.forceHeld && !entry.released) return entry.reservedMicros;
    return entry.spentMicros + entry.unsettledMicros;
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

  return {
    reserve,
    charge,
    beginUnsettled,
    commitUnsettled,
    abortUnsettledCall,
    releaseForceHold,
    settle,
    spentOf,
    snapshot,
  };
}

export type ThreePoolAdmissionOptions = Readonly<{
  maxConcurrency: number;
  maxPerRootBasis: number;
  poolFloors: WorkerPoolFloors;
  exploratoryEnabled: boolean;
  waitingTrackIds?: ReadonlySet<string>;
}>;

export function validateAdmissionConfig(options: Readonly<{
  maxConcurrency: number;
  maxPerRootBasis: number;
  poolFloors: WorkerPoolFloors;
}>): void {
  if (!isSafePositiveInt(options.maxConcurrency)) {
    throw new RequestError(400, 'maxConcurrency 必须为正整数。', 'invalid_concurrency_config');
  }
  if (!isSafePositiveInt(options.maxPerRootBasis)) {
    throw new RequestError(400, 'maxPerRootBasis 必须为正整数。', 'invalid_concurrency_config');
  }
  for (const pool of WORKER_POOLS) {
    if (!isSafeNonNegInt(options.poolFloors[pool])) {
      throw new RequestError(400, `poolFloors.${pool} 必须为非负整数。`, 'invalid_concurrency_config');
    }
  }
}

export function admitThreePoolBatch(
  candidates: readonly ValidatedWorkerSpec[],
  active: readonly Pick<WorkerInFlightSnapshot, 'pool' | 'rootBasis'>[],
  options: ThreePoolAdmissionOptions,
): Readonly<{
  admitted: readonly ValidatedWorkerSpec[];
  deferred: readonly { readonly spec: ValidatedWorkerSpec; readonly reason: string }[];
}> {
  validateAdmissionConfig(options);
  const maxConcurrency = options.maxConcurrency;
  const rawBasisCap = Math.min(2, options.maxPerRootBasis);
  const maxPerRootBasis = maxConcurrency >= 2 ? Math.min(rawBasisCap, maxConcurrency - 1) : 1;
  const activeByPool: Record<WorkerPool, number> = {
    high_priority: 0,
    long_horizon_prep: 0,
    exploratory: 0,
  };
  const activeByBasis = new Map<string, number>();
  let totalActive = active.length;
  for (const item of active) {
    activeByPool[item.pool] += 1;
    activeByBasis.set(item.rootBasis, (activeByBasis.get(item.rootBasis) ?? 0) + 1);
  }
  const floors: Record<WorkerPool, number> = {
    high_priority: options.poolFloors.high_priority,
    long_horizon_prep: options.poolFloors.long_horizon_prep,
    exploratory: options.exploratoryEnabled ? options.poolFloors.exploratory : 0,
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
  for (const pool of WORKER_POOLS) {
    for (const spec of eligible) {
      if (spec.pool !== pool || taken.has(spec.workerId)) continue;
      if (totalActive >= maxConcurrency) break;
      if (activeByPool[pool] >= floors[pool]) break;
      if (!canTakeBasis(spec.rootBasis)) continue;
      take(spec);
    }
  }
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

type SnapshotWaiter = {
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
  grant: () => void;
};

/** Strictly single-concurrency mutex with synchronous ownership handoff and zero abort deadlock. */
export function createBoundedSnapshotGate() {
  let held = false;
  const queue: SnapshotWaiter[] = [];

  const release = () => {
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      if (next.settled || next.signal?.aborted) continue;
      next.settled = true;
      next.grant();
      return;
    }
    held = false;
  };

  async function acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw signal.reason ?? new RequestError(409, '子工作体已取消。', 'cancelled');
    }
    if (!held) {
      held = true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        release();
      };
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: SnapshotWaiter = {
        ...(signal ? { signal } : {}),
        settled: false,
        grant: resolve,
      };
      if (signal) {
        waiter.onAbort = () => {
          if (waiter.settled) return;
          waiter.settled = true;
          const idx = queue.indexOf(waiter);
          if (idx >= 0) queue.splice(idx, 1);
          reject(signal.reason ?? new RequestError(409, '子工作体已取消。', 'cancelled'));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      queue.push(waiter);
    });
    let released = false;
    const unlock = () => {
      if (released) return;
      released = true;
      release();
    };
    if (signal?.aborted) {
      unlock();
      throw signal.reason ?? new RequestError(409, '子工作体已取消。', 'cancelled');
    }
    return unlock;
  }

  return { acquire, isHeld: () => held };
}
