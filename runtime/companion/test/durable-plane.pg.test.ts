import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import pg from 'pg';
import { expect, vi } from 'vitest';
import {
  attachPgNotificationListener,
  getDbNotificationBus,
  openDurableJobs,
  parseSseText,
  WORK_OUTBOX_CHANNEL,
} from '../../../kernel/src/host-api.ts';
import { requestWork } from '../../../kernel/src/work/index.ts';
import { testDatabaseUrl } from '../../../kernel/test/learner-database.ts';
import { stableId, studioLearner } from '../../host-core/identity.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { listenForSessionEvents, prepareSessionEvents, serveSessionEvents } from '../stream.ts';
import { loadStudioTestModules } from './modules.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';

function mockSseResponse() {
  const req = new EventEmitter() as IncomingMessage;
  const emitter = new EventEmitter();
  const chunks: string[] = [];
  let ended = false;
  const res = Object.assign(emitter, {
    get writableEnded() { return ended; },
    destroyed: false,
    writableNeedDrain: false,
    writeHead() { return res; },
    flushHeaders() {},
    setTimeout() {},
    write(chunk: string) { chunks.push(chunk); return true; },
    end(chunk?: string) { if (chunk) chunks.push(chunk); ended = true; emitter.emit('close'); return res; },
    destroy() { this.destroyed = true; emitter.emit('close'); },
  }) as unknown as ServerResponse;
  return { req, res, chunks, isEnded: () => ended };
}

