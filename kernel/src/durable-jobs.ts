import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DURABLE_JOB_EVENTS_CHANNEL, getDbNotificationBus, PG_NOTIFY_INLINE_LIMIT_BYTES,
  resolveOptionalStoreId, scopedNotificationChannel, WORK_OUTBOX_CHANNEL,
} from './db/notifications.ts';
import type { Db, DbQuery, LearnerId, SqlValue } from './db/types.ts';
import { streamSequencedEvents } from './realtime-stream.ts';
import { newUlid } from './work/identity.ts';

export type DurableJobStatus = 'running' | 'done' | 'failed' | 'cancelled';
export type DurableJobLane = 'interactive-fast' | 'user-async' | 'bg-staff-speculative';
export type DurableJobDispatchState = 'pending' | 'dispatched' | 'not_required';
export type DurableJobError = { readonly code: string; readonly message: string; readonly status: number; readonly next?: string; readonly stage?: string };
export type DurableJobEvent = { readonly seq: number; readonly event: string; readonly data: unknown };
export type DurableJobRecord = {
  readonly id: string; readonly kind: string; readonly requestId: string; readonly lane: DurableJobLane;
  readonly executionRef: string | null; readonly dispatchState: DurableJobDispatchState; readonly status: DurableJobStatus;
  readonly stage: string | null; readonly input: Record<string, unknown>; readonly checkpoint: unknown;
  readonly result: unknown; readonly error: DurableJobError | null; readonly createdAt: string;
  readonly updatedAt: string; readonly finishedAt: string | null; readonly lastSeq: number;
};
export type DurableJobRunContext = {
  readonly id: string; readonly kind: string; readonly requestId: string; readonly input: Record<string, unknown>;
  readonly checkpoint: unknown; readonly signal: AbortSignal;
  emit(event: string, data: unknown, options?: { readonly transient?: boolean }): Promise<void>;
  setStage(stage: string): Promise<void>;
  saveCheckpoint(checkpoint: unknown): Promise<void>;
};
export type DurableJobDispatcher = { readonly dispatch: (job: DurableJobRecord, lane: DurableJobLane) => Promise<void>; readonly cancel?: (job: DurableJobRecord) => Promise<void> };
export type DurableJobHandler = {
  readonly lane?: DurableJobLane;
  readonly prepare?: (input: Record<string, unknown>) => Promise<{ readonly requestId: string; readonly input: Record<string, unknown>; readonly immediateResult?: unknown }>;
  readonly run: (ctx: DurableJobRunContext) => Promise<unknown>;
  readonly classifyError?: (error: unknown, stage: string | null) => DurableJobError;
};

export class DurableJobFailure extends Error {
  readonly code: string;
  readonly status: number;
  readonly next?: string;
  readonly stage?: string;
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
  for (const sql of [
    `CREATE TABLE IF NOT EXISTS durable_jobs (id text PRIMARY KEY, learner_id text NOT NULL, kind text NOT NULL, request_id text NOT NULL, status text NOT NULL CHECK (status IN ('running','done','failed','cancelled')), stage text, input jsonb NOT NULL DEFAULT '{}'::jsonb, checkpoint jsonb, result jsonb, error_code text, error_message text, error_status integer, error_next text, error_stage text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz, UNIQUE (learner_id, kind, request_id))`,
    `ALTER TABLE durable_jobs ADD COLUMN IF NOT EXISTS lane text NOT NULL DEFAULT 'user-async', ADD COLUMN IF NOT EXISTS execution_ref text, ADD COLUMN IF NOT EXISTS dispatch_state text NOT NULL DEFAULT 'pending'`,
    `CREATE INDEX IF NOT EXISTS durable_jobs_active_idx ON durable_jobs (learner_id, kind, created_at DESC) WHERE status = 'running'`,
    `CREATE INDEX IF NOT EXISTS durable_jobs_recent_idx ON durable_jobs (learner_id, kind, updated_at DESC)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS durable_jobs_execution_ref_idx ON durable_jobs (execution_ref) WHERE execution_ref IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS durable_jobs_pending_dispatch_idx ON durable_jobs (created_at ASC) WHERE status = 'running' AND dispatch_state = 'pending'`,
    `CREATE TABLE IF NOT EXISTS durable_job_events (job_id text NOT NULL REFERENCES durable_jobs(id) ON DELETE CASCADE, seq integer NOT NULL, event text NOT NULL, data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (job_id, seq))`,
  ]) await tx.query(sql);
}

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const LANES: readonly DurableJobLane[] = ['interactive-fast', 'user-async', 'bg-staff-speculative'];
const DISPATCHES: readonly DurableJobDispatchState[] = ['pending', 'dispatched', 'not_required'];
const STATUSES: readonly DurableJobStatus[] = ['running', 'done', 'failed', 'cancelled'];
const CANCEL_REASON = new Error('job_cancelled');
const SELECT_JOB = `SELECT j.*, COALESCE((SELECT max(seq) FROM durable_job_events e WHERE e.job_id = j.id), 0) AS last_seq FROM durable_jobs j`;
const inList = <T extends string>(v: unknown, list: readonly T[]): T | undefined => (list.includes(v as T) ? (v as T) : undefined);
const nonEmpty = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const asObj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const toIso = (v: unknown) => (v instanceof Date ? v.toISOString() : typeof v === 'string' ? v : new Date().toISOString());
const makeError = (code: string, message: string, status: number, stage?: string | null, next?: string | null): DurableJobError =>
  ({ code, message, status, ...(stage ? { stage } : {}), ...(next ? { next } : {}) });
