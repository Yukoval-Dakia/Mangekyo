import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DURABLE_JOB_EVENTS_CHANNEL, getDbNotificationBus, PG_NOTIFY_INLINE_LIMIT_BYTES,
  resolveOptionalStoreId, scopedNotificationChannel, WORK_OUTBOX_CHANNEL,
} from './db/notifications.ts';
import type { Db, DbQuery, LearnerId } from './db/types.ts';
import { streamSequencedEvents } from './realtime-stream.ts';
import { newUlid } from './work/identity.ts';

export type DurableJobStatus = 'running' | 'done' | 'failed' | 'cancelled';
export type DurableJobLane = 'interactive-fast' | 'user-async' | 'bg-staff-speculative';
export type DurableJobDispatchState = 'pending' | 'dispatched' | 'not_required';
export type DurableJobError = { readonly code: string; readonly message: string; readonly status: number; readonly next?: string; readonly stage?: string };
export type DurableJobEvent = { readonly seq: number; readonly event: string; readonly data: unknown };
export type DurableJobRecord = {
  readonly id: string; readonly kind: string; readonly requestId: string;
  readonly lane: DurableJobLane; readonly executionRef: string | null; readonly dispatchState: DurableJobDispatchState;
  readonly status: DurableJobStatus; readonly stage: string | null;
  readonly input: Record<string, unknown>; readonly checkpoint: unknown; readonly result: unknown; readonly error: DurableJobError | null;
  readonly createdAt: string; readonly updatedAt: string; readonly finishedAt: string | null; readonly lastSeq: number;
};
export type DurableJobRunContext = {
  readonly id: string; readonly kind: string; readonly requestId: string;
  readonly input: Record<string, unknown>; readonly checkpoint: unknown; readonly signal: AbortSignal;
  emit(event: string, data: unknown, options?: { readonly transient?: boolean }): Promise<void>;
  setStage(stage: string): Promise<void>;
  saveCheckpoint(checkpoint: unknown): Promise<void>;
};
export type DurableJobDispatcher = {
  readonly dispatch: (job: DurableJobRecord, lane: DurableJobLane) => Promise<void>;
  readonly cancel?: (job: DurableJobRecord) => Promise<void>;
};
export type DurableJobHandler = {
  readonly lane?: DurableJobLane;
  readonly prepare?: (input: Record<string, unknown>) => Promise<{ readonly requestId: string; readonly input: Record<string, unknown>; readonly immediateResult?: unknown }>;
  readonly run: (ctx: DurableJobRunContext) => Promise<unknown>;
  readonly classifyError?: (error: unknown, stage: string | null) => DurableJobError;
};

export class DurableJobFailure extends Error {
  readonly code: string; readonly status: number; readonly next?: string; readonly stage?: string;
  constructor(err: DurableJobError) {
    super(err.message);
    this.name = 'DurableJobFailure';
    this.code = err.code;
    this.status = err.status;
    if (err.next) this.next = err.next;
    if (err.stage) this.stage = err.stage;
  }
}