studioPgTest('PG18 LISTEN/NOTIFY wakes work_outbox, resumes durable job SSE via lastSeq, multiplexes includeMounts, and enforces deletionWatermark on /api/today/rules', async db => {
  await prepareSessionEvents(db);
  const stopPg = await attachPgNotificationListener(db, () => new pg.Client({ connectionString: testDatabaseUrl }));
  const stopSessionEvents = await listenForSessionEvents(db);
  const bus = getDbNotificationBus(db);

  try {
    // 1. Transactional work_outbox_ready PG NOTIFY wake
    const wakes: string[] = [];
    const unsubWake = bus.subscribe(bus.channelName(WORK_OUTBOX_CHANNEL), payload => { if (payload) wakes.push(payload); });
    const turnId = stableId('notify-turn');
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, turnId, 'activity.studyTurn', {
        sessionId: stableId('notify-sess'), caseId: 'companion', parentId: null, answer: '测试', model: 'm', baseUrl: 'http://127.0.0.1/v1',
      }, ['teaching'], { commandId: stableId('notify-cmd') });
      await tx.insert('slot_state', { learner_id: studioLearner, slot_type: 'activity.teachingFeedback', slot_key: turnId, scope_keys: '{}', changed_tick: tick });
      await requestWork(tx, tick, { slotType: 'activity.teachingFeedback', slotKey: turnId, deriver: 'test-deriver' });
    }));
    await vi.waitFor(() => expect(wakes.some(w => w.includes('"kind":"work"'))).toBe(true), { timeout: 5000 });
    unsubWake();

    // 2. Real PG18 durable job checkpoint recovery + lastSeq SSE resume
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const jobs = openDurableJobs(db, {
      learner: studioLearner,
      handlers: {
        demo: {
          lane: 'user-async',
          run: async ctx => {
            if (!ctx.checkpoint) {
              await ctx.emit('step', { n: 1 });
              await ctx.saveCheckpoint({ resumedFrom: 1 });
              await ctx.emit('step', { n: 2 });
              throw new Error('simulated_crash');
            }
            await gate;
            await ctx.emit('step', { n: 3 });
            return { ok: true, cp: ctx.checkpoint };
          },
        },
      },
    });
    const started = await jobs.start('demo', { requestId: 'pg-durable-1' });
    const crashAbort = new AbortController();
    crashAbort.abort(new Error('crash'));
    await expect(jobs.executeJob(started.id, { signal: crashAbort.signal })).rejects.toThrow();
    expect((await jobs.get(started.id))?.status).toBe('running');

    const sse = mockSseResponse();
    const streaming = jobs.streamEvents(started.id, sse.req, sse.res, 1);
    const resumeExec = jobs.executeJob(started.id);
    await new Promise(r => setTimeout(r, 30));
    release();
    await Promise.all([resumeExec, streaming]);
    const frames = parseSseText(sse.chunks.join('')).filter(f => f.event !== 'job');
    expect(frames.map(f => Number(f.id))).toEqual([2, 3, 4]);
    expect(frames.map(f => f.event)).toEqual(['step', 'step', 'done']);

    // 2b. Real PG18 >6500B spill-to-DB race followed immediately by inline events (no drop!)
    const bigBlob = '界'.repeat(2500);
    const spillJobs = openDurableJobs(db, {
      learner: studioLearner,
      handlers: {
        spill: {
          lane: 'user-async',
          run: async ctx => {
            await ctx.emit('big_chunk', { blob: bigBlob });
            await ctx.emit('small_step', { n: 2 });
            return { ok: true };
          },
        },
      },
    });
    const spillStarted = await spillJobs.start('spill', { requestId: 'pg-spill-race-1' });
    const spillSse = mockSseResponse();
    const spillStream = spillJobs.streamEvents(spillStarted.id, spillSse.req, spillSse.res, 0);
    await new Promise(r => setTimeout(r, 25));
    await Promise.all([spillJobs.executeJob(spillStarted.id), spillStream]);
    const spillFrames = parseSseText(spillSse.chunks.join('')).filter(f => f.event !== 'job');
    expect(spillFrames.map(f => Number(f.id))).toEqual([1, 2, 3]);
    expect(spillFrames.map(f => f.event)).toEqual(['big_chunk', 'small_step', 'done']);
    expect(JSON.parse(spillFrames[0]!.data)).toEqual({ blob: bigBlob });
    spillJobs.stop();
    jobs.stop();

    // 3. Unified ?includeMounts=1 session stream emits mount-permissions + complete without closing
    const sess = stableId('unified-sess'), doneTurn = stableId('unified-turn');
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, doneTurn, 'activity.studyTurn', {
        sessionId: sess, caseId: 'companion', parentId: null, answer: 'q', model: 'm', baseUrl: 'http://127.0.0.1/v1',
      }, ['teaching'], { commandId: stableId('unified-cmd') });
      await tx.insert('slot_state', { learner_id: studioLearner, slot_type: 'activity.teachingFeedback', slot_key: doneTurn, scope_keys: '{}', changed_tick: tick });
      await tx.insert('derivations', {
        learner_id: studioLearner, id: stableId('unified-deriv'), slot_type: 'activity.teachingFeedback', slot_key: doneTurn,
        deriver: 'test', scope_keys: '{}', value: JSON.stringify({ message: '完成' }),
        lifecycle: 'effective', freshness: 'current', gather_tick: tick, effective_tick: tick,
        manifest: JSON.stringify({ version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] }),
      });
      await tx.query('UPDATE slot_state SET current_id = $3, last_id = $3 WHERE learner_id = $1 AND slot_type = $2 AND slot_key = $4',
        [studioLearner, 'activity.teachingFeedback', stableId('unified-deriv'), doneTurn]);
    }));
    const unifiedSse = mockSseResponse();
    await serveSessionEvents(db, sess, false, unifiedSse.res, async () => { throw new Error('unused'); }, new Set(), { includeMounts: true });
    await vi.waitFor(() => {
      const joined = unifiedSse.chunks.join('');
      expect(joined).toContain('event: mount-permissions');
      expect(joined).toContain('event: complete');
    }, { timeout: 5000 });
    expect(unifiedSse.isEnded()).toBe(false);
    unifiedSse.res.destroy();

    // 4. Optional deletionWatermark enforcement on POST /api/today/rules (409 on stale, 200 + header when current or omitted)
    const [activity, plan] = await loadStudioTestModules('activity', 'plan');
    const organizer = openOrganizer(db, activity, plan);
    const { origin, close } = await startStudioHttp(db, { organizer });
    const api = studioJsonApi<Record<string, unknown>>(origin);
    try {
      const bare = await api('POST', '/api/today/rules', {
        requestId: 'rule-bare-0001', expectedRev: null, data: { kind: 'campaign', campaign: 'steady' },
      });
      expect(bare.status).toBe(200);

      const withWmRes = await fetch(`${origin}/api/today/rules`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: 'rule-wm-0002', deletionWatermark: '0', expectedRev: null, data: { kind: 'campaign', campaign: 'sprint' },
        }),
      });
      expect(withWmRes.status).toBe(200);
      expect(withWmRes.headers.get('x-deletion-watermark')).toBe('0');

      // Advance erasure watermark to tick > 0
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
        await tx.insert('erasure_requests', {
          learner_id: studioLearner, request_id: 'erase-today-1', root_id: 'erase-root-today', expected_rev: 1, generation: tick,
        });
      }));
      const staleWm = await api('POST', '/api/today/rules', {
        requestId: 'rule-stale-0003', deletionWatermark: '0', expectedRev: null, data: { kind: 'campaign', campaign: 'recovery' },
      });
      expect(staleWm.status).toBe(409);
      expect(staleWm.body).toMatchObject({ code: 'deletion_watermark_stale' });
    } finally {
      await close();
    }
  } finally {
    stopSessionEvents();
    stopPg();
  }
}, { timeout: 30_000 });