const errorPayload = (e: DurableJobError) => makeError(e.code, e.message, e.status, e.stage, e.next);
const jobNotFound = () => new DurableJobFailure({ code: 'job_not_found', message: '找不到对应的后台任务。', status: 404 });
const terminalErrorFor = (rec: DurableJobRecord, fallback: string): DurableJobError =>
  rec.error ?? { code: rec.status, message: fallback, status: rec.status === 'cancelled' ? 499 : 502 };
type EventRow = { seq: number; event: string; data: unknown };
type JobRow = Record<string, unknown> & { id: string; kind: string; request_id: string; status: DurableJobStatus; stage: string | null };
type JobNotifyMessage =
  | { readonly jobId: string; readonly type: 'cancel' }
  | { readonly jobId: string; readonly seq: number; readonly event: string; readonly data?: unknown; readonly fetch?: true; readonly transient?: true };
const toEvent = (row: EventRow): DurableJobEvent => ({ seq: Number(row.seq), event: row.event, data: row.data });

function bindAbort(signal: AbortSignal | undefined, onAbort: () => void): () => void {
  if (!signal) return () => {};
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

/** Erase and cancel durable jobs + job events referencing any erased fact/session ID inside the caller's erasure transaction. */
export async function eraseDurableJobs(tx: DbQuery, learner: string, targetIds: readonly string[]): Promise<readonly string[]> {
  const ids = [...new Set(targetIds.filter(Boolean))];
  if (!ids.length) return [];
  const { rows: [t] } = await tx.query<{ has_jobs: boolean; has_events: boolean }>(
    `SELECT to_regclass('durable_jobs') IS NOT NULL AS has_jobs, to_regclass('durable_job_events') IS NOT NULL AS has_events`,
  );
  if (!t?.has_jobs) return [];
  const jsonMatch = (col: string) =>
    `(${col} IS NOT NULL AND EXISTS (SELECT 1 FROM jsonb_path_query(${col},'$.**') v WHERE jsonb_typeof(v)='string' AND ((v #>> '{}')=ANY($2::text[]) OR (cardinality($3::text[])>0 AND EXISTS (SELECT 1 FROM unnest($3::text[]) u(id) WHERE strpos(v #>> '{}',u.id)>0)))))`;
  const { rows: matched } = await tx.query<{ id: string; status: DurableJobStatus }>(
    `SELECT j.id, j.status FROM durable_jobs j WHERE j.learner_id=$1 AND (j.id=ANY($2::text[]) OR j.request_id=ANY($2::text[])
       OR (cardinality($3::text[])>0 AND EXISTS (SELECT 1 FROM unnest($3::text[]) u(id) WHERE strpos(j.request_id,u.id)>0))
       OR ${jsonMatch('j.input')} OR ${jsonMatch('j.checkpoint')} OR ${jsonMatch('j.result')}
       ${t.has_events ? `OR EXISTS (SELECT 1 FROM durable_job_events e WHERE e.job_id=j.id AND ${jsonMatch('e.data')})` : ''})`,
    [learner, ids, ids.filter(id => ULID_PATTERN.test(id))],
  );
  if (!matched.length) return [];
  const jobIds = matched.map(row => row.id);
  if (t.has_events) await tx.query('DELETE FROM durable_job_events WHERE job_id=ANY($1::text[])', [jobIds]);
  await tx.query('DELETE FROM durable_jobs WHERE learner_id=$1 AND id=ANY($2::text[])', [learner, jobIds]);
  const running = matched.filter(row => row.status === 'running');
  if (running.length) {
    const ch = scopedNotificationChannel(DURABLE_JOB_EVENTS_CHANNEL, await resolveOptionalStoreId(tx).catch(() => null));
    for (const row of running) await tx.query('SELECT pg_notify($1,$2)', [ch, JSON.stringify({ jobId: row.id, type: 'cancel' })]);
  }
  return jobIds;
}

const toRecord = (row: JobRow): DurableJobRecord => ({
  id: row.id, kind: row.kind, requestId: row.request_id, lane: inList(row.lane, LANES) ?? 'user-async',
  executionRef: (row.execution_ref as string | null) ?? null, dispatchState: inList(row.dispatch_state, DISPATCHES) ?? 'pending',
  status: row.status, stage: row.stage, input: asObj(row.input), checkpoint: row.checkpoint ?? null, result: row.result ?? null,
  error: typeof row.error_message === 'string' && row.error_message
    ? makeError(nonEmpty(row.error_code) ?? 'job_failed', row.error_message, typeof row.error_status === 'number' ? row.error_status : 502, nonEmpty(row.error_stage), nonEmpty(row.error_next))
    : null,
  createdAt: toIso(row.created_at), updatedAt: toIso(row.updated_at), finishedAt: row.finished_at ? toIso(row.finished_at) : null,
  lastSeq: Number(row.last_seq ?? 0) || 0,
});

function defaultClassifyError(error: unknown, stage: string | null): DurableJobError {
  const err = error as Record<string, unknown> | null;
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 502;
  const code = nonEmpty(err?.responseCode) ?? nonEmpty(err?.code) ?? 'job_failed';
  return makeError(code, nonEmpty(err?.message) ?? '后台任务执行失败，请重试。', status, stage, nonEmpty(err?.next) ?? (code === 'model_unavailable' ? 'settings' : undefined));
}

function parseJobNotify(raw: string | undefined): JobNotifyMessage | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if (typeof p?.jobId !== 'string') return null;
    if (p.type === 'cancel') return { jobId: p.jobId, type: 'cancel' };
    if (typeof p.seq !== 'number' || typeof p.event !== 'string') return null;
    return { jobId: p.jobId, seq: p.seq, event: p.event, ...(p.fetch === true ? { fetch: true as const } : { data: p.data }), ...(p.transient === true ? { transient: true as const } : {}) };
  } catch { return null; }
}