export async function migrateDurableJobs(tx: DbQuery): Promise<void> {
  await tx.query(`CREATE TABLE IF NOT EXISTS durable_jobs (
    id text PRIMARY KEY, learner_id text NOT NULL, kind text NOT NULL, request_id text NOT NULL,
    status text NOT NULL CHECK (status IN ('running', 'done', 'failed', 'cancelled')),
    stage text, input jsonb NOT NULL DEFAULT '{}'::jsonb, checkpoint jsonb, result jsonb,
    error_code text, error_message text, error_status integer, error_next text, error_stage text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
    UNIQUE (learner_id, kind, request_id))`);
  await tx.query(`ALTER TABLE durable_jobs ADD COLUMN IF NOT EXISTS lane text NOT NULL DEFAULT 'user-async'`);
  await tx.query(`ALTER TABLE durable_jobs ADD COLUMN IF NOT EXISTS execution_ref text`);
  await tx.query(`ALTER TABLE durable_jobs ADD COLUMN IF NOT EXISTS dispatch_state text NOT NULL DEFAULT 'pending'`);
  await tx.query(`CREATE INDEX IF NOT EXISTS durable_jobs_active_idx ON durable_jobs (learner_id, kind, created_at DESC) WHERE status = 'running'`);
  await tx.query(`CREATE INDEX IF NOT EXISTS durable_jobs_recent_idx ON durable_jobs (learner_id, kind, updated_at DESC)`);
  await tx.query(`CREATE UNIQUE INDEX IF NOT EXISTS durable_jobs_execution_ref_idx ON durable_jobs (execution_ref) WHERE execution_ref IS NOT NULL`);
  await tx.query(`CREATE INDEX IF NOT EXISTS durable_jobs_pending_dispatch_idx ON durable_jobs (created_at ASC) WHERE status = 'running' AND dispatch_state = 'pending'`);
  await tx.query(`CREATE TABLE IF NOT EXISTS durable_job_events (
    job_id text NOT NULL REFERENCES durable_jobs(id) ON DELETE CASCADE,
    seq integer NOT NULL, event text NOT NULL, data jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (job_id, seq))`);
}

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Erase and cancel durable jobs + job events referencing any erased fact/session ID inside the caller's erasure transaction. */
export async function eraseDurableJobs(
  tx: DbQuery,
  learner: string,
  targetIds: readonly string[],
): Promise<readonly string[]> {
  const ids = [...new Set(targetIds.filter(Boolean))];
  if (!ids.length) return [];
  const { rows: [tables] } = await tx.query<{ has_jobs: boolean; has_events: boolean }>(
    `SELECT to_regclass('durable_jobs') IS NOT NULL AS has_jobs,
            to_regclass('durable_job_events') IS NOT NULL AS has_events`,
  );
  if (!tables?.has_jobs) return [];
  const ulids = ids.filter(id => ULID_PATTERN.test(id));
  const jsonMatches = (col: string) =>
    `(${col} IS NOT NULL AND EXISTS (`
    + `SELECT 1 FROM jsonb_path_query(${col}, '$.**') v`
    + ` WHERE jsonb_typeof(v) = 'string' AND ((v #>> '{}') = ANY($2::text[])`
    + ` OR (cardinality($3::text[]) > 0 AND EXISTS (SELECT 1 FROM unnest($3::text[]) u(id) WHERE strpos(v #>> '{}', u.id) > 0)))))`;
  const eventMatch = tables.has_events
    ? ` OR EXISTS (SELECT 1 FROM durable_job_events e WHERE e.job_id = j.id AND ${jsonMatches('e.data')})`
    : '';
  const { rows: matched } = await tx.query<{ id: string; status: DurableJobStatus }>(
    `SELECT j.id, j.status FROM durable_jobs j
     WHERE j.learner_id = $1 AND (
       j.id = ANY($2::text[])
       OR j.request_id = ANY($2::text[])
       OR (cardinality($3::text[]) > 0 AND EXISTS (SELECT 1 FROM unnest($3::text[]) u(id) WHERE strpos(j.request_id, u.id) > 0))
       OR ${jsonMatches('j.input')}
       OR ${jsonMatches('j.checkpoint')}
       OR ${jsonMatches('j.result')}
       ${eventMatch}
     )`,
    [learner, ids, ulids],
  );
  if (!matched.length) return [];
  const jobIds = matched.map(row => row.id);
  const runningIds = matched.filter(row => row.status === 'running').map(row => row.id);
  if (tables.has_events) {
    await tx.query('DELETE FROM durable_job_events WHERE job_id = ANY($1::text[])', [jobIds]);
  }
  await tx.query('DELETE FROM durable_jobs WHERE learner_id = $1 AND id = ANY($2::text[])', [learner, jobIds]);
  if (runningIds.length) {
    const storeId = await resolveOptionalStoreId(tx).catch(() => null);
    const channel = scopedNotificationChannel(DURABLE_JOB_EVENTS_CHANNEL, storeId);
    for (const jobId of runningIds) {
      await tx.query('SELECT pg_notify($1, $2)', [channel, JSON.stringify({ jobId, type: 'cancel' })]);
    }
  }
  return jobIds;
}

