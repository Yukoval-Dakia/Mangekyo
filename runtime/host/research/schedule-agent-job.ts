import {
  enqueueWork, listEffectRows, listFactsStatus, patchEffectResult, readDurableJobRequest, recordCompletedEffect,
  type Db, type DurableJobHandler, type DurableJobManager, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { facultyModelBudget } from '../core/faculty-model-budget.ts';
import { backgroundBlock, openFacultyBudget } from './faculty-budget.ts';
import { RequestError, stableId, studioHost } from '../core/identity.ts';

export { backgroundBlock, examTaper } from './faculty-budget.ts';

export type AgentSource = { id: string; rev: number; epoch: string };
export function agentSources(facts: Iterable<FactSnapshot>) {
  return Array.from(facts, f => ({ id: f.ref.id as string, rev: f.ref.rev, epoch: f.accessEpoch as string }));
}

export async function checkAgentSources(tx: ReadTransaction, sources: readonly AgentSource[]) {
  const rows = await listFactsStatus(tx, sources.map(s => s.id));
  const live = new Map(rows.map(r => [String(r.id), r]));
  if (sources.some(s => {
    const row = live.get(s.id);
    return !row || row.retractedRev || row.currentRev !== s.rev || row.accessEpoch !== s.epoch;
  })) throw new RequestError(409, '学习依据已变更。', 'basis_stale');
}

const quiet = new Set([
  'faculty_budget_exhausted', 'care_paused', 'exam_taper', 'yielded_to_foreground', 'research_disabled',
  'basis_stale', 'circuit_breaker_open', 'provider_not_authorized',
  'cloud_price_unavailable', 'source_unconfirmed', 'source_withdrawn',
]);
export const isQuietCode = (code: string) => quiet.has(code);
export function quietReason(error: unknown): string | undefined {
  for (let i = 0; i < 10 && error instanceof Error; i++, error = error.cause) {
    const code = (error as RequestError).responseCode ?? (error as { code?: string }).code;
    if (code && quiet.has(code)) return code;
  }
  return undefined;
}

type AgentStep = {
  skillId: string;
  retryBootstrap?: boolean;
  basisDigest: string;
  signal: AbortSignal;
  sources?: readonly AgentSource[];
  check?: (tx: ReadTransaction) => Promise<void>;
};

function usefulOutput(value: unknown): boolean {
  if (value == null || value === false || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value !== 'object') return true;
  const record = value as Record<string, unknown>;
  if ('output' in record) return usefulOutput(record.output);
  if ('proposal' in record) return usefulOutput(record.proposal);
  if (record.shouldAct === false) return false;
  if ('proposals' in record && Array.isArray(record.proposals)) return record.proposals.length > 0;
  if ('verdict' in record) return record.verdict !== 'rework';
  return true;
}

// Only the Temporal activity owns execution. This ledger stores outcomes, never a lease or a retry cursor.
async function execute<T>(
  db: Db, step: AgentStep, invoke: (signal: AbortSignal) => Promise<T>, useful: (value: T) => boolean = usefulOutput,
) {
  const host = studioHost(db);
  const key = { ownerId: stableId('agent-circuit', step.skillId), label: 'agent-strikes-v1', stepKey: stableId(step.basisDigest) };
  const strikes = async (tx: ReadTransaction) => {
    const [row] = await listEffectRows(tx, { ...key, limit: 1 });
    return (row?.result as { strikes: number } | undefined)?.strikes;
  };
  const record = (success: boolean) => host.lockedTx(async tx => {
    const prior = await strikes(tx);
    if (success && !prior) return;
    const result = { strikes: success ? 0 : Math.min(3, (prior ?? 0) + 1) };
    if (prior !== undefined) await patchEffectResult(tx, key, result);
    else await tx.withLearnerWrite(tick => recordCompletedEffect(tx, tick, { ...key, ownerKind: 'session', input: {}, result }));
  });
  const controller = new AbortController();
  const signal = AbortSignal.any([step.signal, controller.signal]);
  const check = async (tx: ReadTransaction) => {
    signal.throwIfAborted();
    const reason = await backgroundBlock(tx);
    if (reason) throw new RequestError(409, '后台整理已暂停。', reason);
    if (step.sources) await checkAgentSources(tx, step.sources);
    await step.check?.(tx);
  };
  await host.snapshot(async tx => {
    await check(tx);
    if (!step.retryBootstrap && (await strikes(tx) ?? 0) >= 3)
      throw new RequestError(409, '等待新的学习依据。', 'circuit_breaker_open');
  });
  // Same-worker preemption is synchronous via the Temporal lane signal. Also observe changes committed by other workers.
  let checking = false;
  const timer = setInterval(() => {
    if (checking || signal.aborted) return;
    checking = true;
    void host.snapshot(check).catch(error => controller.abort(error)).finally(() => { checking = false; });
  }, 80);
  try {
    signal.throwIfAborted();
    const result = await invoke(signal);
    await host.snapshot(check);
    signal.throwIfAborted();
    await record(useful(result));
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    const reason = quietReason(error);
    if (reason) throw new RequestError(409, '后台整理已暂停。', reason);
    await record(false);
    throw error;
  } finally {
    clearInterval(timer);
  }
}

export const FACULTY_PREP_JOB_KIND = 'faculty_classroom_prep';
// Only enqueue can supply this envelope. prepare consumes it before the kernel persists the job.
const scheduledPrep = Symbol('scheduledPrep');
export function readScheduledPrep(raw: Record<string, unknown> & { [scheduledPrep]?: Record<string, unknown> }) {
  const input = raw[scheduledPrep];
  if (!input) throw new RequestError(403, '请从后台巡航发起此任务。');
  return input;
}

type JobKind = 'research_maintenance' | 'faculty_child' | typeof FACULTY_PREP_JOB_KIND | 'textbook_generate';
type Job = Pick<Parameters<DurableJobHandler['run']>[0], 'id' | 'input'>;
async function admit(db: Db, jobs: DurableJobManager, job: Job) {
  if (!Array.isArray(job.input.sources)) return true;
  try {
    await studioHost(db).snapshot(tx => checkAgentSources(tx, job.input.sources as AgentSource[]));
    return true;
  } catch (error) {
    if (quietReason(error) !== 'basis_stale') throw error;
    await jobs.cancel(job.id);
    return false;
  }
}

export const schedule_agent_job = {
  admit,
  execute,
  budget(db: Db, usd: number, reserve = openFacultyBudget(db, 0).reserve) {
    return facultyModelBudget(usd, reserve);
  },
  wake: enqueueWork,
  async enqueueOnce(db: Db, jobs: DurableJobManager, kind: JobKind, input: Record<string, unknown> & { requestId: string }) {
    if (await studioHost(db).snapshot(tx => readDurableJobRequest(tx, kind, input.requestId))) return 0;
    await schedule_agent_job.enqueue(jobs, kind, input);
    return 1;
  },
  enqueue(jobs: DurableJobManager, kind: JobKind, input: Record<string, unknown>) {
    // The durable_jobs (learner, kind, request_id) constraint is authoritative across relays and retries.
    return jobs.start(kind, kind === FACULTY_PREP_JOB_KIND ? { [scheduledPrep]: input } : input);
  },
};