export type DurableJobManager = ReturnType<typeof openDurableJobs>;

export function openDurableJobs(
  db: Db,
  { learner, handlers, dispatcher }: { readonly learner: LearnerId; readonly handlers: Readonly<Record<string, DurableJobHandler>>; readonly dispatcher?: DurableJobDispatcher },
) {
  const bus = getDbNotificationBus(db);
  let schemaReady: Promise<void> | undefined, cachedStoreId: string | null | undefined;
  const cleanupFns = new Set<() => void>();
  const ensureSchema = () => (schemaReady ??= migrateDurableJobs(db).then(async () => {
    cachedStoreId = bus.storeId ?? await resolveOptionalStoreId(db);
  }).catch(error => {
    schemaReady = undefined;
    throw error;
  }));
  const channelFor = (base: string) => (bus.isPgAttached ? bus.channelName(base) : scopedNotificationChannel(base, bus.storeId ?? cachedStoreId ?? null));
  const runSql = async <Row = unknown>(sql: string, params?: readonly SqlValue[]) => {
    await ensureSchema();
    return db.query<Row>(sql, params);
  };
  const queryJobs = async (where: string, params: readonly SqlValue[], order?: string, limit?: number) => {
    const tail = `${order ? ` ORDER BY ${order}` : ''}${limit !== undefined ? ` LIMIT $${params.length + 1}` : ''}`;
    return (await runSql<JobRow>(`${SELECT_JOB} WHERE ${where}${tail}`, limit !== undefined ? [...params, limit] : params)).rows.map(toRecord);
  };
  const queryOneJob = async (where: string, params: readonly SqlValue[]) => (await queryJobs(where, params))[0] ?? null;
  const publishJobNotify = (payload: object, fallback?: object) => {
    const raw = JSON.stringify(payload);
    const msg = Buffer.byteLength(raw, 'utf8') <= PG_NOTIFY_INLINE_LIMIT_BYTES ? raw : fallback ? JSON.stringify(fallback) : null;
    return msg ? bus.publish(db, channelFor(DURABLE_JOB_EVENTS_CHANNEL), msg) : Promise.resolve();
  };
  const subscribeJob = (jobId: string, onMsg: (msg: JobNotifyMessage) => void, onConnected?: () => void) => {
    const unsub = bus.subscribe(channelFor(DURABLE_JOB_EVENTS_CHANNEL), raw => {
      const msg = parseJobNotify(raw);
      if (msg?.jobId === jobId) onMsg(msg);
    }, onConnected ? { onConnected } : undefined);
    cleanupFns.add(unsub);
    return () => {
      unsub();
      cleanupFns.delete(unsub);
    };
  };
  const markDispatched = (jobId: string) => db.query("UPDATE durable_jobs SET dispatch_state='dispatched', updated_at=now() WHERE id=$1 AND dispatch_state='pending'", [jobId]);
  const get = (id: string) => queryOneJob('j.id=$1 AND j.learner_id=$2', [id, learner]);
  const getByExecutionRef = (ref: string) => queryOneJob('j.execution_ref=$1 AND j.learner_id=$2', [ref, learner]);
  const queryEvents = async (op: '>' | '=', id: string, seq: number) =>
    (await runSql<EventRow>(`SELECT seq, event, data FROM durable_job_events WHERE job_id = $1 AND seq ${op} $2 ORDER BY seq ASC`, [id, seq])).rows.map(toEvent);
  const readEvents = (id: string, afterSeq = 0) => queryEvents('>', id, afterSeq);
  const readEventBySeq = async (id: string, seq: number) => (await queryEvents('=', id, seq))[0] ?? null;
  const updateRunning = async (setSql: string, params: readonly SqlValue[]) =>
    void await runSql(`UPDATE durable_jobs SET ${setSql}, updated_at=now() WHERE id=$1 AND status='running'`, params);
  const setStage = (jobId: string, stage: string) => updateRunning('stage=$2', [jobId, stage]);
  const saveCheckpoint = (jobId: string, cp: unknown) => updateRunning('checkpoint=$2::jsonb', [jobId, JSON.stringify(cp ?? null)]);

  async function appendEvent(jobId: string, event: string, data: unknown, opts: { readonly transient?: boolean; readonly requireRunning?: boolean } = {}): Promise<number> {
    await ensureSchema();
    if (opts.transient) {
      await publishJobNotify({ jobId, seq: 0, event, data: data ?? null, transient: true });
      return 0;
    }
    const seq = await db.schemaTransaction(async tx => {
      const { rows: [jobRow] } = await tx.query<{ status: DurableJobStatus }>('SELECT status FROM durable_jobs WHERE id=$1 FOR UPDATE', [jobId]);
      if (!jobRow || (opts.requireRunning && jobRow.status !== 'running')) return 0;
      const { rows: [inserted] } = await tx.query<{ seq: number }>(
        `INSERT INTO durable_job_events (job_id, seq, event, data) SELECT $1, COALESCE(MAX(seq),0)+1, $2, $3::jsonb FROM durable_job_events WHERE job_id=$1 RETURNING seq`,
        [jobId, event, JSON.stringify(data ?? null)],
      );
      await tx.query('UPDATE durable_jobs SET updated_at=now() WHERE id=$1', [jobId]);
      return Number(inserted!.seq);
    });
    if (seq) await publishJobNotify({ jobId, seq, event, data: data ?? null }, { jobId, seq, event, fetch: true });
    return seq;
  }

  async function finishTerminal(jobId: string, setSql: string, params: readonly SqlValue[], event: string, payload: unknown, notifyCancel = false) {
    const { rowCount } = await runSql(`UPDATE durable_jobs SET ${setSql}, updated_at=now(), finished_at=now() WHERE id=$1 AND learner_id=$2 AND status='running'`, [jobId, learner, ...params]);
    if (rowCount > 0) {
      await appendEvent(jobId, event, payload).catch(() => undefined);
      if (notifyCancel) await publishJobNotify({ jobId, type: 'cancel' });
    }
    return get(jobId);
  }
  const finishError = (jobId: string, status: 'failed' | 'cancelled', err: DurableJobError) => finishTerminal(
    jobId, `status='${status}', error_code=$3, error_message=$4, error_status=$5, error_next=$6, error_stage=$7`,
    [err.code, err.message, err.status, err.next ?? null, err.stage ?? null], 'error', errorPayload(err), status === 'cancelled',
  );
  const complete = (jobId: string, result: unknown) => finishTerminal(jobId, "status='done', result=$3::jsonb", [JSON.stringify(result ?? null)], 'done', result ?? {});
  const fail = (jobId: string, err: DurableJobError) => finishError(jobId, 'failed', err);

  async function start(kind: string, rawInput: Record<string, unknown>): Promise<DurableJobRecord> {
    const handler = handlers[kind];
    if (!handler) throw new DurableJobFailure({ code: 'unknown_job_kind', message: `不支持的后台任务类型：${kind}`, status: 400 });
    const prepared = handler.prepare ? await handler.prepare(rawInput) : { requestId: nonEmpty(rawInput.requestId) ?? randomUUID(), input: rawInput };
    const id = `job_${randomUUID()}`, lane: DurableJobLane = handler.lane ?? 'user-async', isImmediate = prepared.immediateResult !== undefined;
    const { rows: [inserted] } = await runSql<JobRow>(
      `INSERT INTO durable_jobs (id, learner_id, kind, request_id, lane, execution_ref, dispatch_state, status, input, result, finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb, CASE WHEN $8='done' THEN now() ELSE NULL END) ON CONFLICT (learner_id, kind, request_id) DO NOTHING RETURNING *`,
      [id, learner, kind, prepared.requestId, lane, newUlid(), isImmediate ? 'not_required' : 'pending',
        isImmediate ? 'done' : 'running', JSON.stringify(prepared.input), isImmediate ? JSON.stringify(prepared.immediateResult) : null],
    );
    if (!inserted) return (await queryOneJob('j.learner_id=$1 AND j.kind=$2 AND j.request_id=$3', [learner, kind, prepared.requestId]))!;
    const rec = toRecord(inserted);
    if (isImmediate) {
      await db.query("INSERT INTO durable_job_events (job_id, seq, event, data) VALUES ($1,1,'done',$2::jsonb) ON CONFLICT DO NOTHING", [id, JSON.stringify(prepared.immediateResult)]);
      return { ...rec, lastSeq: 1 };
    }
    await bus.publish(db, channelFor(WORK_OUTBOX_CHANNEL), JSON.stringify({ kind: 'durable_job', lane, jobId: rec.id, executionRef: rec.executionRef }));
    if (dispatcher) await dispatcher.dispatch(rec, lane);
    return rec;
  }

  async function executeJob(id: string, runOptions: { readonly signal?: AbortSignal } = {}): Promise<DurableJobRecord | null> {
    const job = await get(id);
    if (!job || job.status !== 'running') return job;
    const handler = handlers[job.kind];
    if (!handler) return fail(job.id, { code: 'unknown_job_kind', message: `不支持的后台任务类型：${job.kind}`, status: 500 });
    if (job.dispatchState === 'pending') await markDispatched(job.id);
    const controller = new AbortController();
    let currentStage = job.stage;
    const unsubs = [
      bindAbort(runOptions.signal, () => controller.abort(runOptions.signal?.reason ?? new Error('worker_aborted'))),
      subscribeJob(job.id, msg => { if ('type' in msg) controller.abort(CANCEL_REASON); }),
    ];
    try {
      const result = await handler.run({
        id: job.id, kind: job.kind, requestId: job.requestId, input: job.input, checkpoint: job.checkpoint, signal: controller.signal,
        emit: async (event, data, opts) => { if (controller.signal.reason !== CANCEL_REASON) await appendEvent(job.id, event, data, { ...opts, requireRunning: true }); },
        setStage: async stage => {
          currentStage = stage;
          await setStage(job.id, stage);
        },
        saveCheckpoint: cp => saveCheckpoint(job.id, cp),
      });
      const latest = await get(job.id);
      return !latest || latest.status !== 'running' ? latest : await complete(job.id, result);
    } catch (error) {
      const latest = await get(job.id);
      if (!latest || latest.status === 'cancelled') return latest;
      if (runOptions.signal?.aborted && controller.signal.reason !== CANCEL_REASON) throw error;
      return await fail(job.id, (handler.classifyError ?? defaultClassifyError)(error, currentStage));
    } finally { unsubs.forEach(fn => fn()); }
  }

  async function waitForCompletion(id: string, waitOptions: { readonly signal?: AbortSignal; readonly pollMs?: number } = {}): Promise<DurableJobRecord> {
    const check = async (): Promise<DurableJobRecord | null> => {
      const rec = await get(id);
      if (!rec) throw jobNotFound();
      if (rec.status === 'done') return rec;
      if (rec.status !== 'running') throw new DurableJobFailure(terminalErrorFor(rec, '后台任务未完成。'));
      return null;
    };
    const immediate = await check();
    if (immediate) return immediate;
    if (waitOptions.signal?.aborted) throw new DurableJobFailure({ code: 'aborted', message: '等待任务已中断。', status: 499 });
    return new Promise<DurableJobRecord>((resolve, reject) => {
      let settled = false, checking = false;
      const cleanups: Array<() => void> = [];
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanups.forEach(c => c());
        fn();
      };
      const poll = () => {
        if (settled || checking) return;
        checking = true;
        void check().then(r => r && done(() => resolve(r)), err => done(() => reject(err))).finally(() => { checking = false; });
      };
      const timer = setInterval(poll, waitOptions.pollMs ?? 2_000);
      timer.unref?.();
      cleanups.push(
        () => clearInterval(timer),
        subscribeJob(id, msg => { if ('type' in msg || msg.event === 'done' || msg.event === 'error') poll(); }, poll),
        bindAbort(waitOptions.signal, () => done(() => reject(new DurableJobFailure({ code: 'aborted', message: '等待任务已中断。', status: 499 })))),
      );
      if (!settled) poll();
    });
  }

  return {
    start, get, getByExecutionRef, readEvents, appendEvent, setStage, saveCheckpoint, complete, fail, executeJob, waitForCompletion,
    list(filter: { kind?: string; status?: DurableJobStatus; lane?: DurableJobLane; limit?: number } = {}): Promise<DurableJobRecord[]> {
      const params: SqlValue[] = [learner], where = ['j.learner_id=$1'];
      for (const key of ['kind', 'status', 'lane'] as const) if (filter[key]) where.push(`j.${key}=$${params.push(filter[key]!)}`);
      return queryJobs(where.join(' AND '), params, 'j.updated_at DESC', Math.max(1, Math.min(100, Math.trunc(filter.limit ?? 20))));
    },
    async relayPendingJobs(dispatchFn: (job: DurableJobRecord) => Promise<void>, laneFilter?: DurableJobLane): Promise<number> {
      const jobs = await queryJobs("j.learner_id=$1 AND j.status='running' AND j.dispatch_state='pending' AND ($2::text IS NULL OR j.lane=$2)", [learner, laneFilter ?? null], 'j.created_at ASC', 100);
      for (const job of jobs) {
        await dispatchFn(job);
        await markDispatched(job.id);
      }
      return jobs.length;
    },
    async cancel(id: string): Promise<DurableJobRecord | null> {
      const rec = await get(id);
      if (!rec || rec.status !== 'running') return rec;
      const updated = await finishError(id, 'cancelled', { code: 'cancelled', status: 499, message: '任务已取消。' });
      await dispatcher?.cancel?.(rec).catch(() => undefined);
      return updated;
    },
    async executeByExecutionRef(ref: string, opts: { readonly signal?: AbortSignal } = {}) {
      const job = await getByExecutionRef(ref);
      return job?.status === 'running' ? executeJob(job.id, opts) : null;
    },
    async failByExecutionRef(ref: string, err: DurableJobError) {
      const job = await getByExecutionRef(ref);
      return job?.status === 'running' ? fail(job.id, err) : job;
    },
    async runAndWait<T = unknown>(kind: string, rawInput: Record<string, unknown>): Promise<T> {
      const job = await start(kind, rawInput);
      return (job.status === 'done' ? job : await waitForCompletion(job.id)).result as T;
    },
    async streamEvents(id: string, req: IncomingMessage, res: ServerResponse, afterSeq = 0): Promise<void> {
      const record = await get(id);
      if (!record) return void res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: '找不到对应的后台任务。', code: 'job_not_found' }));
      await streamSequencedEvents<DurableJobEvent>({
        req, res, afterSeq,
        initialFrame: { event: 'job', data: { jobId: record.id, kind: record.kind, status: record.status, stage: record.stage } },
        readHistory: seq => readEvents(id, seq),
        subscribeLive: (onEvent, onReconnect) => {
          let delivery = Promise.resolve();
          return subscribeJob(id, msg => {
            if ('type' in msg) return;
            delivery = delivery.then(async () => {
              const ev = msg.fetch ? await readEventBySeq(id, msg.seq) : { seq: msg.seq, event: msg.event, data: msg.data };
              if (ev) onEvent(ev);
            }).catch(() => undefined);
          }, onReconnect);
        },
        readTerminalFallback: async () => {
          const latest = await get(id);
          if (!latest || latest.status === 'running') return null;
          return latest.status === 'done'
            ? { seq: latest.lastSeq, event: 'done', data: latest.result }
            : { seq: latest.lastSeq, event: 'error', data: errorPayload(terminalErrorFor(latest, '任务已结束。')) };
        },
        isTerminalEvent: ev => ev.event === 'done' || ev.event === 'error',
      });
    },
    stop() {
      for (const fn of [...cleanupFns]) fn();
      cleanupFns.clear();
    },
  };
}