type JobRow = {
  id: string; kind: string; request_id: string; lane?: string | null; execution_ref?: string | null; dispatch_state?: string | null;
  status: DurableJobStatus; stage: string | null; input: Record<string, unknown>; checkpoint: unknown; result: unknown;
  error_code: string | null; error_message: string | null; error_status: number | null; error_next: string | null; error_stage: string | null;
  created_at: Date | string; updated_at: Date | string; finished_at: Date | string | null; last_seq?: number | string | null;
};
type JobNotifyMessage =
  | { readonly jobId: string; readonly type: 'cancel' }
  | { readonly jobId: string; readonly seq: number; readonly event: string; readonly data?: unknown; readonly fetch?: true; readonly transient?: true };

const SELECT_JOB = `SELECT j.*, COALESCE((SELECT max(seq) FROM durable_job_events e WHERE e.job_id = j.id), 0) AS last_seq FROM durable_jobs j`;
const VALID_LANES = new Set<DurableJobLane>(['interactive-fast', 'user-async', 'bg-staff-speculative']);
const VALID_DISPATCH = new Set<DurableJobDispatchState>(['pending', 'dispatched', 'not_required']);
const toIso = (v: Date | string | null | undefined) => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : new Date().toISOString());
const errorPayload = (err: DurableJobError) => ({ message: err.message, code: err.code, status: err.status, ...(err.stage ? { stage: err.stage } : {}), ...(err.next ? { next: err.next } : {}) });

function toRecord(row: JobRow): DurableJobRecord {
  const error: DurableJobError | null = row.error_message
    ? { code: row.error_code ?? 'job_failed', message: row.error_message, status: row.error_status ?? 502, ...(row.error_next ? { next: row.error_next } : {}), ...(row.error_stage ? { stage: row.error_stage } : {}) }
    : null;
  return {
    id: row.id, kind: row.kind, requestId: row.request_id,
    lane: VALID_LANES.has(row.lane as DurableJobLane) ? (row.lane as DurableJobLane) : 'user-async',
    executionRef: row.execution_ref ?? null,
    dispatchState: VALID_DISPATCH.has(row.dispatch_state as DurableJobDispatchState) ? (row.dispatch_state as DurableJobDispatchState) : 'pending',
    status: row.status, stage: row.stage,
    input: row.input && typeof row.input === 'object' && !Array.isArray(row.input) ? row.input : {},
    checkpoint: row.checkpoint ?? null, result: row.result ?? null, error,
    createdAt: toIso(row.created_at), updatedAt: toIso(row.updated_at), finishedAt: row.finished_at ? toIso(row.finished_at) : null,
    lastSeq: Number(row.last_seq ?? 0) || 0,
  };
}

function defaultClassifyError(error: unknown, stage: string | null): DurableJobError {
  const err = error as { status?: unknown; code?: unknown; responseCode?: unknown; next?: unknown; message?: unknown } | null;
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 502;
  const code = typeof err?.responseCode === 'string' && err.responseCode ? err.responseCode : typeof err?.code === 'string' && err.code ? err.code : 'job_failed';
  const message = typeof err?.message === 'string' && err.message ? err.message : '后台任务执行失败，请重试。';
  const next = typeof err?.next === 'string' && err.next ? err.next : (code === 'model_unavailable' ? 'settings' : undefined);
  return { code, message, status, ...(next ? { next } : {}), ...(stage ? { stage } : {}) };
}

function parseJobNotify(raw: string | undefined): JobNotifyMessage | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if (!p || typeof p.jobId !== 'string') return null;
    if (p.type === 'cancel') return { jobId: p.jobId, type: 'cancel' };
    if (typeof p.seq === 'number' && typeof p.event === 'string') {
      return { jobId: p.jobId, seq: p.seq, event: p.event, ...(p.fetch === true ? { fetch: true as const } : { data: p.data }), ...(p.transient === true ? { transient: true as const } : {}) };
    }
    return null;
  } catch { return null; }
}

export type DurableJobManager = ReturnType<typeof openDurableJobs>;

