import {
  AgentError, defineToolSpec, expandEvidence, guidedFailure, previewEvidence, runSubagent,
  ToolRegistry, UsageAggregator, type ToolSpec,
} from '@mangekyo/executor-agent-platform';
import {
  requestCompletion, TeachingError, type CompletionTransport, type ProviderHooks, type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
import {
  isLocalZeroCostProvider, runBackgroundSkill, type AuthoringUsage, type BackgroundLlmProvider,
} from '@mangekyo/teaching/authoring-shared';
import {
  resolveClassroomPrepPurpose, runBoundedClassroomPrepWithAgent,
  type BoundedClassroomEvidenceItem, type BoundedClassroomPrepOutput, type ClassroomPrepTriggerSource,
} from '@mangekyo/teaching/skills/classroom-skill';
import {
  focusMaintenanceSnapshot, MaintenanceSkill, RESTRICTED_SUBAGENT_SYSTEM_PROMPT,
  RESTRICTED_SUBAGENT_WRAP_UP, type KnowledgeMaintenanceContext, type KnowledgeMaintenanceProposal,
} from '@mangekyo/teaching/skills/maintenance-skill';
import { runIsolatedPythonCheck, type PythonCheckVerifier } from '@mangekyo/teaching/skills/question-verifier-skill';
import { isSpoilerMarkup } from '@mangekyo/kernel';
import {
  createAuthorizedFactReader, deletionWatermark, factId, readAvailable, runEffect,
  type Db, type ExternalSourceRecipient, type FactId, type FactSnapshot, type Json, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { extractRichBlockKinds } from '@mangekyo/module-plan/views/maintenance-policy';
import { asRecord, trimmedStr } from '@mangekyo/module-plan/views/validation';
import { createStudioExternalSourceGuard } from '../core/external-source-host.ts';
import { facultyModelRate, type FacultySpendReservation } from '../core/faculty-model-budget.ts';
import { RequestError, stableId, studioHost, studioLearner, ulidExact } from '../core/identity.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { backgroundBlock, openFacultyBudget } from './faculty-budget.ts';
import { isRestrictedOfferingFact } from './offering-artifact-checks.ts';
import { agentSources, checkAgentSources, quietReason, schedule_agent_job } from './schedule-agent-job.ts';

export type ResearchTriggerSource = ClassroomPrepTriggerSource;
export type ResearchPurpose = 'teaching' | 'background-research';

export function resolveResearchPurpose(triggerSource: ResearchTriggerSource): ResearchPurpose {
  return resolveClassroomPrepPurpose(triggerSource);
}

const MAX_EVIDENCE_CHARS_PER_OPEN = 3000;
const MAX_EVIDENCE_TOTAL_CHARS = 9000;
const MAX_SUBAGENT_DEPTH = 1;
const MAX_SUBAGENT_ROUNDS = 3;
const MAX_SUBAGENT_TOOL_CALLS = 4;
const MAX_SUBAGENT_TOKENS = 2048;
const MAX_SUBAGENT_TIMEOUT_MS = 30_000;

export type BoundedMicroBudget = {
  readonly remainingMicros: () => number;
  readonly spentMicros: () => number;
  readonly childScope: (requestedMaxMicros: number) => BoundedMicroBudget;
  readonly createTransport: (params: {
    readonly routeId: string;
    readonly authorize: () => Promise<void>;
    readonly dispatch?: ProviderHooks['dispatchRequest'];
  }) => CompletionTransport;
};

/** Per-run hierarchical micro-dollar budget; child scopes strictly narrow and debit parent + daily reserve. */
export function createRemainingMicroBudget(
  totalUsd: number,
  dailyReserve?: FacultySpendReservation,
): BoundedMicroBudget {
  const initial = Number.isFinite(totalUsd) && totalUsd > 0 ? Math.floor(totalUsd * 1_000_000) : 0;
  const state = { remaining: initial, spent: 0 };

  type ParentBudgetPort = {
    readonly reserve: (m: number) => boolean;
    readonly refund: (m: number) => void;
    readonly remaining: () => number;
  };

  function makeScope(capMicros: number, parent?: ParentBudgetPort): BoundedMicroBudget {
    const localState = { remaining: Math.max(0, Math.floor(capMicros)), spent: 0 };
    const currentRemaining = () =>
      (parent ? Math.min(localState.remaining, parent.remaining()) : localState.remaining);
    const reserve = (micros: number): boolean => {
      if (!Number.isSafeInteger(micros) || micros < 0 || micros > localState.remaining) return false;
      if (parent && !parent.reserve(micros)) return false;
      localState.remaining -= micros;
      localState.spent += micros;
      return true;
    };
    const refund = (micros: number) => {
      if (!Number.isSafeInteger(micros) || micros <= 0) return;
      localState.remaining += micros;
      localState.spent = Math.max(0, localState.spent - micros);
      parent?.refund(micros);
    };
    return {
      remainingMicros: currentRemaining,
      spentMicros: () => localState.spent,
      childScope(requestedMaxMicros: number) {
        const clamped = Math.max(
          0,
          Math.min(
            Number.isFinite(requestedMaxMicros) ? Math.floor(requestedMaxMicros) : 0,
            currentRemaining(),
          ),
        );
        return makeScope(clamped, { reserve, refund, remaining: currentRemaining });
      },
      createTransport({ routeId, authorize, dispatch }) {
        const transport: CompletionTransport = async (endpoint, body, key, reqId, hooks, provider, signal) => {
          const local = isLocalZeroCostProvider(provider);
          const rate = facultyModelRate(routeId, provider);
          if (!rate) throw new TeachingError('provider_configuration', '后台整理缺少可核对的模型价格。');
          const parsed = JSON.parse(body) as {
            max_tokens?: number; max_completion_tokens?: number; messages?: unknown[];
          };
          const rawMax = typeof parsed.max_tokens === 'number' &&
            Number.isFinite(parsed.max_tokens) && parsed.max_tokens > 0
            ? parsed.max_tokens
            : typeof parsed.max_completion_tokens === 'number' &&
              Number.isFinite(parsed.max_completion_tokens) && parsed.max_completion_tokens > 0
              ? parsed.max_completion_tokens : 4096;
          const maxOut = Math.ceil(rawMax);
          const msgCount = Array.isArray(parsed.messages) ? parsed.messages.length : 1;
          const maximum = Math.ceil(
            (Buffer.byteLength(body) + 64 * msgCount + 256) * rate.inputPerMillion + maxOut * rate.outputPerMillion,
          );
          let reserved = 0;
          const response = await requestCompletion(
            endpoint, body, key, reqId,
            {
              ...hooks,
              async dispatchRequest(send) {
                await authorize();
                if (!local && (maximum <= 0 ? localState.remaining <= 0 : !reserve(maximum))) {
                  throw new TeachingError('evidence_limit', '本次教研模型调用超出剩余支出。');
                }
                if (!local && maximum > 0) {
                  await dailyReserve?.(maximum, false).catch(error => {
                    refund(maximum);
                    throw error;
                  });
                  reserved = maximum;
                } else if (local) {
                  await dailyReserve?.(0, true);
                }
                const invoke = () => (hooks.dispatchRequest ? hooks.dispatchRequest(send) : send());
                return dispatch ? dispatch(invoke) : invoke();
              },
            },
            provider,
            signal,
          );
          if (!('rejectedHttpStatus' in response) && reserved > 0) {
            const input = response.usage?.cache_total_input_tokens ?? response.usage?.prompt_tokens;
            const output = response.usage?.completion_tokens;
            if (input !== undefined && output !== undefined && input >= 0 && output >= 0) {
              const actual = Math.ceil(input * rate.inputPerMillion + output * rate.outputPerMillion);
              if (Number.isSafeInteger(actual) && actual >= 0 && actual < reserved) {
                refund(reserved - actual);
              }
            }
          }
          return response;
        };
        return Object.assign(transport, { ownsWatchdog: true });
      },
    };
  }

  return makeScope(state.remaining, {
    reserve: m => {
      if (m > state.remaining) return false;
      state.remaining -= m;
      state.spent += m;
      return true;
    },
    refund: m => {
      state.remaining += m;
      state.spent = Math.max(0, state.spent - m);
    },
    remaining: () => state.remaining,
  });
}

function projectSafeEvidenceText(fact: FactSnapshot): string {
  const raw = asRecord(fact.value);
  const parts: string[] = [];
  const push = (v: unknown) => {
    if (typeof v !== 'string') return;
    const clean = v.trim();
    if (clean && !isSpoilerMarkup(clean)) parts.push(clean);
  };
  push(raw.title ?? raw.canonicalName);
  push(raw.summary ?? raw.text ?? raw.markdown ?? raw.detail);
  for (const rawBlock of Array.isArray(raw.blocks) ? raw.blocks : []) {
    const body = asRecord(asRecord(rawBlock).body);
    if (body.kind === 'answer' || body.kind === 'rubric' || body.kind === 'solution') continue;
    push(body.text);
    push(body.latex);
    push(body.fallback);
    push(body.quote ?? body.citation);
    if (Array.isArray(body.items)) {
      for (const item of body.items) push(typeof item === 'string' ? item : asRecord(item).text);
    }
    if (Array.isArray(body.rows)) {
      for (const row of body.rows) {
        if (Array.isArray(row)) push(row.map(c => (typeof c === 'string' ? c.trim() : '')).filter(Boolean).join(' | '));
      }
    }
  }
  return parts.join('\n').slice(0, 12_000);
}

export type OpenedEvidenceRecord = Readonly<{
  id: FactId;
  rev: number;
  accessEpoch: string;
  openedChars: number;
  richKinds: readonly string[];
}>;

export type BoundedEvidenceReadOptions = {
  readonly db: Db;
  readonly purpose: ResearchPurpose;
  readonly allowedFacts: ReadonlyMap<FactId, FactSnapshot>;
  readonly maySend: ExternalSourceRecipient;
  readonly authorize: (tx: ReadTransaction) => Promise<void>;
  readonly maxOpens?: number;
  readonly maxTotalChars?: number;
  readonly onOpened?: (record: OpenedEvidenceRecord) => void;
};

/** Bounded read-only evidence inspection tool with per-call MAN-545 external source re-verification. */
export function createBoundedEvidenceReadTool(options: BoundedEvidenceReadOptions): ToolSpec {
  const host = studioHost(options.db);
  const guard = createStudioExternalSourceGuard(options.db);
  const maxOpens = Math.max(1, Math.min(8, options.maxOpens ?? 6));
  const maxTotal = Math.max(500, Math.min(MAX_EVIDENCE_TOTAL_CHARS, options.maxTotalChars ?? MAX_EVIDENCE_TOTAL_CHARS));
  let opens = 0;
  let charsRead = 0;
  const windows = new Map<string, ReturnType<typeof previewEvidence>>();

  return defineToolSpec({
    type: 'function',
    function: {
      name: 'inspect_background_evidence',
      description: '在获准资料目录内按需只读查看分段正文（支持按位置或短语定位，不写入任何事实）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' },
          start: { type: 'integer', minimum: 0 },
          length: { type: 'integer', minimum: 1, maximum: MAX_EVIDENCE_CHARS_PER_OPEN },
          query: { type: 'string', minLength: 1, maxLength: 160 },
        },
      },
    },
  }, {
    label: '只读查验获准资料',
    access: 'read',
    discoverable: false,
    journaled: false,
    guidedErrors: true,
    async execute(args, ctx) {
      ctx.signal?.throwIfAborted();
      if (opens >= maxOpens || maxTotal - charsRead < 4) {
        return guidedFailure('inspect_background_evidence', 'limit_exceeded', 'id');
      }
      const rawId = typeof args.id === 'string' ? args.id.trim() : '';
      if (!ulidExact.test(rawId)) return guidedFailure('inspect_background_evidence', 'invalid_args', 'id');
      const targetId = factId(rawId);
      const expected = options.allowedFacts.get(targetId);
      if (!expected) return guidedFailure('inspect_background_evidence', 'access_revoked', 'id');
      const length = typeof args.length === 'number' && Number.isSafeInteger(args.length)
        ? Math.min(MAX_EVIDENCE_CHARS_PER_OPEN, Math.max(4, args.length), maxTotal - charsRead)
        : Math.min(1200, maxTotal - charsRead);
      try {
        const verified = await host.snapshot(async tx => {
          await options.authorize(tx);
          const held = await listMemoryHolds(tx);
          if (held.has(targetId)) throw new RequestError(403, '资料已暂缓。', 'access_revoked');
          const reader = createAuthorizedFactReader(tx, options.purpose, options.maySend);
          const current = await readAvailable(() => reader.fact(targetId, { mode: 'following' }));
          if (
            !current || current.ref.rev !== expected.ref.rev || current.accessEpoch !== expected.accessEpoch ||
            isCuriosityIsolated(current) || !current.purpose.includes(options.purpose)
          ) throw new RequestError(409, '资料版本或授权已变化。', 'basis_stale');
          if (isRestrictedOfferingFact(current)) {
            throw new RequestError(403, '资料受隐私限制。', 'access_revoked');
          }
          return current;
        });
        if (guard.isExternalSource(verified)) {
          await guard.readScope(studioLearner, ctx.signal ? { signal: ctx.signal } : {}).read(async (tx, check) => {
            await guard.verifyFact(tx, verified, options.purpose, check, false, options.maySend);
          });
        }
        const text = projectSafeEvidenceText(verified);
        const key = `${verified.ref.id}:${verified.ref.rev}`;
        const prev = windows.get(key);
        const hasLocator = typeof args.start === 'number' || typeof args.query === 'string';
        const expandBudget = Math.min(MAX_EVIDENCE_CHARS_PER_OPEN, maxTotal - charsRead);
        const prevChars = prev ? prev.parts.reduce((sum, p) => sum + p.text.length, 0) : 0;
        if (prev && hasLocator && expandBudget <= prevChars) {
          return guidedFailure('inspect_background_evidence', 'limit_exceeded', 'length');
        }
        let win = prev && hasLocator
          ? expandEvidence(
              prev,
              text,
              typeof args.query === 'string' ? { ref: verified.ref.id, rev: verified.ref.rev, query: args.query }
                : { ref: verified.ref.id, rev: verified.ref.rev, start: Number(args.start) },
              expandBudget,
            )
          : previewEvidence({ ref: verified.ref.id, rev: verified.ref.rev }, text, length);
        if (!win.parts.length) win = previewEvidence({ ref: verified.ref.id, rev: verified.ref.rev }, text, length);
        windows.set(key, win);
        const openedChars = win.parts.reduce((sum, p) => sum + p.text.length, 0);
        opens += 1;
        charsRead += openedChars;
        const richKinds = extractRichBlockKinds(verified.value);
        options.onOpened?.({
          id: verified.ref.id, rev: verified.ref.rev, accessEpoch: verified.accessEpoch, openedChars, richKinds,
        });
        return {
          content: JSON.stringify({
            ok: true,
            id: verified.ref.id,
            rev: verified.ref.rev,
            type: verified.type,
            richKinds,
            reading: win,
            remainingOpens: maxOpens - opens,
          }),
        };
      } catch (error) {
        ctx.signal?.throwIfAborted();
        if (error instanceof RequestError && error.responseCode === 'basis_stale') {
          return guidedFailure('inspect_background_evidence', 'basis_stale', 'id');
        }
        return guidedFailure('inspect_background_evidence', 'access_revoked', 'id');
      }
    },
  });
}

