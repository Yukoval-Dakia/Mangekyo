import { mockSsePair } from '../test/sse.ts';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { createPgliteDb } from './db/pglite.ts';
import type { LearnerId } from './db/types.ts';
import { openDurableJobs, type DurableJobHandler } from './durable-jobs.ts';
import { parseSseText } from './sse-parser.ts';

const learner = 'learner-durable-test' as LearnerId;
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function openScopedJobs(
  handlers: Record<string, DurableJobHandler>, db = createPgliteDb(new PGlite()), closeDb = db,
) {
  const jobs = openDurableJobs(db, { learner, handlers });
  return { db, jobs, async [Symbol.asyncDispose]() {
    jobs.stop();
    await closeDb.close();
  } };
}

const waitAbort = (signal: AbortSignal, onAbort: () => Error) =>
  new Promise<never>((_r, reject) => signal.addEventListener('abort', () => reject(onAbort()), { once: true }));
const eventFrames = (chunks: readonly string[]) => parseSseText(chunks.join(''))
  .filter(f => f.event !== 'job').map(f => ({ seq: Number(f.id ?? 0), event: f.event, data: JSON.parse(f.data) }));

describe('durable-jobs', () => {
  it('rolls back a bound start on one PGlite connection and releases the binding for later work', async () => {
    await using scoped = openScopedJobs({ work: { run: async () => {} } });
    const { db, jobs } = scoped, request = { requestId: 'bound-start' }, retry = Promise.withResolvers<void>();
    await jobs.list();
    let later: ReturnType<typeof jobs.start>;
    const failure = new Error('rollback');
    await expect(db.tx({ learner }, tx => tx.withBoundQueries(async () => {
      await jobs.start('work', request);
      later = retry.promise.then(() => jobs.start('work', request));
      throw failure;
    }))).rejects.toBe(failure);
    expect(await jobs.list()).toEqual([]);
    retry.resolve();
    const committed = await later!;
    expect(await jobs.list()).toEqual([committed]);
  });

  it('never launches in-process, enforces requestId idempotency, survives SSE disconnect, and supports cancel', async () => {
    let runs = 0, cancelledAborted = false;
    const { promise: gate, resolve: releaseRun } = Promise.withResolvers<void>();
    await using scoped = openScopedJobs({
      work: { lane: 'user-async', run: async ctx => {
        runs += 1;
        await ctx.emit('stage', { stage: 'step1', status: 'active' });
        await gate;
        await ctx.emit('stage', { stage: 'step1', status: 'done' });
        return { ok: true, count: runs };
      } },
      cancellable: { lane: 'bg-staff-speculative',
        run: ctx => waitAbort(ctx.signal, () => ((cancelledAborted = true), new Error('aborted'))) },
    });
    const { jobs } = scoped;
    const a = await jobs.start('work', { requestId: 'req-idem-1', topic: 'math' });
    const b = await jobs.start('work', { requestId: 'req-idem-1', topic: 'math' });
    expect(a).toMatchObject({ id: b.id, lane: 'user-async', dispatchState: 'pending' });
    expect([a.executionRef, runs]).toEqual([expect.stringMatching(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/), 0]);

    const relayed: string[] = [];
    await jobs.relayPendingJobs(async job => { relayed.push(job.executionRef!); }, 'user-async');
    expect([relayed, (await jobs.get(a.id))?.dispatchState]).toEqual([[a.executionRef], 'dispatched']);

    const workerExec = jobs.executeByExecutionRef(a.executionRef!), disconnected = mockSsePair();
    const streamPromise = jobs.streamEvents(a.id, disconnected.req, disconnected.res, 0);
    await delay(20);
    disconnected.req.emit('close');
    await streamPromise;
    releaseRun();
    await workerExec;
    expect([await jobs.waitForCompletion(a.id), runs])
      .toMatchObject([{ status: 'done', result: { ok: true, count: 1 } }, 1]);

    const c = await jobs.start('cancellable', { requestId: 'req-cancel-1' });
    const cancelExec = jobs.executeJob(c.id);
    await delay(15);
    const cancelled = await jobs.cancel(c.id);
    await cancelExec;
    expect([cancelled?.status, cancelledAborted]).toEqual(['cancelled', true]);
  });

  it('resumes from persisted checkpoint across worker crash, handles large spill events, and deduplicates lastSeq SSE frames', async () => {
    const db = createPgliteDb(new PGlite()), largeText = 'L'.repeat(7200);
    const { promise: checkpointReady, resolve: checkpointSaved } = Promise.withResolvers<void>();
    const { promise: resumedGate, resolve: releaseResumed } = Promise.withResolvers<void>();
    let seenResumeCheckpoint: unknown = null;
    const worker1 = openDurableJobs(db, { learner, handlers: { pipeline: { run: async ctx => {
      await ctx.emit('stage', { stage: 'phase1', status: 'active' });
      await ctx.saveCheckpoint({ step: 1, partial: ['alpha'] });
      await ctx.emit('finding', { label: 'alpha' });
      checkpointSaved();
      await waitAbort(ctx.signal, () => new Error('worker_shutdown'));
      return { never: true };
    } } } });
    const started = await worker1.start('pipeline', { requestId: 'req-restart-1' });
    const worker1Abort = new AbortController();
    const run1 = worker1.executeJob(started.id, { signal: worker1Abort.signal });
    await checkpointReady;
    worker1Abort.abort(new Error('worker_shutdown'));
    await expect(run1).rejects.toThrow('worker_shutdown');
    worker1.stop();

    await using scoped = openScopedJobs({ pipeline: { run: async ctx => {
      seenResumeCheckpoint = ctx.checkpoint;
      await resumedGate;
      await ctx.emit('finding', { label: 'beta', blob: largeText });
      return { restored: ctx.checkpoint, done: true };
    } } }, db);
    const { jobs: worker2 } = scoped;
    expect(await worker2.get(started.id))
      .toMatchObject({ status: 'running', checkpoint: { step: 1, partial: ['alpha'] } });

    const live = mockSsePair(), liveStream = worker2.streamEvents(started.id, live.req, live.res, 1);
    const run2 = worker2.executeJob(started.id);
    await delay(20);
    releaseResumed();
    await Promise.all([run2, liveStream]);

    const frames = eventFrames(live.chunks);
    expect([frames.map(f => [f.seq, f.event]), frames[1]?.data, seenResumeCheckpoint, frames[2]?.data]).toEqual([
      [[2, 'finding'], [3, 'finding'], [4, 'done']], { label: 'beta', blob: largeText },
      { step: 1, partial: ['alpha'] }, { restored: { step: 1, partial: ['alpha'] }, done: true },
    ]);
  });

  it('preserves monotonic order on delayed >6500B spill fetch and marks retry-exhausted jobs failed via failByExecutionRef', async () => {
    const rawDb = createPgliteDb(new PGlite()), bigPayload = 'X'.repeat(7200);
    const delayedDb: typeof rawDb = { ...rawDb, async query(sql, params) {
      if (sql.includes('FROM durable_job_events WHERE job_id = $1 AND seq = $2')) await delay(40);
      return rawDb.query(sql, params);
    } };
    await using scoped = openScopedJobs({
      spill: { run: async ctx => {
        await ctx.emit('big_chunk', { blob: bigPayload });
        await ctx.emit('small_step', { step: 2 });
        return { ok: true };
      } },
      exhausted: { run: async () => new Promise(() => {}) },
    }, delayedDb, rawDb);
    const { jobs } = scoped;
    const job = await jobs.start('spill', { requestId: 'req-spill-race-1' }), sse = mockSsePair();
    const streaming = jobs.streamEvents(job.id, sse.req, sse.res, 0);
    await delay(15);
    await jobs.executeJob(job.id);
    await streaming;
    const frames = eventFrames(sse.chunks);
    expect([frames.map(f => [f.seq, f.event]), frames[0]?.data])
      .toEqual([[[1, 'big_chunk'], [2, 'small_step'], [3, 'done']], { blob: bigPayload }]);

    const stuck = await jobs.start('exhausted', { requestId: 'req-exhausted-1' });
    const failed = await jobs.failByExecutionRef(stuck.executionRef!, {
      code: 'job_retries_exhausted', message: '后台任务多次重试后仍未完成，请重试。', status: 503,
    });
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'job_retries_exhausted' } });
    await expect(jobs.waitForCompletion(stuck.id)).rejects.toMatchObject({ code: 'job_retries_exhausted', status: 503 });
  });
});
