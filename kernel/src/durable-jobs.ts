import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Db, DbQuery, LearnerId } from './db/types.ts';

export type DurableJobStatus = 'running' | 'done' | 'failed' | 'cancelled';

export type DurableJobError = {
  readonly code: string;
  readonly message: string;
  readonly status: number;
  readonly next?: string;
  readonly stage?: string;
};

export type DurableJobRecord = {
  readonly id: string;
  readonly kind: string;
  readonly requestId: string;
  readonly status: DurableJobStatus;
  readonly stage: string | null;
  readonly input: Record<string, unknown>;
  readonly checkpoint: unknown;
  readonly result: unknown;
  readonly error: DurableJobError | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
  readonly lastSeq: number;
};

export type DurableJobEvent = {
  readonly seq: number;
  readonly event: string;
  readonly data: unknown;
};

export type DurableJobRunContext = {
  readonly id: string;
  readonly kind: string;
  readonly requestId: string;
  readonly input: Record<string, unknown>;
  readonly checkpoint: unknown;
  readonly signal: AbortSignal;
  emit(event: string, data: unknown, options?: { readonly transient?: boolean }): Promise<void>;
  setStage(stage: string): Promise<void>;
  saveCheckpoint(checkpoint: unknown): Promise<void>;
};

export type DurableJobHandler = {
  readonly prepare?: (input: Record<string, unknown>) => Promise<{
    readonly requestId: string;
    readonly input: Record<string, unknown>;
    readonly immediateResult?: unknown;
  }>;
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
  await tx.query(`CREATE TABLE IF NOT EXISTS durable_jobs (
    id text PRIMARY KEY,
    learner_id text NOT NULL,
    kind text NOT NULL,
    request_id text NOT NULL,
    status text NOT NULL CHECK (status IN ('running', 'done', 'failed', 'cancelled')),
    stage text,
    input jsonb NOT NULL DEFAULT '{}'::jsonb,
    checkpoint jsonb,
    result jsonb,
    error_code text,
    error_message text,
    error_status integer,
    error_next text,
    error_stage text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    UNIQUE (learner_id, kind, request_id)
  )`);
  await tx.query(`CREATE INDEX IF NOT EXISTS durable_jobs_active_idx
    ON durable_jobs (learner_id, kind, created_at DESC) WHERE status = 'running'`);
  await tx.query(`CREATE INDEX IF NOT EXISTS durable_jobs_recent_idx
    ON durable_jobs (learner_id, kind, updated_at DESC)`);
  await tx.query(`CREATE TABLE IF NOT EXISTS durable_job_events (
    job_id text NOT NULL REFERENCES durable_jobs(id) ON DELETE CASCADE,
    seq integer NOT NULL,
    event text NOT NULL,
    data jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (job_id, seq)
  )`);
}

type JobRow = {
  id: string;
  kind: string;
  request_id: string;
  status: DurableJobStatus;
  stage: string | null;
  input: Record<string, unknown>;
  checkpoint: unknown;
  result: unknown;
  error_code: string | null;
  error_message: string | null;
  error_status: number | null;
  error_next: string | null;
  error_stage: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  finished_at: Date | string | null;
  last_seq?: number | string | null;
};

type ActiveRun = {
  controller: AbortController;
  promise: Promise<void>;
  seq: number;
  stage: string | null;
  cancelled: boolean;
  listeners: Set<(ev: DurableJobEvent) => void>;
};

const sseHeaders = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const;

const toIso = (value: Date | string | null | undefined): string =>
  value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : new Date().toISOString();

function toRecord(row: JobRow): DurableJobRecord {
  const error: DurableJobError | null = row.error_message
    ? {
      code: row.error_code ?? 'job_failed',
      message: row.error_message,
      status: row.error_status ?? 502,
      ...(row.error_next ? { next: row.error_next } : {}),
      ...(row.error_stage ? { stage: row.error_stage } : {}),
    }
    : null;
  return {
    id: row.id,
    kind: row.kind,
    requestId: row.request_id,
    status: row.status,
    stage: row.stage,
    input: row.input && typeof row.input === 'object' && !Array.isArray(row.input) ? row.input : {},
    checkpoint: row.checkpoint ?? null,
    result: row.result ?? null,
    error,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    finishedAt: row.finished_at ? toIso(row.finished_at) : null,
    lastSeq: Number(row.last_seq ?? 0) || 0,
  };
}