export type SandboxCheckEntry = Readonly<{ expression: string; ran: boolean; passed?: boolean }>;
export type ReadOnlySandboxToolOptions = {
  readonly maxCalls?: number;
  readonly discoverable?: boolean;
  readonly verifier?: PythonCheckVerifier;
  readonly onChecked?: (entry: SandboxCheckEntry) => void;
};

/** Read-only AST-verified Python sandbox self-check tool (zero writes, zero network, hard call cap). */
export function createReadOnlySandboxTool(options: ReadOnlySandboxToolOptions = {}): ToolSpec {
  const maxCalls = Math.max(1, Math.min(4, options.maxCalls ?? 3));
  const verify = options.verifier ?? runIsolatedPythonCheck;
  let used = 0;

  return defineToolSpec({
    type: 'function',
    function: {
      name: 'run_sandbox',
      description: '在永久只读无网的 Python AST 沙箱内自验数值/逻辑断言（仅允许纯表达式，严禁写入或联网）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['expression'],
        properties: {
          expression: { type: 'string', minLength: 1, maxLength: 1500 },
        },
      },
    },
  }, {
    label: '只读沙箱自验',
    discoveryTopic: '数值与逻辑推导只读沙箱验算',
    access: 'read',
    discoverable: options.discoverable ?? true,
    journaled: false,
    guidedErrors: true,
    async execute(args, ctx) {
      ctx.signal?.throwIfAborted();
      if (used >= maxCalls) return guidedFailure('run_sandbox', 'limit_exceeded', 'expression');
      const expression = typeof args.expression === 'string' ? args.expression.trim() : '';
      if (!expression || expression.length > 1500) {
        return guidedFailure('run_sandbox', 'invalid_args', 'expression');
      }
      used += 1;
      const result = await verify(expression, ctx.signal);
      options.onChecked?.({
        expression, ran: result.ran, ...(result.passed !== undefined ? { passed: result.passed } : {}),
      });
      return {
        content: JSON.stringify({
          ok: result.ran,
          ran: result.ran,
          ...(result.passed !== undefined ? { passed: result.passed } : {}),
          ...(result.detail ? { detail: result.detail } : {}),
          remainingCalls: maxCalls - used,
        }),
      };
    },
  });
}