export function openDurableJobs(
  db: Db,
  options: { readonly learner: LearnerId; readonly handlers: Readonly<Record<string, DurableJobHandler>>; readonly dispatcher?: DurableJobDispatcher },
) {
  const { learner, handlers, dispatcher } = options;
  const bus = getDbNotificationBus(db);
  let schemaReady: Promise<void> | undefined;
  let cachedStoreId: string | null | undefined;
  const cleanupFns = new Set<() => void>();

  async function ensureSchema(): Promise<void> {
    if (!schemaReady) {
      schemaReady = (async () => {
        await migrateDurableJobs(db);
        cachedStoreId = bus.storeId !== null ? bus.storeId : await resolveOptionalStoreId(db);
      })().catch(error => { schemaReady = undefined; throw error; });
    }
    await schemaReady;
  }

  const channelFor = (base: string) => (bus.isPgAttached ? bus.channelName(base) : scopedNotificationChannel(base, bus.storeId ?? cachedStoreId ?? null));
  const queryOneJob = async (where: string, params: readonly (string | number)[]): Promise<DurableJobRecord | null> => {
    await ensureSchema();
    const { rows: [row] } = await db.query<JobRow>(`${SELECT_JOB} WHERE ${where}`, params);
    return row ? toRecord(row) : null;
  };

  const get = (id: string) => queryOneJob('j.id = $1 AND j.learner_id = $2', [id, learner]);
  const getByExecutionRef = (ref: string) => queryOneJob('j.execution_ref = $1 AND j.learner_id = $2', [ref, learner]);

  async function list(filter: { kind?: string; status?: DurableJobStatus; lane?: DurableJobLane; limit?: number } = {}): Promise<DurableJobRecord[]> {
    await ensureSchema();
    const params: (string | number)[] = [learner];
    const where = ['j.learner_id = $1'];
    if (filter.kind) { params.push(filter.kind); where.push(`j.kind = $${params.length}`); }
    if (filter.status) { params.push(filter.status); where.push(`j.status = $${params.length}`); }
    if (filter.lane) { params.push(filter.lane); where.push(`j.lane = $${params.length}`); }
    params.push(Math.max(1, Math.min(100, Math.trunc(filter.limit ?? 20))));
    const { rows } = await db.query<JobRow>(`${SELECT_JOB} WHERE ${where.join(' AND ')} ORDER BY j.updated_at DESC LIMIT $${params.length}`, params);
    return rows.map(toRecord);
  }

  async function readEvents(id: string, afterSeq = 0): Promise<DurableJobEvent[]> {
    await ensureSchema();
    const { rows } = await db.query<{ seq: number; event: string; data: unknown }>(
      'SELECT seq, event, data FROM durable_job_events WHERE job_id = $1 AND seq > $2 ORDER BY seq ASC', [id, afterSeq],
    );
    return rows.map(r => ({ seq: Number(r.seq), event: r.event, data: r.data }));
  }

  async function readEventBySeq(id: string, seq: number): Promise<DurableJobEvent | null> {
    await ensureSchema();
    const { rows: [row] } = await db.query<{ seq: number; event: string; data: unknown }>(
      'SELECT seq, event, data FROM durable_job_events WHERE job_id = $1 AND seq = $2', [id, seq],
    );
    return row ? { seq: Number(row.seq), event: row.event, data: row.data } : null;
  }

  async function appendEvent(jobId: string, event: string, data: unknown, opts: { readonly transient?: boolean; readonly requireRunning?: boolean } = {}): Promise<number> {
    await ensureSchema();
    const ch = channelFor(DURABLE_JOB_EVENTS_CHANNEL);
    if (opts.transient) {
      const payload = JSON.stringify({ jobId, seq: 0, event, data: data ?? null, transient: true });
      if (Buffer.byteLength(payload, 'utf8') <= PG_NOTIFY_INLINE_LIMIT_BYTES) await bus.publish(db, ch, payload);
      return 0;
    }
    const serialized = JSON.stringify(data ?? null);
    const seq = await db.schemaTransaction(async tx => {
      const { rows: [jobRow] } = await tx.query<{ status: DurableJobStatus }>(
        'SELECT status FROM durable_jobs WHERE id = $1 FOR UPDATE',
        [jobId],
      );
      if (!jobRow || (opts.requireRunning && jobRow.status !== 'running')) return 0;
      const { rows: [inserted] } = await tx.query<{ seq: number }>(
        `INSERT INTO durable_job_events (job_id, seq, event, data)
         SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3::jsonb FROM durable_job_events WHERE job_id = $1 RETURNING seq`,
        [jobId, event, serialized],
      );
      await tx.query('UPDATE durable_jobs SET updated_at = now() WHERE id = $1', [jobId]);
      return Number(inserted!.seq);
    });
    if (!seq) return 0;
    const inline = JSON.stringify({ jobId, seq, event, data: data ?? null });
    const notifyPayload = Buffer.byteLength(inline, 'utf8') <= PG_NOTIFY_INLINE_LIMIT_BYTES
      ? inline
      : JSON.stringify({ jobId, seq, event, fetch: true });
    await bus.publish(db, ch, notifyPayload);
    return seq;
  }

  async function setStage(jobId: string, stage: string): Promise<void> {
    await ensureSchema();
    await db.query("UPDATE durable_jobs SET stage = $2, updated_at = now() WHERE id = $1 AND status = 'running'", [jobId, stage]);
  }

  async function saveCheckpoint(jobId: string, checkpoint: unknown): Promise<void> {
    await ensureSchema();
    await db.query("UPDATE durable_jobs SET checkpoint = $2::jsonb, updated_at = now() WHERE id = $1 AND status = 'running'", [jobId, JSON.stringify(checkpoint ?? null)]);
  }

  async function complete(jobId: string, result: unknown): Promise<DurableJobRecord | null> {
    await ensureSchema();
    const { rowCount } = await db.query(
      "UPDATE durable_jobs SET status = 'done', result = $2::jsonb, updated_at = now(), finished_at = now() WHERE id = $1 AND learner_id = $3 AND status = 'running'",
      [jobId, JSON.stringify(result ?? null), learner],
    );
    if (rowCount > 0) await appendEvent(jobId, 'done', result ?? {});
    return get(jobId);
  }

  async function fail(jobId: string, err: DurableJobError): Promise<DurableJobRecord | null> {
    await ensureSchema();
    const { rowCount } = await db.query(
      `UPDATE durable_jobs SET status = 'failed', error_code = $2, error_message = $3, error_status = $4,
         error_next = $5, error_stage = $6, updated_at = now(), finished_at = now()
       WHERE id = $1 AND learner_id = $7 AND status = 'running'`,
      [jobId, err.code, err.message, err.status, err.next ?? null, err.stage ?? null, learner],
    );
    if (rowCount > 0) await appendEvent(jobId, 'error', errorPayload(err));
    return get(jobId);
  }

  async function start(kind: string, rawInput: Record<string, unknown>): Promise<DurableJobRecord> {
    await ensureSchema();
    const handler = handlers[kind];
    if (!handler) throw new DurableJobFailure({ code: 'unknown_job_kind', message: `不支持的后台任务类型：${kind}`, status: 400 });
    const prepared = handler.prepare
      ? await handler.prepare(rawInput)
      : { requestId: typeof rawInput.requestId === 'string' && rawInput.requestId.trim() ? rawInput.requestId.trim() : randomUUID(), input: rawInput };
    const existing = await queryOneJob('j.learner_id = $1 AND j.kind = $2 AND j.request_id = $3', [learner, kind, prepared.requestId]);
    if (existing) return existing;

    const id = `job_${randomUUID()}`;
    const executionRef = newUlid();
    const lane: DurableJobLane = handler.lane ?? 'user-async';
    const isImmediate = prepared.immediateResult !== undefined;
    const status: DurableJobStatus = isImmediate ? 'done' : 'running';
    const dispatchState: DurableJobDispatchState = isImmediate ? 'not_required' : 'pending';
    const { rows: [inserted] } = await db.query<JobRow>(
      `INSERT INTO durable_jobs (id, learner_id, kind, request_id, lane, execution_ref, dispatch_state, status, input, result, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, CASE WHEN $8 = 'done' THEN now() ELSE NULL END)
       ON CONFLICT (learner_id, kind, request_id) DO NOTHING RETURNING *`,
      [id, learner, kind, prepared.requestId, lane, executionRef, dispatchState, status, JSON.stringify(prepared.input), isImmediate ? JSON.stringify(prepared.immediateResult) : null],
    );
    if (!inserted) return (await queryOneJob('j.learner_id = $1 AND j.kind = $2 AND j.request_id = $3', [learner, kind, prepared.requestId]))!;
    const rec = toRecord(inserted);
    if (isImmediate) {
      await db.query("INSERT INTO durable_job_events (job_id, seq, event, data) VALUES ($1, 1, 'done', $2::jsonb) ON CONFLICT DO NOTHING", [id, JSON.stringify(prepared.immediateResult)]);
      return { ...rec, lastSeq: 1 };
    }
    await bus.publish(db, channelFor(WORK_OUTBOX_CHANNEL), JSON.stringify({ kind: 'durable_job', lane, jobId: rec.id, executionRef: rec.executionRef }));
    if (dispatcher) await dispatcher.dispatch(rec, lane);
    return rec;
  }

  async function relayPendingJobs(dispatchFn: (job: DurableJobRecord) => Promise<void>, laneFilter?: DurableJobLane): Promise<number> {
    await ensureSchema();
    const { rows } = await db.query<JobRow>(
      `${SELECT_JOB} WHERE j.learner_id = $1 AND j.status = 'running' AND j.dispatch_state = 'pending'
       AND ($2::text IS NULL OR j.lane = $2) ORDER BY j.created_at ASC LIMIT 100`,
      [learner, laneFilter ?? null],
    );
    for (const row of rows) {
      const job = toRecord(row);
      await dispatchFn(job);
      await db.query("UPDATE durable_jobs SET dispatch_state = 'dispatched', updated_at = now() WHERE id = $1 AND dispatch_state = 'pending'", [job.id]);
    }
    return rows.length;
  }

  async function acknowledgeJobExecution(executionRef: string): Promise<DurableJobRecord | null> {
    await ensureSchema();
    const { rows: [row] } = await db.query<JobRow>(
      "UPDATE durable_jobs SET dispatch_state = 'dispatched', updated_at = now() WHERE execution_ref = $1 AND learner_id = $2 AND status = 'running' RETURNING *",
      [executionRef, learner],
    );
    return row ? toRecord(row) : null;
  }

  async function cancel(id: string): Promise<DurableJobRecord | null> {
    await ensureSchema();
    const rec = await get(id);
    if (!rec || rec.status !== 'running') return rec;
    const cancelErr: DurableJobError = { code: 'cancelled', status: 499, message: '任务已取消。' };
    const { rowCount } = await db.query(
      `UPDATE durable_jobs SET status = 'cancelled', error_code = 'cancelled', error_message = $3, error_status = 499,
         updated_at = now(), finished_at = now() WHERE id = $1 AND learner_id = $2 AND status = 'running'`,
      [id, learner, cancelErr.message],
    );
    if (rowCount > 0) {
      await appendEvent(id, 'error', errorPayload(cancelErr)).catch(() => undefined);
      await bus.publish(db, channelFor(DURABLE_JOB_EVENTS_CHANNEL), JSON.stringify({ jobId: id, type: 'cancel' }));
    }
    await dispatcher?.cancel?.(rec).catch(() => undefined);
    return get(id);
  }

  async function executeJob(id: string, runOptions: { readonly signal?: AbortSignal } = {}): Promise<DurableJobRecord | null> {
    await ensureSchema();
    const job = await get(id);
    if (!job || job.status !== 'running') return job;
    const handler = handlers[job.kind];
    if (!handler) return fail(job.id, { code: 'unknown_job_kind', message: `不支持的后台任务类型：${job.kind}`, status: 500 });
    if (job.dispatchState === 'pending') {
      await db.query("UPDATE durable_jobs SET dispatch_state = 'dispatched', updated_at = now() WHERE id = $1 AND dispatch_state = 'pending'", [job.id]);
    }
    const controller = new AbortController();
    let cancelledViaNotify = false;
    let currentStage = job.stage;
    const onExternalAbort = () => controller.abort(runOptions.signal?.reason ?? new Error('worker_aborted'));
    if (runOptions.signal) {
      if (runOptions.signal.aborted) onExternalAbort();
      else runOptions.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const unsubCancel = bus.subscribe(channelFor(DURABLE_JOB_EVENTS_CHANNEL), raw => {
      const msg = parseJobNotify(raw);
      if (msg && msg.jobId === job.id && 'type' in msg && msg.type === 'cancel') {
        cancelledViaNotify = true;
        controller.abort(new Error('job_cancelled'));
      }
    });
    cleanupFns.add(unsubCancel);
    try {
      const result = await handler.run({
        id: job.id, kind: job.kind, requestId: job.requestId, input: job.input, checkpoint: job.checkpoint, signal: controller.signal,
        emit: async (event, data, opts) => { if (!cancelledViaNotify) await appendEvent(job.id, event, data, { ...opts, requireRunning: true }); },
        setStage: async stage => { currentStage = stage; await setStage(job.id, stage); },
        saveCheckpoint: cp => saveCheckpoint(job.id, cp),
      });
      const latest = await get(job.id);
      return !latest || latest.status !== 'running' ? latest : await complete(job.id, result);
    } catch (error) {
      const latest = await get(job.id);
      if (!latest || latest.status === 'cancelled') return latest;
      if (runOptions.signal?.aborted && !cancelledViaNotify) throw error;
      return await fail(job.id, (handler.classifyError ?? defaultClassifyError)(error, currentStage));
    } finally {
      runOptions.signal?.removeEventListener('abort', onExternalAbort);
      unsubCancel();
      cleanupFns.delete(unsubCancel);
    }
  }

  async function executeByExecutionRef(executionRef: string, runOptions: { readonly signal?: AbortSignal } = {}): Promise<DurableJobRecord | null> {
    const job = await acknowledgeJobExecution(executionRef);
    return job ? executeJob(job.id, runOptions) : null;
  }

  async function failByExecutionRef(executionRef: string, err: DurableJobError): Promise<DurableJobRecord | null> {
    const job = await getByExecutionRef(executionRef);
    return job && job.status === 'running' ? fail(job.id, err) : job;
  }

  async function waitForCompletion(id: string, waitOptions: { readonly signal?: AbortSignal; readonly pollMs?: number } = {}): Promise<DurableJobRecord> {
    await ensureSchema();
    const check = async (): Promise<DurableJobRecord | null> => {
      const rec = await get(id);
      if (!rec) throw new DurableJobFailure({ code: 'job_not_found', message: '找不到对应的后台任务。', status: 404 });
      if (rec.status === 'done') return rec;
      if (rec.status === 'failed' || rec.status === 'cancelled') {
        throw new DurableJobFailure(rec.error ?? { code: rec.status, message: '后台任务未完成。', status: rec.status === 'cancelled' ? 499 : 502 });
      }
      return null;
    };
    const immediate = await check();
    if (immediate) return immediate;

    return new Promise<DurableJobRecord>((resolve, reject) => {
      let settled = false;
      let checking = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        unsub();
        cleanupFns.delete(unsub);
        waitOptions.signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const poll = () => {
        if (settled || checking) return;
        checking = true;
        void check().then(rec => { if (rec) done(() => resolve(rec)); }, error => done(() => reject(error))).finally(() => { checking = false; });
      };
      const onAbort = () => done(() => reject(new DurableJobFailure({ code: 'aborted', message: '等待任务已中断。', status: 499 })));
      const unsub = bus.subscribe(channelFor(DURABLE_JOB_EVENTS_CHANNEL), raw => {
        const msg = parseJobNotify(raw);
        if (msg && msg.jobId === id && ('type' in msg || msg.event === 'done' || msg.event === 'error')) poll();
      }, { onConnected: poll });
      cleanupFns.add(unsub);
      if (waitOptions.signal) {
        if (waitOptions.signal.aborted) { onAbort(); return; }
        waitOptions.signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setInterval(poll, waitOptions.pollMs ?? 2_000);
      timer.unref?.();
      poll();
    });
  }

  async function runAndWait<T = unknown>(kind: string, rawInput: Record<string, unknown>): Promise<T> {
    const job = await start(kind, rawInput);
    const settled = job.status === 'done' ? job : await waitForCompletion(job.id);
    return settled.result as T;
  }

  async function streamEvents(id: string, req: IncomingMessage, res: ServerResponse, afterSeq = 0): Promise<void> {
    const record = await get(id);
    if (!record) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: '找不到对应的后台任务。', code: 'job_not_found' }));
      return;
    }
    await streamSequencedEvents<DurableJobEvent>({
      req, res, afterSeq,
      initialFrame: { event: 'job', data: { jobId: record.id, kind: record.kind, status: record.status, stage: record.stage } },
      readHistory: seq => readEvents(id, seq),
      subscribeLive: (onEvent, onReconnect) => {
        let delivery = Promise.resolve();
        const unsub = bus.subscribe(channelFor(DURABLE_JOB_EVENTS_CHANNEL), raw => {
          const msg = parseJobNotify(raw);
          if (!msg || msg.jobId !== id || 'type' in msg) return;
          delivery = delivery
            .then(async () => {
              if (msg.fetch) {
                const ev = await readEventBySeq(id, msg.seq);
                if (ev) onEvent(ev);
              } else {
                onEvent({ seq: msg.seq, event: msg.event, data: msg.data });
              }
            })
            .catch(() => undefined);
        }, onReconnect ? { onConnected: onReconnect } : undefined);
        cleanupFns.add(unsub);
        return () => { unsub(); cleanupFns.delete(unsub); };
      },
      readTerminalFallback: async () => {
        const latest = await get(id);
        if (!latest || latest.status === 'running') return null;
        if (latest.status === 'done') return { seq: latest.lastSeq, event: 'done', data: latest.result };
        const err: DurableJobError = latest.error ?? { code: latest.status, message: '任务已结束。', status: latest.status === 'cancelled' ? 499 : 502 };
        return { seq: latest.lastSeq, event: 'error', data: errorPayload(err) };
      },
      isTerminalEvent: ev => ev.event === 'done' || ev.event === 'error',
    });
  }

  const stop = () => { for (const fn of [...cleanupFns]) fn(); cleanupFns.clear(); };

  return {
    start, get, getByExecutionRef, list, readEvents, relayPendingJobs, acknowledgeJobExecution,
    appendEvent, setStage, saveCheckpoint, complete, fail, failByExecutionRef, cancel, executeJob, executeByExecutionRef,
    waitForCompletion, runAndWait, streamEvents, stop,
  };
}

