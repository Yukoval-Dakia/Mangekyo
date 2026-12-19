import { mockSsePair } from '../test/sse.ts';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { createPgliteDb } from './db/pglite.ts';
import type { LearnerId } from './db/types.ts';
import { openDurableJobs } from './durable-jobs.ts';
import { parseSseText } from './sse-parser.ts';

const learner = 'learner-durable-test' as LearnerId;

function finishJobs(jobs: ReturnType<typeof openDurableJobs>, db: ReturnType<typeof createPgliteDb>) {
  return {
    async [Symbol.asyncDispose]() {
      jobs.stop();
      await db.close();
    },
  };
}

describe('durable-jobs', () => {
  it('rolls back a bound start on one PGlite connection and releases the binding for later work', async () => {
    const db = createPgliteDb(new PGlite());
    const jobs = openDurableJobs(db, { learner, handlers: { work: { run: async () => {} } } });
    await using cleanup = finishJobs(jobs, db);
    await jobs.list();
    const request = { requestId: 'bound-start' };
    const retry = Promise.withResolvers<void>();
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
    const db = createPgliteDb(new PGlite());
    let runs = 0;
    let cancelledAborted = false;
    const { promise: gate, resolve: releaseRun } = Promise.withResolvers<void>();

    const jobs = openDurableJobs(db, {
      learner,
      handlers: {
        work: {
          lane: 'user-async',
          run: async ctx => {
            runs += 1;
            await ctx.emit('stage', { stage: 'step1', status: 'active' });
            await gate;
            await ctx.emit('stage', { stage: 'step1', status: 'done' });
            return { ok: true, count: runs };
          },
        },
        cancellable: {
          lane: 'bg-staff-speculative',
          run: ctx => new Promise((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => {
              cancelledAborted = true;
              reject(new Error('aborted'));
            }, { once: true });
          }),
        },
      },
    });

    await using cleanup = finishJobs(jobs, db);
    const a = await jobs.start('work', { requestId: 'req-idem-1', topic: 'math' });
    const b = await jobs.start('work', { requestId: 'req-idem-1', topic: 'math' });
    expect(a.id).toBe(b.id);
    expect(a.lane).toBe('user-async');
    expect(a.dispatchState).toBe('pending');
    expect(a.executionRef).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(runs).toBe(0);

    // Relay dispatches explicitly to an external worker (Temporal activity in production)
    const relayed: string[] = [];
    await jobs.relayPendingJobs(async job => {
      relayed.push(job.executionRef!);
    }, 'user-async');
    expect(relayed).toEqual([a.executionRef]);
    expect((await jobs.get(a.id))?.dispatchState).toBe('dispatched');

    const workerExec = jobs.executeByExecutionRef(a.executionRef!);

    // Connect SSE client and immediately disconnect mid-flight — job must NOT cancel
    const disconnected = mockSsePair();
    const streamPromise = jobs.streamEvents(a.id, disconnected.req, disconnected.res, 0);
    await new Promise(r => setTimeout(r, 20));
    disconnected.req.emit('close');
    await streamPromise;

    releaseRun();
    await workerExec;
    const settled = await jobs.waitForCompletion(a.id);
    expect(settled.status).toBe('done');
    expect(settled.result).toEqual({ ok: true, count: 1 });
    expect(runs).toBe(1);

    // Explicit cancel via notification bus aborts worker signal and transitions job to cancelled
    const c = await jobs.start('cancellable', { requestId: 'req-cancel-1' });
    const cancelExec = jobs.executeJob(c.id);
    await new Promise(r => setTimeout(r, 15));
    const cancelled = await jobs.cancel(c.id);
    await cancelExec;
    expect(cancelled?.status).toBe('cancelled');
    expect(cancelledAborted).toBe(true);
  });

  it('resumes from persisted checkpoint across worker crash, handles large spill events, and deduplicates lastSeq SSE frames', async () => {
    const db = createPgliteDb(new PGlite());
    const { promise: checkpointReady, resolve: checkpointSaved } = Promise.withResolvers<void>();
    let seenResumeCheckpoint: unknown = null;
    const { promise: resumedGate, resolve: releaseResumed } = Promise.withResolvers<void>();
    const largeText = 'L'.repeat(7200);

    const worker1 = openDurableJobs(db, {
      learner,
      handlers: {
        pipeline: {
          run: async ctx => {
            await ctx.emit('stage', { stage: 'phase1', status: 'active' });
            await ctx.saveCheckpoint({ step: 1, partial: ['alpha'] });
            await ctx.emit('finding', { label: 'alpha' });
            checkpointSaved();
            await new Promise((_r, reject) => {
              ctx.signal.addEventListener('abort', () => reject(new Error('worker_shutdown')), { once: true });
            });
            return { never: true };
          },
        },
      },
    });

    const started = await worker1.start('pipeline', { requestId: 'req-restart-1' });
    const worker1Abort = new AbortController();
    const run1 = worker1.executeJob(started.id, { signal: worker1Abort.signal });
    await checkpointReady;
    // Simulate Temporal worker shutdown/preemption: aborts without marking durable_jobs failed
    worker1Abort.abort(new Error('worker_shutdown'));
    await expect(run1).rejects.toThrow('worker_shutdown');
    worker1.stop();

    const worker2 = openDurableJobs(db, {
      learner,
      handlers: {
        pipeline: {
          run: async ctx => {
            seenResumeCheckpoint = ctx.checkpoint;
            await resumedGate;
            await ctx.emit('finding', { label: 'beta', blob: largeText });
            return { restored: ctx.checkpoint, done: true };
          },
        },
      },
    });

    await using cleanup = finishJobs(worker2, db);
    const beforeResume = await worker2.get(started.id);
    expect(beforeResume?.status).toBe('running');
    expect(beforeResume?.checkpoint).toEqual({ step: 1, partial: ['alpha'] });

    const live = mockSsePair();
    const liveStream = worker2.streamEvents(started.id, live.req, live.res, 1);
    const run2 = worker2.executeJob(started.id);
    await new Promise(r => setTimeout(r, 20));
    releaseResumed();
    await Promise.all([run2, liveStream]);

    const frames = parseSseText(live.chunks.join(''))
      .filter(f => f.event !== 'job')
      .map(f => ({ seq: Number(f.id ?? 0), event: f.event, data: JSON.parse(f.data) }));
    expect(frames.map(f => f.seq)).toEqual([2, 3, 4]);
    expect(frames.map(f => f.event)).toEqual(['finding', 'finding', 'done']);
    expect(frames[1]?.data).toEqual({ label: 'beta', blob: largeText });
    expect(seenResumeCheckpoint).toEqual({ step: 1, partial: ['alpha'] });
    expect(frames[2]?.data).toEqual({ restored: { step: 1, partial: ['alpha'] }, done: true });
  });

  it('preserves monotonic order on delayed >6500B spill fetch and marks retry-exhausted jobs failed via failByExecutionRef', async () => {
    const rawDb = createPgliteDb(new PGlite());
    const delayedDb: typeof rawDb = {
      ...rawDb,
      async query(sql, params) {
        if (sql.includes('FROM durable_job_events WHERE job_id = $1 AND seq = $2')) {
          await new Promise(r => setTimeout(r, 40));
        }
        return rawDb.query(sql, params);
      },
    };
    const bigPayload = 'X'.repeat(7200);
    const jobs = openDurableJobs(delayedDb, {
      learner,
      handlers: {
        spill: {
          run: async ctx => {
            await ctx.emit('big_chunk', { blob: bigPayload });
            await ctx.emit('small_step', { step: 2 });
            return { ok: true };
          },
        },
        exhausted: { run: async () => new Promise(() => {}) },
      },
    });
    await using cleanup = finishJobs(jobs, rawDb);
    const job = await jobs.start('spill', { requestId: 'req-spill-race-1' });
    const sse = mockSsePair();
    const streaming = jobs.streamEvents(job.id, sse.req, sse.res, 0);
    await new Promise(r => setTimeout(r, 15));
    await jobs.executeJob(job.id);
    await streaming;
    const frames = parseSseText(sse.chunks.join('')).filter(f => f.event !== 'job');
    expect(frames.map(f => Number(f.id))).toEqual([1, 2, 3]);
    expect(frames.map(f => f.event)).toEqual(['big_chunk', 'small_step', 'done']);
    expect(JSON.parse(frames[0]!.data)).toEqual({ blob: bigPayload });

    // Temporal terminal === true failure transitions still-running job to failed
    const stuck = await jobs.start('exhausted', { requestId: 'req-exhausted-1' });
    const failed = await jobs.failByExecutionRef(stuck.executionRef!, {
      code: 'job_retries_exhausted', message: '后台任务多次重试后仍未完成，请重试。', status: 503,
    });
    expect(failed?.status).toBe('failed');
    expect(failed?.error?.code).toBe('job_retries_exhausted');
    await expect(jobs.waitForCompletion(stuck.id)).rejects.toMatchObject({ code: 'job_retries_exhausted', status: 503 });
  });
});