export type RestrictedSubagentRequest = {
  readonly task: string;
  readonly focusIds?: readonly string[];
  readonly maxMicros: number;
  readonly maxRounds?: number;
  readonly toolCallBudget?: number;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
};

export type RestrictedSubagentDeps = {
  readonly depth: number;
  readonly maxDepth?: number;
  readonly parentTools: readonly ToolSpec[];
  readonly parentBudget: BoundedMicroBudget;
  readonly provider: TeachingProvider;
  readonly routeId: string;
  readonly authorize: () => Promise<void>;
  readonly parentUsage?: UsageAggregator;
  readonly requestId?: string;
  readonly signal?: AbortSignal;
  readonly remainingParentRounds?: number;
  readonly remainingParentToolCalls?: number;
};

export type RestrictedSubagentOutcome = {
  readonly subagentId: string;
  readonly verdict: string;
  readonly verifiedEvidenceIds: readonly string[];
  readonly spentMicros: number;
  readonly allowedTools: readonly string[];
};

const SUBAGENT_TOOL_NAME = 'delegate_readonly_subagent';

/** Execute an isolated read-only subagent with strictly narrowed tools, depth, rounds, and micro-dollar budget. */
export async function runRestrictedResearchSubagent(
  request: RestrictedSubagentRequest,
  deps: RestrictedSubagentDeps,
): Promise<RestrictedSubagentOutcome> {
  const maxDepth = Math.min(MAX_SUBAGENT_DEPTH, Math.max(1, deps.maxDepth ?? MAX_SUBAGENT_DEPTH));
  if (deps.depth >= maxDepth) {
    throw new RequestError(403, '受限子代理已达最大递归深度，禁止嵌套派生。', 'subagent_depth_exceeded');
  }
  const readOnlySpecs = deps.parentTools.filter(
    spec => spec.access === 'read' && spec.name !== SUBAGENT_TOOL_NAME,
  );
  if (!readOnlySpecs.length) {
    throw new RequestError(403, '缺少可供受限子代理继承的只读工具。', 'subagent_no_readonly_tools');
  }
  const local = isLocalZeroCostProvider(deps.provider);
  const parentRemaining = deps.parentBudget.remainingMicros();
  if (!local && parentRemaining <= 0) {
    throw new RequestError(409, '父任务剩余预算不足，无法派生子代理。', 'faculty_budget_exhausted');
  }
  const requestedMicros = Number.isFinite(request.maxMicros) ? Math.floor(request.maxMicros) : 0;
  if (!local && requestedMicros <= 0) {
    throw new RequestError(400, '子代理预算必须为正整数微美元。', 'invalid_subagent_budget');
  }
  // Strictly clamp to parent remaining micros; a subagent can never amplify budget.
  const childBudget = deps.parentBudget.childScope(Math.min(requestedMicros, parentRemaining));
  const maxRounds = Math.max(
    1,
    Math.min(request.maxRounds ?? 2, deps.remainingParentRounds ?? MAX_SUBAGENT_ROUNDS, MAX_SUBAGENT_ROUNDS),
  );
  const toolCallBudget = Math.max(
    1,
    Math.min(
      request.toolCallBudget ?? 2,
      deps.remainingParentToolCalls ?? MAX_SUBAGENT_TOOL_CALLS,
      MAX_SUBAGENT_TOOL_CALLS,
    ),
  );
  const maxTokens = Math.max(256, Math.min(request.maxTokens ?? 1024, MAX_SUBAGENT_TOKENS));
  const timeoutMs = Math.max(1000, Math.min(request.timeoutMs ?? 15_000, MAX_SUBAGENT_TIMEOUT_MS));
  const registry = new ToolRegistry({ specs: readOnlySpecs, toolSurface: { kind: 'progressive', archive: false } });
  const allowedTools = readOnlySpecs.map(s => s.name);
  const transport = childBudget.createTransport({ routeId: deps.routeId, authorize: deps.authorize });
  const result = await runSubagent({
    id: 'wave-c-readonly-subagent',
    maxRounds,
    maxModelCalls: maxRounds,
    toolCallBudget,
    strictToolBudget: true,
    parallelToolCalls: false,
    maxNudges: 0,
    maxContinuations: 0,
    maxMidFlowRetries: 0,
    maxTokens,
    buildInitialMessages: () => [
      { role: 'system', content: RESTRICTED_SUBAGENT_SYSTEM_PROMPT },
      {
        role: 'user',
        content: JSON.stringify({
          task: request.task.slice(0, 600),
          focusIds: (request.focusIds ?? []).slice(0, 8),
        }),
      },
    ],
    wrapUpInstruction: RESTRICTED_SUBAGENT_WRAP_UP,
    finalize: state => {
      const trimmed = state.lastText.trim();
      const body = /^`{3}(?:json)?\s*([\s\S]*?)\s*`{3}$/i.exec(trimmed)?.[1] ?? trimmed;
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        const verdict = trimmedStr(parsed.verdict) || trimmed.slice(0, 400);
        const ids = Array.isArray(parsed.verifiedEvidenceIds)
          ? parsed.verifiedEvidenceIds
            .filter((v): v is string => typeof v === 'string' && ulidExact.test(v))
            .slice(0, 8)
          : [];
        return { verdict, verifiedEvidenceIds: ids };
      } catch {
        return { verdict: trimmed.slice(0, 400) || 'no_verdict', verifiedEvidenceIds: [] as string[] };
      }
    },
  }, request, {
    provider: deps.provider,
    maxRetries: 0,
    parentTools: registry,
    allowedTools,
    budget: { maxRounds, toolCallBudget, maxTokens, timeoutMs },
    transport,
    ...(deps.parentUsage ? { parentUsage: deps.parentUsage } : {}),
    ...(deps.requestId ? { requestId: deps.requestId } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  return {
    subagentId: result.subagentId,
    verdict: result.output.verdict,
    verifiedEvidenceIds: result.output.verifiedEvidenceIds,
    spentMicros: childBudget.spentMicros(),
    allowedTools,
  };
}

/** Expose restricted read-only subagent as a bounded discoverable tool for parent research skills. */
export function createRestrictedSubagentTool(
  deps: Omit<RestrictedSubagentDeps, 'depth'> & {
    readonly maxInvocations?: number;
    readonly onInvoked?: (outcome: RestrictedSubagentOutcome) => void;
  },
): ToolSpec {
  const maxInvocations = Math.max(1, Math.min(2, deps.maxInvocations ?? 1));
  let calls = 0;

  return defineToolSpec({
    type: 'function',
    function: {
      name: SUBAGENT_TOOL_NAME,
      description: '派生永久只读受限子代理核查单条假设（严格继承剩余预算与只读权限，不可写入或联网）。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['task'],
        properties: {
          task: { type: 'string', minLength: 4, maxLength: 600 },
          focusIds: { type: 'array', maxItems: 8, items: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' } },
          maxMicros: { type: 'integer', minimum: 0, maximum: 5_000_000 },
        },
      },
    },
  }, {
    label: '派生只读核验子代理',
    discoveryTopic: '复杂假设的只读子代理隔离核验',
    access: 'read',
    discoverable: true,
    journaled: false,
    guidedErrors: true,
    async execute(args, ctx) {
      ctx.signal?.throwIfAborted();
      if (calls >= maxInvocations) return guidedFailure(SUBAGENT_TOOL_NAME, 'limit_exceeded', 'task');
      const task = typeof args.task === 'string' ? args.task.trim() : '';
      if (!task) return guidedFailure(SUBAGENT_TOOL_NAME, 'invalid_args', 'task');
      const focusIds = Array.isArray(args.focusIds)
        ? args.focusIds.filter((v): v is string => typeof v === 'string' && ulidExact.test(v)).slice(0, 8)
        : [];
      const requested = typeof args.maxMicros === 'number' && Number.isSafeInteger(args.maxMicros)
        ? args.maxMicros
        : Math.floor(deps.parentBudget.remainingMicros() / 2);
      calls += 1;
      try {
        const outcome = await runRestrictedResearchSubagent({
          task, focusIds, maxMicros: requested,
        }, { ...deps, depth: 0, ...(ctx.signal ? { signal: ctx.signal } : {}) });
        deps.onInvoked?.(outcome);
        return { content: JSON.stringify({ ok: true, ...outcome }) };
      } catch (error) {
        ctx.signal?.throwIfAborted();
        if (error instanceof RequestError && error.responseCode === 'faculty_budget_exhausted') {
          return guidedFailure(SUBAGENT_TOOL_NAME, 'limit_exceeded', 'maxMicros');
        }
        return guidedFailure(SUBAGENT_TOOL_NAME, 'access_revoked', 'task');
      }
    },
  });
}

export type BoundedSkillRuntimeDeps = {
  readonly db: Db;
  readonly triggerSource: ResearchTriggerSource;
  readonly provider: BackgroundLlmProvider & { readonly activeProviderId?: string };
  readonly budgetUsd: number;
  readonly allowedFacts: ReadonlyMap<FactId, FactSnapshot>;
  readonly maySend: ExternalSourceRecipient;
  readonly reserveSpend?: FacultySpendReservation;
  readonly sandboxVerifier?: PythonCheckVerifier;
  readonly expectedWatermark?: string;
  readonly parentUsage?: UsageAggregator;
  readonly remainingParentRounds?: number;
  readonly remainingParentToolCalls?: number;
  readonly requestId: string;
  readonly signal?: AbortSignal;
};

/** Build shared authorize hook + MAN-545 external guard + read-only bounded toolset for C1 skills. */
export function createBoundedResearchToolset(deps: BoundedSkillRuntimeDeps) {
  const host = studioHost(deps.db);
  const purpose = resolveResearchPurpose(deps.triggerSource);
  const maySend: ExternalSourceRecipient = deps.maySend ?? (() => false);
  const routeId = deps.provider.activeProviderId ?? 'default';
  const reserve = deps.triggerSource === 'background_cruise'
    ? (deps.reserveSpend ?? openFacultyBudget(deps.db, deps.budgetUsd).reserve)
    : undefined;
  const budget = createRemainingMicroBudget(deps.budgetUsd, reserve);
  const usageAggregator = deps.parentUsage ?? new UsageAggregator(deps.provider.model ?? 'default');
  const remainingParentRounds = deps.remainingParentRounds ?? MAX_SUBAGENT_ROUNDS;
  const remainingParentToolCalls = deps.remainingParentToolCalls ?? MAX_SUBAGENT_TOOL_CALLS;
  let boundWatermark = deps.expectedWatermark;
  const openedEvidence: OpenedEvidenceRecord[] = [];
  const sandboxChecks: { readonly expression: string; readonly ran: boolean; readonly passed?: boolean }[] = [];
  const subagentOutcomes: RestrictedSubagentOutcome[] = [];
  const sources = agentSources(deps.allowedFacts.values());
  const guard = createStudioExternalSourceGuard(deps.db);
  const externalFacts = [...deps.allowedFacts.values()].filter(f => guard.isExternalSource(f));

  const authorizeTx = async (tx: ReadTransaction, expectedWatermark?: string) => {
    deps.signal?.throwIfAborted();
    if (deps.triggerSource === 'background_cruise') {
      const blocked = await backgroundBlock(tx);
      if (blocked) throw new RequestError(409, '后台教研已暂停或让路。', blocked);
    }
    if (expectedWatermark !== undefined && expectedWatermark !== await deletionWatermark(tx)) {
      throw new RequestError(409, '学习依据已变更。', 'basis_stale');
    }
    if (sources.length) await checkAgentSources(tx, sources);
    const held = await listMemoryHolds(tx);
    for (const s of sources) {
      if (held.has(s.id)) throw new RequestError(409, '学习依据已暂缓。', 'basis_stale');
    }
  };
  const authorizeRemoteAndTx = async (expectedWatermark?: string) => {
    if (externalFacts.length) {
      await guard.readScope(studioLearner, deps.signal ? { signal: deps.signal } : {}).read(async (tx, check) => {
        for (const fact of externalFacts) {
          await guard.verifyFact(tx, fact, purpose, check, false, maySend);
        }
      });
    }
    await host.snapshot(tx => authorizeTx(tx, expectedWatermark ?? boundWatermark));
  };

  const evidenceRead = createBoundedEvidenceReadTool({
    db: deps.db, purpose, allowedFacts: deps.allowedFacts, maySend,
    authorize: tx => authorizeTx(tx, boundWatermark),
    onOpened: rec => openedEvidence.push(rec),
  });
  const sandbox = createReadOnlySandboxTool({
    discoverable: true,
    ...(deps.sandboxVerifier ? { verifier: deps.sandboxVerifier } : {}),
    onChecked: entry => sandboxChecks.push(entry),
  });
  const providerObj: TeachingProvider = {
    baseUrl: deps.provider.baseUrl,
    ...(deps.provider.protocol ? { protocol: deps.provider.protocol } : {}),
    ...(deps.provider.apiKey ? { apiKey: deps.provider.apiKey } : {}),
    ...(deps.provider.model ? { model: deps.provider.model } : {}),
  };
  const subagent = createRestrictedSubagentTool({
    parentTools: [evidenceRead, sandbox],
    parentBudget: budget,
    provider: providerObj,
    routeId,
    authorize: () => authorizeRemoteAndTx(boundWatermark),
    parentUsage: usageAggregator,
    remainingParentRounds,
    remainingParentToolCalls,
    requestId: deps.requestId,
    ...(deps.signal ? { signal: deps.signal } : {}),
    onInvoked: out => subagentOutcomes.push(out),
  });

  return {
    purpose,
    sources,
    budget,
    usageAggregator,
    evidenceRead,
    sandbox,
    subagent,
    discoverable: [sandbox, subagent] as readonly ToolSpec[],
    openedEvidence,
    sandboxChecks,
    subagentOutcomes,
    authorizeTx,
    authorizeRemoteAndTx,
    transportFor: (expectedWatermark?: string) => {
      if (expectedWatermark !== undefined) boundWatermark = expectedWatermark;
      return budget.createTransport({
        routeId, authorize: () => authorizeRemoteAndTx(expectedWatermark ?? boundWatermark),
      });
    },
  };
}

/** Execute MaintenanceSkill over bounded read-only evidence with MAN-524 8/3 & 24/6 caps and effect replay. */
export async function runBoundedMaintenanceSkill(
  context: KnowledgeMaintenanceContext,
  deps: BoundedSkillRuntimeDeps & { readonly basisDigest: string; readonly reduced?: boolean },
): Promise<{
  readonly status: 'completed' | 'no_action' | 'skipped';
  readonly proposal?: KnowledgeMaintenanceProposal;
  readonly usage?: AuthoringUsage;
  readonly openedEvidence: readonly OpenedEvidenceRecord[];
  readonly sandboxChecks: readonly { readonly expression: string; readonly ran: boolean; readonly passed?: boolean }[];
  readonly subagentOutcomes: readonly RestrictedSubagentOutcome[];
  readonly spentMicros: number;
  readonly reason?: string;
}> {
  const host = studioHost(deps.db);
  const purpose = resolveResearchPurpose(deps.triggerSource);
  const { held, watermark } = await host.snapshot(async tx => ({
    held: await listMemoryHolds(tx),
    watermark: await deletionWatermark(tx),
  }));
  // Strictly strip any concept/page/signal/catalog ID held or not granted the resolved purpose.
  const permittedIds = new Set<string>();
  for (const [id, fact] of deps.allowedFacts) {
    if (!held.has(id) && fact.purpose.includes(purpose) && !isCuriosityIsolated(fact)) {
      permittedIds.add(id);
    }
  }
  const filtered: KnowledgeMaintenanceContext = {
    currentDate: context.currentDate,
    concepts: context.concepts.filter(c => permittedIds.has(c.id)),
    edges: context.edges.filter(e => permittedIds.has(e.fromId) && permittedIds.has(e.toId)),
    recentSignals: context.recentSignals.filter(s => permittedIds.has(s.id)),
    ...(context.textbookPages ? { textbookPages: context.textbookPages.filter(p => permittedIds.has(p.id)) } : {}),
    ...(context.orphanTextbookPages
      ? { orphanTextbookPages: context.orphanTextbookPages.filter(p => permittedIds.has(p.id)) }
      : {}),
    ...(context.evidenceCatalog
      ? { evidenceCatalog: context.evidenceCatalog.filter(e => permittedIds.has(e.id)) }
      : {}),
  };
  const focused = focusMaintenanceSnapshot(filtered, deps.reduced === true);
  if (!focused.concepts.length && !focused.orphanTextbookPages?.length) {
    return {
      status: 'skipped', reason: 'no_authorized_subjects',
      openedEvidence: [], sandboxChecks: [], subagentOutcomes: [], spentMicros: 0,
    };
  }
  const allowedSub = new Map<FactId, FactSnapshot>();
  for (const [id, fact] of deps.allowedFacts) if (permittedIds.has(id)) allowedSub.set(id, fact);
  const toolset = createBoundedResearchToolset({
    ...deps,
    allowedFacts: allowedSub,
    expectedWatermark: deps.expectedWatermark ?? watermark,
    remainingParentRounds: deps.remainingParentRounds ?? MAX_SUBAGENT_ROUNDS,
    remainingParentToolCalls: deps.remainingParentToolCalls ?? MAX_SUBAGENT_TOOL_CALLS,
  });
  const signal = deps.signal ?? new AbortController().signal;

  let dispatched = false;
  const baseTransport = toolset.transportFor(deps.expectedWatermark ?? watermark);
  const trackedTransport: CompletionTransport = (...args) => {
    dispatched = true;
    return baseTransport(...args);
  };
  const runCore = async () => {
    const invoked = () => runBackgroundSkill(MaintenanceSkill, focused, {
      provider: deps.provider,
      requestId: deps.requestId,
      signal,
      evidenceRead: toolset.evidenceRead,
      discoverable: toolset.discoverable,
      transport: trackedTransport,
    }, toolset.usageAggregator);
    if (deps.triggerSource === 'background_cruise') {
      return schedule_agent_job.execute(deps.db, {
        skillId: MaintenanceSkill.id, basisDigest: deps.basisDigest, sources: toolset.sources, signal,
      }, () => invoked(), res => res.output.shouldAct === true);
    }
    await toolset.authorizeRemoteAndTx(deps.expectedWatermark ?? watermark);
    return invoked();
  };

  let invokeError: unknown;
  try {
    const eff = await runEffect(deps.db, {
      learner: studioLearner,
      ownerKind: 'session',
      ownerId: stableId('wave-c-maint-owner'),
      stepKey: stableId('wave-c-maint', deps.requestId, deps.basisDigest),
      label: 'wave-c-bounded-maintenance-v1',
      input: { basisDigest: deps.basisDigest, purpose, triggerSource: deps.triggerSource },
      cancelUnsent: () => !dispatched,
    }, async () => {
      try {
        const res = await runCore();
        const usage = toolset.subagentOutcomes.length ? toolset.usageAggregator.finish() : res.usage;
        return JSON.parse(JSON.stringify({ proposal: res.output, usage })) as Json;
      } catch (err) {
        invokeError = err;
        throw err;
      }
    }, async tx => {
      if (deps.triggerSource === 'background_cruise') {
        const block = await backgroundBlock(tx);
        if (block) throw new RequestError(409, '后台整理已暂停。', block);
      }
      await checkAgentSources(tx, toolset.sources);
    });
    if (eff.kind !== 'done') {
      const reason = invokeError !== undefined
        ? (quietReason(invokeError) ?? (invokeError instanceof AgentError ? invokeError.code : undefined)
          ?? (invokeError instanceof TeachingError ? invokeError.code : undefined))
        : undefined;
      if (invokeError !== undefined && !reason) throw invokeError;
      return {
        status: 'skipped', reason: reason ?? 'effect_pending',
        openedEvidence: toolset.openedEvidence, sandboxChecks: toolset.sandboxChecks,
        subagentOutcomes: toolset.subagentOutcomes, spentMicros: toolset.budget.spentMicros(),
      };
    }
    const { proposal, usage } = eff.result as unknown as {
      proposal: KnowledgeMaintenanceProposal;
      usage: AuthoringUsage;
    };
    return {
      status: proposal.shouldAct ? 'completed' : 'no_action',
      proposal, usage,
      openedEvidence: toolset.openedEvidence,
      sandboxChecks: toolset.sandboxChecks,
      subagentOutcomes: toolset.subagentOutcomes,
      spentMicros: toolset.budget.spentMicros(),
    };
  } catch (error) {
    const reason = quietReason(error) ?? (error instanceof AgentError ? error.code : undefined)
      ?? (error instanceof TeachingError ? error.code : undefined);
    if (reason) {
      return {
        status: 'skipped', reason,
        openedEvidence: toolset.openedEvidence, sandboxChecks: toolset.sandboxChecks,
        subagentOutcomes: toolset.subagentOutcomes, spentMicros: toolset.budget.spentMicros(),
      };
    }
    throw error;
  }
}

/** Execute bounded classroom prep with strict trigger-source purpose arbitration (background vs learner). */
export async function runBoundedClassroomPrep(
  params: Readonly<{
    topic: string;
    minutes: number;
    conceptId?: string;
    rationale?: string;
    isDay1FirstLesson?: boolean;
    maxBlocks?: number;
    basisDigest: string;
    catalog: readonly BoundedClassroomEvidenceItem[];
  }>,
  deps: BoundedSkillRuntimeDeps,
): Promise<{
  readonly status: 'prepared' | 'no_action' | 'skipped';
  readonly purpose: ResearchPurpose;
  readonly output?: BoundedClassroomPrepOutput;
  readonly usage?: AuthoringUsage;
  readonly openedEvidence: readonly OpenedEvidenceRecord[];
  readonly sandboxChecks: readonly { readonly expression: string; readonly ran: boolean; readonly passed?: boolean }[];
  readonly subagentOutcomes: readonly RestrictedSubagentOutcome[];
  readonly spentMicros: number;
  readonly reason?: string;
}> {
  const host = studioHost(deps.db);
  const purpose = resolveResearchPurpose(deps.triggerSource);
  const allowedSub = new Map<FactId, FactSnapshot>();
  const { held, watermark } = await host.snapshot(async tx => ({
    held: await listMemoryHolds(tx),
    watermark: await deletionWatermark(tx),
  }));
  for (const [id, fact] of deps.allowedFacts) {
    if (!held.has(id) && fact.purpose.includes(purpose) && !isCuriosityIsolated(fact)) {
      allowedSub.set(id, fact);
    }
  }
  const safeCatalog = params.catalog.filter(item => allowedSub.has(factId(item.id)));
  const safeConceptId = params.conceptId && allowedSub.has(factId(params.conceptId)) ? params.conceptId : undefined;
  if (!safeCatalog.length && !safeConceptId) {
    return {
      status: 'skipped', purpose, reason: 'no_authorized_subjects',
      openedEvidence: [], sandboxChecks: [], subagentOutcomes: [], spentMicros: 0,
    };
  }
  const activeWatermark = deps.expectedWatermark ?? watermark;
  const toolset = createBoundedResearchToolset({
    ...deps,
    allowedFacts: allowedSub,
    expectedWatermark: activeWatermark,
    remainingParentRounds: deps.remainingParentRounds ?? MAX_SUBAGENT_ROUNDS,
    remainingParentToolCalls: deps.remainingParentToolCalls ?? MAX_SUBAGENT_TOOL_CALLS,
  });
  const signal = deps.signal ?? new AbortController().signal;

  const runCore = async () => {
    const invoked = () => runBoundedClassroomPrepWithAgent({
      triggerSource: deps.triggerSource,
      topic: params.topic,
      minutes: params.minutes,
      ...(safeConceptId ? { conceptId: safeConceptId } : {}),
      ...(params.rationale ? { rationale: params.rationale } : {}),
      ...(params.isDay1FirstLesson !== undefined ? { isDay1FirstLesson: params.isDay1FirstLesson } : {}),
      ...(params.maxBlocks !== undefined ? { maxBlocks: params.maxBlocks } : {}),
      evidenceCatalog: safeCatalog,
    }, {
      provider: deps.provider,
      requestId: deps.requestId,
      signal,
      evidenceRead: toolset.evidenceRead,
      discoverable: toolset.discoverable,
      transport: toolset.transportFor(activeWatermark),
    });
    if (deps.triggerSource === 'background_cruise') {
      return schedule_agent_job.execute(deps.db, {
        skillId: 'classroom-prep-bounded-v1', basisDigest: params.basisDigest, sources: toolset.sources, signal,
      }, () => invoked(), res => res.output.shouldAct === true);
    }
    await toolset.authorizeRemoteAndTx(activeWatermark);
    return invoked();
  };

  try {
    const res = await runCore();
    if (toolset.subagentOutcomes.length) toolset.usageAggregator.addRaw(res.usage);
    const usage = toolset.subagentOutcomes.length ? toolset.usageAggregator.finish() : res.usage;
    return {
      status: res.output.shouldAct ? 'prepared' : 'no_action',
      purpose,
      output: res.output,
      usage,
      openedEvidence: toolset.openedEvidence,
      sandboxChecks: toolset.sandboxChecks,
      subagentOutcomes: toolset.subagentOutcomes,
      spentMicros: toolset.budget.spentMicros(),
    };
  } catch (error) {
    const reason = quietReason(error) ?? (error instanceof AgentError ? error.code : undefined)
      ?? (error instanceof TeachingError ? error.code : undefined);
    if (reason) {
      return {
        status: 'skipped', purpose, reason,
        openedEvidence: toolset.openedEvidence, sandboxChecks: toolset.sandboxChecks,
        subagentOutcomes: toolset.subagentOutcomes, spentMicros: toolset.budget.spentMicros(),
      };
    }
    throw error;
  }
}