type JobRouteKit = {
  get: (path: string, run: (params: readonly string[], url: URL) => Promise<unknown>) => void;
  post: (path: string, run: (input: Record<string, unknown>, params: readonly string[]) => Promise<unknown>, status?: number) => void;
  raw: (method: string, path: string, action: (req: IncomingMessage, res: ServerResponse, params: readonly string[], url: URL) => Promise<void>) => void;
};

export function mountDurableJobRoutes(kit: JobRouteKit, jobs: DurableJobManager): void {
  kit.get('/api/jobs', async (_p, url) => {
    const kind = url.searchParams.get('kind') || undefined;
    const rawStatus = url.searchParams.get('status') || undefined;
    const status = rawStatus === 'running' || rawStatus === 'done' || rawStatus === 'failed' || rawStatus === 'cancelled' ? rawStatus : undefined;
    const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined;
    return { jobs: await jobs.list({ ...(kind ? { kind } : {}), ...(status ? { status } : {}), ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}) }) };
  });
  kit.post('/api/jobs', async input => {
    const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
    const payload = input.input && typeof input.input === 'object' && !Array.isArray(input.input) ? input.input as Record<string, unknown> : {};
    const requestId = typeof input.requestId === 'string' && input.requestId.trim() ? input.requestId.trim() : undefined;
    return { job: await jobs.start(kind, requestId ? { ...payload, requestId } : payload) };
  }, 202);
  kit.get('/api/jobs/:seg', async ([id]) => {
    const job = await jobs.get(id!);
    if (!job) throw new DurableJobFailure({ code: 'job_not_found', message: '找不到对应的后台任务。', status: 404 });
    return { job };
  });
  kit.raw('GET', '/api/jobs/:seg/events', async (req, res, [id], url) => {
    const afterParam = url.searchParams.get('after') ?? (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : '0');
    await jobs.streamEvents(id!, req, res, Number.isFinite(Number(afterParam)) ? Math.max(0, Math.trunc(Number(afterParam))) : 0);
  });
  kit.post('/api/jobs/:seg/cancel', async (_input, [id]) => {
    const job = await jobs.cancel(id!);
    if (!job) throw new DurableJobFailure({ code: 'job_not_found', message: '找不到对应的后台任务。', status: 404 });
    return { job };
  });
}