function defaultClassifyError(error: unknown, stage: string | null): DurableJobError {
  const err = error as { status?: unknown; code?: unknown; responseCode?: unknown; next?: unknown; message?: unknown } | null;
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 502;
  const code = typeof err?.responseCode === 'string' && err.responseCode
    ? err.responseCode
    : typeof err?.code === 'string' && err.code ? err.code : 'job_failed';
  const message = typeof err?.message === 'string' && err.message ? err.message : '后台任务执行失败，请重试。';
  const next = typeof err?.next === 'string' && err.next ? err.next : (code === 'model_unavailable' ? 'settings' : undefined);
  return { code, message, status, ...(next ? { next } : {}), ...(stage ? { stage } : {}) };
}

function formatSseFrame(event: string, data: unknown, seq?: number): string {
  const idLine = seq && seq > 0 ? `id: ${seq}\n` : '';
  return `${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export type DurableJobManager = ReturnType<typeof openDurableJobs>;

export function openDurableJobs(
  db: Db,
  options: {
    readonly learner: LearnerId;
    readonly handlers: Readonly<Record<string, DurableJobHandler>>;
  },
) {
  const { learner, handlers } = options;
  const active = new Map<string, ActiveRun>();
  let shuttingDown = false;
  let schemaEnsured = false;

  async function ensureSchema(): Promise<void> {
    if (schemaEnsured) return;
    await migrateDurableJobs(db);
    schemaEnsured = true;
  }

  async function get(id: string): Promise<DurableJobRecord | null> {
    await ensureSchema();
    const { rows: [row] } = await db.query<JobRow>(
      `SELECT j.*, COALESCE((SELECT max(seq) FROM durable_job_events e WHERE e.job_id = j.id), 0) AS last_seq
       FROM durable_jobs j WHERE j.id = $1 AND j.learner_id = $2`,
      [id, learner],
    );
    return row ? toRecord(row) : null;
  }

  async function list(filter: { kind?: string; status?: DurableJobStatus; limit?: number } = {}): Promise<DurableJobRecord[]> {
    await ensureSchema();
    const params: (string | number)[] = [learner];
    const where = ['j.learner_id = $1'];
    if (filter.kind) {
      params.push(filter.kind);
      where.push(`j.kind = $${params.length}`);
    }
    if (filter.status) {
      params.push(filter.status);
      where.push(`j.status = $${params.length}`);
    }
    const limit = Math.max(1, Math.min(50, Math.trunc(filter.limit ?? 10)));
    params.push(limit);
    const { rows } = await db.query<JobRow>(
      `SELECT j.*, COALESCE((SELECT max(seq) FROM durable_job_events e WHERE e.job_id = j.id), 0) AS last_seq
       FROM durable_jobs j WHERE ${where.join(' AND ')}
       ORDER BY j.updated_at DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map(toRecord);
  }

  async function readEvents(id: string, afterSeq = 0): Promise<DurableJobEvent[]> {
    await ensureSchema();
    const { rows } = await db.query<{ seq: number; event: string; data: unknown }>(
      'SELECT seq, event, data FROM durable_job_events WHERE job_id = $1 AND seq > $2 ORDER BY seq ASC',
      [id, Math.max(0, Math.trunc(afterSeq))],
    );
    return rows.map(r => ({ seq: Number(r.seq), event: r.event, data: r.data }));
  }

  async function appendEvent(run: ActiveRun, jobId: string, event: string, data: unknown, transient = false): Promise<void> {
    if (transient) {
      const ev: DurableJobEvent = { seq: 0, event, data };
      for (const listener of run.listeners) listener(ev);
      return;
    }
    const seq = ++run.seq;
    await db.query(
      'INSERT INTO durable_job_events (job_id, seq, event, data) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING',
      [jobId, seq, event, JSON.stringify(data)],
    );
    const ev: DurableJobEvent = { seq, event, data };
    for (const listener of run.listeners) listener(ev);
  }

  function launch(record: DurableJobRecord): ActiveRun {
    const existing = active.get(record.id);
    if (existing) return existing;
    const handler = handlers[record.kind];
    if (!handler) throw new DurableJobFailure({ code: 'invalid_job_kind', message: `不支持的任务类型：${record.kind}`, status: 400 });

    const controller = new AbortController();
    const run: ActiveRun = {
      controller,
      promise: Promise.resolve(),
      seq: record.lastSeq,
      stage: record.stage,
      cancelled: false,
      listeners: new Set(),
    };

    const setStage = async (stage: string) => {
      run.stage = stage;
      await db.query('UPDATE durable_jobs SET stage = $2, updated_at = now() WHERE id = $1', [record.id, stage]);
    };

    const saveCheckpoint = async (checkpoint: unknown) => {
      if (run.cancelled || shuttingDown) return;
      await db.query(
        'UPDATE durable_jobs SET checkpoint = $2::jsonb, updated_at = now() WHERE id = $1 AND status = $3',
        [record.id, JSON.stringify(checkpoint), 'running'],
      );
    };

    run.promise = (async () => {
      try {
        const result = await handler.run({
          id: record.id,
          kind: record.kind,
          requestId: record.requestId,
          input: record.input,
          checkpoint: record.checkpoint,
          signal: controller.signal,
          async emit(event, data, opts) {
            if (run.cancelled || shuttingDown) return;
            if (event === 'stage' && data && typeof data === 'object' && 'stage' in data && typeof (data as { stage?: unknown }).stage === 'string') {
              await setStage((data as { stage: string }).stage);
            }
            await appendEvent(run, record.id, event, data, opts?.transient === true);
          },
          setStage,
          saveCheckpoint,
        });
        if (run.cancelled || shuttingDown) return;
        await db.query(
          `UPDATE durable_jobs SET status = 'done', result = $2::jsonb, updated_at = now(), finished_at = now()
           WHERE id = $1 AND status = 'running'`,
          [record.id, JSON.stringify(result)],
        );
        await appendEvent(run, record.id, 'done', result, false);
      } catch (error) {
        if (run.cancelled || shuttingDown) return;
        const classified = handler.classifyError ? handler.classifyError(error, run.stage) : defaultClassifyError(error, run.stage);
        await db.query(
          `UPDATE durable_jobs
           SET status = 'failed', error_code = $2, error_message = $3, error_status = $4, error_next = $5, error_stage = $6,
               updated_at = now(), finished_at = now()
           WHERE id = $1 AND status = 'running'`,
          [record.id, classified.code, classified.message, classified.status, classified.next ?? null, classified.stage ?? run.stage],
        );
        if (classified.stage ?? run.stage) {
          await appendEvent(run, record.id, 'stage', { stage: classified.stage ?? run.stage, status: 'error', detail: classified.message }, false);
        }
        await appendEvent(run, record.id, 'error', {
          message: classified.message,
          code: classified.code,
          status: classified.status,
          ...(classified.stage ?? run.stage ? { stage: classified.stage ?? run.stage } : {}),
          ...(classified.next ? { next: classified.next } : {}),
        }, false);
      } finally {
        active.delete(record.id);
      }
    })();

    active.set(record.id, run);
    return run;
  }

  async function start(kind: string, rawInput: Record<string, unknown>): Promise<DurableJobRecord> {
    await ensureSchema();
    const handler = handlers[kind];
    if (!handler) throw new DurableJobFailure({ code: 'invalid_job_kind', message: `不支持的任务类型：${kind}`, status: 400 });

    const prepared = handler.prepare
      ? await handler.prepare(rawInput)
      : {
        requestId: typeof rawInput.requestId === 'string' && rawInput.requestId.trim() ? rawInput.requestId.trim().slice(0, 160) : `${kind}-${randomUUID()}`,
        input: rawInput,
      };

    const existing = await db.query<JobRow>(
      `SELECT j.*, COALESCE((SELECT max(seq) FROM durable_job_events e WHERE e.job_id = j.id), 0) AS last_seq
       FROM durable_jobs j WHERE j.learner_id = $1 AND j.kind = $2 AND j.request_id = $3`,
      [learner, kind, prepared.requestId],
    );
    if (existing.rows[0]) {
      const rec = toRecord(existing.rows[0]);
      if (rec.status === 'running' && !active.has(rec.id)) launch(rec);
      return rec;
    }

    const id = `job_${randomUUID().replace(/-/g, '')}`;
    const isImmediate = prepared.immediateResult !== undefined;
    const { rows: inserted } = await db.query<JobRow>(
      `INSERT INTO durable_jobs (id, learner_id, kind, request_id, status, input, result, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
       ON CONFLICT (learner_id, kind, request_id) DO NOTHING
       RETURNING *`,
      [
        id, learner, kind, prepared.requestId,
        isImmediate ? 'done' : 'running',
        JSON.stringify(prepared.input),
        isImmediate ? JSON.stringify(prepared.immediateResult) : null,
        isImmediate ? new Date() : null,
      ],
    );
    if (!inserted[0]) {
      const raced = await db.query<JobRow>(
        `SELECT j.*, COALESCE((SELECT max(seq) FROM durable_job_events e WHERE e.job_id = j.id), 0) AS last_seq
         FROM durable_jobs j WHERE j.learner_id = $1 AND j.kind = $2 AND j.request_id = $3`,
        [learner, kind, prepared.requestId],
      );
      const rec = toRecord(raced.rows[0]!);
      if (rec.status === 'running' && !active.has(rec.id)) launch(rec);
      return rec;
    }

    const rec = toRecord(inserted[0]);
    if (isImmediate) {
      await db.query(
        'INSERT INTO durable_job_events (job_id, seq, event, data) VALUES ($1, 1, $2, $3::jsonb) ON CONFLICT DO NOTHING',
        [rec.id, 'done', JSON.stringify(prepared.immediateResult)],
      );
      return { ...rec, lastSeq: 1 };
    }
    launch(rec);
    return rec;
  }

  async function cancel(id: string): Promise<DurableJobRecord | null> {
    await ensureSchema();
    const rec = await get(id);
    if (!rec) return null;
    if (rec.status !== 'running') return rec;
    const run = active.get(id);
    if (run) {
      run.cancelled = true;
      run.controller.abort(new Error('job_cancelled'));
    }
    await db.query(
      `UPDATE durable_jobs
       SET status = 'cancelled', error_code = 'cancelled', error_message = '任务已取消。', error_status = 499,
           updated_at = now(), finished_at = now()
       WHERE id = $1 AND learner_id = $2 AND status = 'running'`,
      [id, learner],
    );
    if (run) {
      await appendEvent(run, id, 'error', { code: 'cancelled', status: 499, message: '任务已取消。' }, false).catch(() => undefined);
    }
    return get(id);
  }

  async function waitForCompletion(id: string): Promise<DurableJobRecord> {
    const running = active.get(id);
    if (running) await running.promise;
    const final = await get(id);
    if (!final) throw new DurableJobFailure({ code: 'job_not_found', message: '找不到对应的后台任务。', status: 404 });
    if (final.status === 'done') return final;
    if (final.status === 'running') {
      launch(final);
      await active.get(id)?.promise;
      const settled = await get(id);
      if (settled?.status === 'done') return settled;
      throw new DurableJobFailure(settled?.error ?? { code: 'job_failed', message: '后台任务未能完成。', status: 502 });
    }
    throw new DurableJobFailure(final.error ?? { code: final.status, message: '后台任务未完成。', status: final.status === 'cancelled' ? 499 : 502 });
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
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    res.writeHead(200, sseHeaders);
    res.flushHeaders?.();

    let closed = false;
    let resolveStream!: () => void;
    const streamDone = new Promise<void>(resolve => { resolveStream = resolve; });
    const write = (chunk: string) => {
      if (!closed && !res.writableEnded && !res.destroyed) res.write(chunk);
    };
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepalive);
      liveRun?.listeners.delete(onLive);
      req.off('close', onClose);
      res.off('close', onClose);
      resolveStream();
    };
    const end = () => {
      cleanup();
      if (!res.writableEnded && !res.destroyed) res.end();
    };
    const onClose = () => { cleanup(); };
    req.once('close', onClose);
    res.once('close', onClose);

    const keepalive = setInterval(() => write(': keepalive\n\n'), 15_000);
    keepalive.unref?.();

    write(formatSseFrame('job', { jobId: record.id, kind: record.kind, status: record.status, stage: record.stage }));

    let lastSent = Math.max(0, Math.trunc(afterSeq));
    let replaying = true;
    const buffered: DurableJobEvent[] = [];
    const emitEvent = (ev: DurableJobEvent) => {
      if (closed) return;
      if (ev.seq > 0) {
        if (ev.seq <= lastSent) return;
        lastSent = ev.seq;
      }
      write(formatSseFrame(ev.event, ev.data, ev.seq));
      if (ev.event === 'done' || ev.event === 'error') end();
    };
    const onLive = (ev: DurableJobEvent) => {
      if (replaying) buffered.push(ev);
      else emitEvent(ev);
    };

    const liveRun = record.status === 'running' ? (active.get(id) ?? launch(record)) : undefined;
    liveRun?.listeners.add(onLive);

    const history = await readEvents(id, lastSent);
    for (const ev of history) emitEvent(ev);
    replaying = false;
    for (const ev of buffered) emitEvent(ev);

    if (closed) return;
    const latest = await get(id);
    if (!latest || latest.status === 'done') {
      if (latest) write(formatSseFrame('done', latest.result, latest.lastSeq));
      end();
    } else if (latest.status === 'failed' || latest.status === 'cancelled') {
      const err: DurableJobError = latest.error ?? { code: latest.status, message: '任务已结束。', status: latest.status === 'cancelled' ? 499 : 502 };
      write(formatSseFrame('error', { message: err.message, code: err.code, status: err.status, ...(err.stage ? { stage: err.stage } : {}), ...(err.next ? { next: err.next } : {}) }, latest.lastSeq));
      end();
    }
    await streamDone;
  }

  async function resumeInterrupted(): Promise<number> {
    await ensureSchema();
    const pending = await list({ status: 'running', limit: 50 });
    let resumed = 0;
    for (const job of pending) {
      if (handlers[job.kind] && !active.has(job.id)) {
        launch(job);
        resumed += 1;
      }
    }
    return resumed;
  }

  function stop(): void {
    shuttingDown = true;
    for (const run of active.values()) {
      run.controller.abort(new Error('server_shutdown'));
    }
    active.clear();
  }

  return { start, get, list, cancel, waitForCompletion, runAndWait, streamEvents, resumeInterrupted, stop };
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
    const items = await jobs.list({
      ...(kind ? { kind } : {}),
      ...(status ? { status } : {}),
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
    });
    return { jobs: items };
  });
  kit.post('/api/jobs', async input => {
    const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
    const payload = input.input && typeof input.input === 'object' && !Array.isArray(input.input)
      ? input.input as Record<string, unknown>
      : {};
    const requestId = typeof input.requestId === 'string' && input.requestId.trim() ? input.requestId.trim() : undefined;
    const job = await jobs.start(kind, requestId ? { ...payload, requestId } : payload);
    return { job };
  }, 202);
  kit.get('/api/jobs/:seg', async ([id]) => {
    const job = await jobs.get(id!);
    if (!job) throw new DurableJobFailure({ code: 'job_not_found', message: '找不到对应的后台任务。', status: 404 });
    return { job };
  });
  kit.raw('GET', '/api/jobs/:seg/events', async (req, res, [id], url) => {
    const afterParam = url.searchParams.get('after') ?? (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : '0');
    const after = Number.isFinite(Number(afterParam)) ? Math.max(0, Math.trunc(Number(afterParam))) : 0;
    await jobs.streamEvents(id!, req, res, after);
  });
  kit.post('/api/jobs/:seg/cancel', async (_input, [id]) => {
    const job = await jobs.cancel(id!);
    if (!job) throw new DurableJobFailure({ code: 'job_not_found', message: '找不到对应的后台任务。', status: 404 });
    return { job };
  });
}

