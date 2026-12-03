import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { createPgliteDb } from './db/pglite.ts';
import type { LearnerId } from './db/types.ts';
import { openDurableJobs } from './durable-jobs.ts';

const learner = 'learner-durable-test' as LearnerId;

function mockSsePair() {
  const req = new EventEmitter() as IncomingMessage;
  const resEmitter = new EventEmitter();
  const chunks: string[] = [];
  let ended = false;
  const res = Object.assign(resEmitter, {
    get writableEnded() { return ended; },
    destroyed: false,
    writeHead() { return res; },
    flushHeaders() {},
    setTimeout() {},
    write(chunk: string) { chunks.push(chunk); return true; },
    end(chunk?: string) {
      if (chunk) chunks.push(chunk);
      ended = true;
      return res;
    },
  }) as unknown as ServerResponse;
  return { req, res, chunks, isEnded: () => ended };
}

function parseSseFrames(raw: string) {
  return raw.split('\n\n').filter(f => f.trim() && !f.trim().startsWith(':')).map(frame => {
    let seq = 0, event = 'message', data = '';
    for (const line of frame.split('\n')) {
      if (line.startsWith('id:')) seq = Number(line.slice(3).trim());
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    return { seq, event, data: data ? JSON.parse(data) : null };
  });
}

describe('durable-jobs', () => {
  it('enforces requestId idempotency, survives SSE disconnect, and supports explicit cancel', async () => {
    const db = createPgliteDb(new PGlite());
    let runs = 0;
    let releaseRun!: () => void;
    let cancelledAborted = false;
    const gate = new Promise<void>(r => { releaseRun = r; });

    const jobs = openDurableJobs(db, {
      learner,
      handlers: {
        work: {
          run: async ctx => {
            runs += 1;
            await ctx.emit('stage', { stage: 'step1', status: 'active' });
            await gate;
            await ctx.emit('stage', { stage: 'step1', status: 'done' });
            return { ok: true, count: runs };
          },
        },
        cancellable: {
          run: ctx => new Promise((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => {
              cancelledAborted = true;
              reject(new Error('aborted'));
            }, { once: true });
          }),
        },
      },
    });

    try {
      const a = await jobs.start('work', { requestId: 'req-idem-1', topic: 'math' });
      const b = await jobs.start('work', { requestId: 'req-idem-1', topic: 'math' });
      expect(a.id).toBe(b.id);

      // Connect SSE client and immediately disconnect mid-flight — job must NOT cancel
      const disconnected = mockSsePair();
      const streamPromise = jobs.streamEvents(a.id, disconnected.req, disconnected.res, 0);
      await new Promise(r => setTimeout(r, 20));
      disconnected.req.emit('close');
      await streamPromise;

      releaseRun();
      const settled = await jobs.waitForCompletion(a.id);
      expect(settled.status).toBe('done');
      expect(settled.result).toEqual({ ok: true, count: 1 });
      expect(runs).toBe(1);

      // Explicit cancel aborts signal and transitions job to cancelled
      const c = await jobs.start('cancellable', { requestId: 'req-cancel-1' });
      const cancelled = await jobs.cancel(c.id);
      expect(cancelled?.status).toBe('cancelled');
      expect(cancelledAborted).toBe(true);
    } finally {
      jobs.stop();
      await db.close();
    }
  });

  it('persists checkpoint across stop() restart, resumes interrupted jobs, and deduplicates SSE replay/live frames', async () => {
    const db = createPgliteDb(new PGlite());
    let checkpointSaved!: () => void;
    const checkpointReady = new Promise<void>(r => { checkpointSaved = r; });
    let seenResumeCheckpoint: unknown = null;
    let releaseResumed!: () => void;
    const resumedGate = new Promise<void>(r => { releaseResumed = r; });

    const firstInstance = openDurableJobs(db, {
      learner,
      handlers: {
        pipeline: {
          run: async ctx => {
            await ctx.emit('stage', { stage: 'phase1', status: 'active' });
            await ctx.saveCheckpoint({ step: 1, partial: ['alpha'] });
            await ctx.emit('finding', { label: 'alpha' });
            checkpointSaved();
            await new Promise((_r, reject) => {
              ctx.signal.addEventListener('abort', () => reject(new Error('shutdown')), { once: true });
            });
            return { never: true };
          },
        },
      },
    });

    const started = await firstInstance.start('pipeline', { requestId: 'req-restart-1' });
    await checkpointReady;
    // Simulate container shutdown: stop() aborts in-flight call WITHOUT marking failed
    firstInstance.stop();
    await new Promise(r => setTimeout(r, 15));

    const secondInstance = openDurableJobs(db, {
      learner,
      handlers: {
        pipeline: {
          run: async ctx => {
            seenResumeCheckpoint = ctx.checkpoint;
            await resumedGate;
            await ctx.emit('finding', { label: 'beta' });
            return { restored: ctx.checkpoint, done: true };
          },
        },
      },
    });

    try {
      const beforeResume = await secondInstance.get(started.id);
      expect(beforeResume?.status).toBe('running');
      expect(beforeResume?.checkpoint).toEqual({ step: 1, partial: ['alpha'] });

      const resumedCount = await secondInstance.resumeInterrupted();
      expect(resumedCount).toBe(1);

      // Attach SSE afterSeq=1 (skip seq 1, replay seq 2, then receive live seq 3 + done seq 4)
      const live = mockSsePair();
      const liveStream = secondInstance.streamEvents(started.id, live.req, live.res, 1);
      await new Promise(r => setTimeout(r, 20));
      releaseResumed();
      await liveStream;

      const frames = parseSseFrames(live.chunks.join('')).filter(f => f.event !== 'job');
      const seqs = frames.map(f => f.seq);
      expect(seqs).toEqual([2, 3, 4]);
      expect(frames.map(f => f.event)).toEqual(['finding', 'finding', 'done']);
      expect(seenResumeCheckpoint).toEqual({ step: 1, partial: ['alpha'] });
      expect(frames[2]?.data).toEqual({ restored: { step: 1, partial: ['alpha'] }, done: true });
    } finally {
      secondInstance.stop();
      await db.close();
    }
  });
});