export function mountDurableJobRoutes(kit: {
  get: (path: string, run: (params: readonly string[], url: URL) => Promise<unknown>) => void;
  post: (path: string, run: (input: Record<string, unknown>, params: readonly string[]) => Promise<unknown>, status?: number) => void;
  raw: (method: string, path: string, action: (req: IncomingMessage, res: ServerResponse, params: readonly string[], url: URL) => Promise<void>) => void;
}, jobs: DurableJobManager): void {
  const reqJob = (job: DurableJobRecord | null) => (job ? { job } : Promise.reject(jobNotFound()));
  kit.get('/api/jobs', async (_p, url) => {
    const sp = url.searchParams, status = inList(sp.get('status'), STATUSES);
    const limit = sp.has('limit') ? Number(sp.get('limit')) : Number.NaN;
    return { jobs: await jobs.list({ ...(sp.get('kind') && { kind: sp.get('kind')! }), ...(status && { status }), ...(Number.isFinite(limit) && { limit }) }) };
  });
  kit.post('/api/jobs', async input => {
    const requestId = nonEmpty(input.requestId);
    return { job: await jobs.start(nonEmpty(input.kind) ?? '', { ...asObj(input.input), ...(requestId && { requestId }) }) };
  }, 202);
  kit.get('/api/jobs/:seg', async ([id]) => reqJob(await jobs.get(id!)));
  kit.raw('GET', '/api/jobs/:seg/events', async (req, res, [id], url) => {
    const raw = url.searchParams.get('after') ?? (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : '0');
    await jobs.streamEvents(id!, req, res, Number.isFinite(Number(raw)) ? Math.max(0, Math.trunc(Number(raw))) : 0);
  });
  kit.post('/api/jobs/:seg/cancel', async (_input, [id]) => reqJob(await jobs.cancel(id!)));
}
