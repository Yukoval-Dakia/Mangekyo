import {
  isExternalSourceTransientError, isFactUnavailable, type DurableJobManager, type FactSnapshot, type Json,
} from '@mangekyo/kernel/host-api';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import { UsageAggregator, type AgentUsage } from '@mangekyo/executor-agent-platform';
import { TextbookAuthoringValidationError } from '@mangekyo/module-content/views/textbook-authoring';
import { clientRequest, RequestError } from '../core/identity.ts';
import { isRecord } from './research-shared.ts';
import { agentSources, isQuietCode, quietReason, schedule_agent_job, type AgentSource } from './schedule-agent-job.ts';

// Bind the internal enqueue to the kernel manager, before wrapping the public start method.
export const maintenanceQueue = (jobs: DurableJobManager) => (input: Record<string, unknown>) =>
  schedule_agent_job.enqueue(jobs, 'research_maintenance', input);
export type MaintenanceJobs = DurableJobManager & { readonly enqueueMaintenance?: ReturnType<typeof maintenanceQueue> };

export function maintenanceMode(input: Record<string, unknown>, automatic = false) {
  const { force, retryBootstrap } = input;
  if (Object.keys(input).some(key => !['force', 'retryBootstrap', 'requestId'].includes(key)) ||
      (force !== undefined && typeof force !== 'boolean') ||
      (retryBootstrap !== undefined && typeof retryBootstrap !== 'boolean') ||
      (automatic && (force || retryBootstrap)) || (force && retryBootstrap)) return;
  return retryBootstrap ? 'retry' : automatic || force === false ? 'automatic' : 'manual';
}

export function prepareMaintenance(input: Record<string, unknown>, automatic = false) {
  const mode = maintenanceMode(input, automatic);
  if (!mode) throw new RequestError(400, '请选择一种维护方式。', 'invalid_field');
  const requestId = input.requestId === undefined ? undefined : clientRequest(input.requestId);
  if (requestId && /^auto-maint-\d+$/.test(requestId)) throw new RequestError(409, '维护请求不一致。');
  return {
    force: mode === 'manual',
    ...(mode === 'retry' && { retryBootstrap: true }),
    ...(requestId && { requestId }),
  };
}

/** A step checks only the facts it actually read or published, plus its job trigger and goal. */
export type MaintenanceBasis = readonly FactSnapshot[];

export function maintenanceFailure(error: unknown, external = false) {
  const quiet = quietReason(error);
  if (quiet) return quiet;
  let code = error instanceof RequestError ? error.responseCode : undefined;
  for (let depth = 0; depth < 8 && error instanceof Error; depth++, error = error.cause) {
    if (external && isExternalSourceTransientError(error)) return 'source_unconfirmed';
    if (external && isFactUnavailable(error)) return 'source_withdrawn';
    if (error instanceof TeachingError) code = error.code;
  }
  return code ?? 'model_failed';
}

export const maintenanceAdmissionBlocked = (code: string) =>
  ['source_withdrawn', 'source_unconfirmed', 'cloud_price_unavailable', 'faculty_budget_exhausted'].includes(code);

export const maintenanceBasisFacts = (
  snapshots: ReadonlyMap<string, FactSnapshot>, ids: Iterable<string>,
): MaintenanceBasis => {
  const unique = [...new Set(ids)];
  const facts = unique.map(id => snapshots.get(id)).filter((fact): fact is FactSnapshot => fact !== undefined);
  if (facts.length !== unique.length) throw new RequestError(409, '学习依据已变更。', 'basis_stale');
  return facts;
};

export const mergeBasisFacts = (...groups: readonly MaintenanceBasis[]): MaintenanceBasis => {
  const facts = new Map<string, FactSnapshot>();
  for (const group of groups) for (const fact of group) facts.set(`${fact.ref.id}:${fact.ref.rev}:${fact.accessEpoch}`, fact);
  return [...facts.values()];
};

export const publishErrorCode = (error: unknown) =>
  error instanceof TextbookAuthoringValidationError ? error.code :
  error instanceof RequestError && error.responseCode ? error.responseCode : error instanceof Error ? error.name : 'unknown';

/** Per-run failure, stop and usage ledger shared across sequential maintenance steps. */
export class MaintenanceStepState {
  readonly receipts: AgentUsage[] = [];
  readonly failureCodes: string[] = [];
  sourceFailure: RequestError | undefined;
  stopped = false;
  haltCode: string | undefined;

  constructor(
    private readonly jobSources: readonly AgentSource[],
    private readonly goalSource?: AgentSource,
  ) {}

  sourcesFor(basis: MaintenanceBasis): AgentSource[] {
    return [...agentSources(basis), ...this.jobSources, ...(this.goalSource ? [this.goalSource] : [])];
  }

  captureUsage(result: Json): AgentUsage | undefined {
    if (!isRecord(result) || !isRecord(result.usage)) return undefined;
    const usage = result.usage as AgentUsage;
    this.receipts.push(usage);
    return usage;
  }

  aggregateUsage(model: string): AgentUsage {
    const total = new UsageAggregator(model, 0);
    for (const receipt of this.receipts) total.addRaw(receipt);
    return total.finish(this.receipts.reduce((sum, item) => sum + item.durationMs, 0));
  }

  recordFailureCode(code: string) {
    if (code && !this.failureCodes.includes(code)) this.failureCodes.push(code);
  }

  failCode(code: string, message = '学习依据或后台状态已变更。', error?: unknown) {
    this.recordFailureCode(code);
    this.stopped = true;
    this.haltCode ??= code;
    if (!this.sourceFailure && (isQuietCode(code) || code === 'effect_outcome_unknown'))
      this.sourceFailure = error instanceof RequestError ? error : new RequestError(409, message, code);
  }

  failStep(error: unknown, fallback = 'step_failed') {
    const code = quietReason(error) ?? (error instanceof RequestError ? error.responseCode : undefined)
      ?? publishErrorCode(error) ?? fallback;
    this.recordFailureCode(code || fallback);
    if (isQuietCode(code) || code === 'effect_outcome_unknown') {
      this.stopped = true;
      this.haltCode ??= code;
      this.sourceFailure ??= error instanceof RequestError ? error : new RequestError(409, '学习依据已变更。', code);
    }
  }

  failExternal(error: RequestError) {
    this.sourceFailure = error;
    this.stopped = true;
    this.haltCode ??= error.responseCode ?? 'basis_stale';
  }
}
