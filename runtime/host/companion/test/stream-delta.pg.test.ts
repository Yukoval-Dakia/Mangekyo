import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import pg from 'pg';
import { expect, vi } from 'vitest';
import { factId } from '@mangekyo/kernel/host-api';
import { testDatabaseUrl } from '../../../../kernel/test/learner-database.ts';
import { requestWork } from '../../../../kernel/src/work/index.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { listenForSessionEvents, prepareSessionEvents, publishSessionActivity, publishSessionDelta, publishTurnProgress, serveSessionEvents } from '../stream.ts';
import { seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';

studioPgTest('publishes transient PostgreSQL deltas to authorized SSE streams', async db => {
  await prepareSessionEvents(db);
  const session = stableId('stream-session'), turn = stableId('stream-turn'), frames: string[] = [];
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, turn, 'activity.studyTurn', { sessionId: session, caseId: 'companion', parentId: null, answer: '问题', model: 'm-test', baseUrl: 'http://127.0.0.1/v1' }, ['teaching'], { commandId: stableId('cmd') })));
  const response = Object.assign(new EventEmitter(), {
    destroyed: false, writableNeedDrain: false, writeHead() {}, flushHeaders() {},
    write(frame: string) { frames.push(frame); return true; }, destroy() { this.destroyed = true; },
  }) as unknown as ServerResponse;
  const counts = async () => Object.values((await db.query<{ facts: number; fact_revs: number; derivations: number; effects: number }>(
    `SELECT (SELECT count(*) FROM facts), (SELECT count(*) FROM fact_revs), (SELECT count(*) FROM derivations), (SELECT count(*) FROM effects)`)).rows[0]!);
  const stop = await listenForSessionEvents(db, () => new pg.Client({ connectionString: testDatabaseUrl }));
  try {
    await serveSessionEvents(db, session, false, response, async () => { throw new Error('unused'); });
    await vi.waitFor(() => expect(frames.at(-1)).toContain('event: progress'), { timeout: 5000 });
    const before = await counts();
    expect(await publishSessionDelta(db, session, turn, 1, '你好')).toBe(2);
    expect(await publishSessionDelta(db, session, turn, 2, '世界')).toBe(3);
    const eventsOf = (kind: string) => frames.filter(f => f.includes(`event: ${kind}`)).map(f => JSON.parse(f.split('\ndata: ')[1]!));
    await vi.waitFor(() => expect(eventsOf('delta')).toHaveLength(2));
    expect(eventsOf('delta')).toEqual([{ turnId: turn, seq: 1, delta: '你好' }, { turnId: turn, seq: 2, delta: '世界' }]);
    expect(await counts()).toEqual(before);
    expect(await publishSessionDelta(db, session, turn, 3, 'x'.repeat(6000))).toBe(9);
    await vi.waitFor(() => expect(eventsOf('delta')).toHaveLength(8));
    await publishSessionActivity(db, session, turn, { kind: 'thinking', delta: '思考步骤' });
    await publishSessionActivity(db, session, turn, { kind: 'tool', step: { id: '0:c1', name: 'mount_artifact', label: '生成交互图解组件', status: 'running' } });
    await vi.waitFor(() => expect(eventsOf('activity')).toHaveLength(2));
    expect(eventsOf('activity')).toEqual([{ turnId: turn, kind: 'thinking', delta: '思考步骤' }, { turnId: turn, kind: 'tool', step: { id: '0:c1', name: 'mount_artifact', label: '生成交互图解组件', status: 'running' } }]);
    expect(await counts()).toEqual(before);
  } finally {
    await stop();
  }
}, { timeout: 30_000 });

studioPgTest('scopes stream progress writes and preserves the revision on duplicate progress', async db => {
  await prepareSessionEvents(db);
  const turn = stableId('progress-turn');
  const { work, tick } = await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await tx.insert('facts', { learner_id: studioLearner, id: turn, type: 'activity.studyTurn', current_rev: 1, access_epoch: 0, purpose: ['teaching'], sticky: false, created_tick: tick, changed_tick: tick });
    const slotType = 'activity.teachingFeedback';
    await tx.insert('slot_state', { learner_id: studioLearner, slot_type: slotType, slot_key: turn, scope_keys: '{}', changed_tick: tick });
    return { work: await requestWork(tx, tick, { slotType, slotKey: turn, deriver: 'test' }), tick };
  }));
  const read = async () => (await db.query<{ learner_id: string; phase: string; message: string; revision: number }>(
    'SELECT learner_id, phase, message, revision FROM studio_turn_stream WHERE turn_id=$1', [turn])).rows;
  const validate = vi.fn(async () => ({ version: 1 as const, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [] }));
  await publishTurnProgress(db, { ...work, learner: stableId('other-learner') }, turn, turn, { phase: 'thinking' }, validate);
  expect(validate).not.toHaveBeenCalled();
  expect(await read()).toEqual([]);
  const thinking = () => publishTurnProgress(db, work, turn, turn, { phase: 'thinking' }, validate);
  await Promise.all([thinking(), thinking()]);
  expect(await read()).toEqual([{ learner_id: studioLearner, phase: 'thinking', message: '', revision: 1 }]);
  const replying = () => publishTurnProgress(db, work, turn, turn, { phase: 'replying', message: '收到' }, validate);
  await replying(); await replying();
  expect(await read()).toEqual([{ learner_id: studioLearner, phase: 'replying', message: '收到', revision: 2 }]);
  const updatedManifest = async () => ({
    version: 1 as const, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
    inputs: [{ kind: 'fact' as const, id: factId(turn), rev: 1, accessEpoch: tick, mode: 'following' as const }],
  });
  await publishTurnProgress(db, work, turn, turn, { phase: 'replying', message: '收到' }, updatedManifest, { force: true });
  const forced = (await db.query<{ revision: number; manifest: { inputs: unknown[] } }>(
    'SELECT revision, manifest FROM studio_turn_stream WHERE turn_id=$1', [turn],
  )).rows[0];
  expect(forced?.revision).toBe(3);
  expect(forced?.manifest.inputs).toHaveLength(1);
});
