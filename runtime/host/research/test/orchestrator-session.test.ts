import { describe, expect, it, vi } from 'vitest';
import { factId, listWorkRows, newUlid, readWork, type FactId, type Revision } from '@mangekyo/kernel/host-api';
import { classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { memoryAssertionType } from '@mangekyo/module-companion/views/memory-assertion';
import { standingDirectiveType } from '@mangekyo/module-companion/views/standing-directive';
import { createLanePreemptionController } from '@mangekyo/temporal';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { seedMemoryHold, seedStudioFacts } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { openFacultyOrchestrator } from '../faculty-orchestrator.ts';
import * as wake from '../faculty-wake.ts';
import * as sess from '../orchestrator-session.ts';
import { openResearch } from '../research.ts';
import { openThinBrainOrchestrator } from '../thin-brain-orchestrator.ts';
import { RESEARCH_PURPOSE } from '../worker-primitives.ts';

const T0 = Date.UTC(2026, 11, 22, 9, 0, 0);
const env = (o: Partial<sess.SessionEvaluationContext> = {}): sess.SessionEvaluationContext => ({
  nowMs: T0, authChangedTick: 5, carePaused: false, providerKey: 'openai:gpt-5', goalDigest: 'g1',
  directiveDigest: 'd1', contextWindowLimit: 10_000, ...o });

describe('orchestrator-session lease rotation & hard reset', () => {
  it('enforces rotations, hard resets, GC, redaction, XML escaping & fail-closed parsing', async () => {
    const s0 = sess.createInitialOrchestratorSession(env(), '{"goals":1}');
    const s = sess.applySessionUpdates(sess.appendEventDelta(s0, { atMs: T0 + 1_000, kind: 'tick', summary: 's1' }),
      { addHypotheses: [{ id: 'h1', text: '敏感观察假设', verifyBy: 'quiz' }],
        openThreads: ['秘密线索'], doNotRepeat: ['旧失败路径'] });
    expect(sess.evaluateSessionRotation(s, env({ nowMs: T0 + 2_000 }))).toEqual({ rotate: false });
    const cap = { ...s, wakeCount: sess.MAX_SESSION_WAKES };
    const cases: readonly [sess.OrchestratorSessionRecord, sess.SessionEvaluationContext, string, boolean][] = [
      [cap, env(), 'wake_cap', false], [s, env({ nowMs: T0 + sess.MAX_SESSION_AGE_MS }), 'age_expired', false],
      [s, env({ nowMs: s.lastWakeAtMs + sess.IDLE_ROTATE_TTL_MS }), 'idle_expired', false],
      [{ ...s, estimatedTokens: Math.floor(10_000 * sess.CONTEXT_ROTATE_RATIO) }, env(), 'context_ceiling', false],
      [cap, env({ authChangedTick: 6 }), 'auth_changed', true], [cap, env({ carePaused: true }), 'care_pause', true],
      [cap, env({ goalDigest: 'g2' }), 'goal_or_directive_changed', true],
      [cap, env({ directiveDigest: 'd2' }), 'goal_or_directive_changed', true],
      [cap, env({ providerKey: 'anthropic:claude' }), 'model_changed', true],
    ];
    for (const [rec, ctx, reason, hardReset] of cases) {
      const dec = sess.evaluateSessionRotation(rec, ctx);
      expect(dec).toEqual({ rotate: true, reason, hardReset });
      if (!hardReset || !dec.rotate) continue;
      const wiped = await sess.rotateOrResetSession(s, dec, ctx, '{"goals":2}');
      const state = [wiped.generation, wiped.handoffBrief, wiped.eventDeltas, wiped.status,
        wiped.immutablePrefix.includes('敏感观察假设')];
      expect(state).toEqual([2, undefined, [], reason === 'care_pause' ? 'paused' : 'active', false]);
    }

    const d1 = sess.appendEventDelta(s0, { atMs: T0 + 1_000, kind: 'workbook.attempt', summary: '第一轮错题' });
    const d2 = sess.appendEventDelta(d1, { atMs: T0 + 2_000, kind: 'classroom.updated', summary: '第二轮结课' });
    expect([d2.immutablePrefix, d2.eventDeltas[0], sess.formatSessionWorkingPrompt(d2).includes('<event-delta at=')])
      .toEqual([s0.immutablePrefix, d1.eventDeltas[0], true]);
    const g2 = await sess.rotateOrResetSession(
      sess.applySessionUpdates(d2, { addHypotheses: [{ id: 'h-old', text: '一代假设', verifyBy: 'c' }] }),
      { rotate: true, reason: 'wake_cap', hardReset: false }, env({ nowMs: T0 + 60_000 }), 'base-v2',
      async (_p, n) => ({
        activeHypotheses: [{ id: 'h-old', text: '一代', bornGen: 1, verifyBy: 'c' },
          { id: 'h-new', text: '二代', bornGen: n, verifyBy: 'c' }],
        openThreads: ['t1', 't2', 't3', 't4', 't5'], doNotRepeat: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'],
      }),
    );
    expect([g2.handoffBrief?.activeHypotheses.map(h => h.id), g2.handoffBrief?.openThreads.length,
      g2.handoffBrief?.doNotRepeat.length]).toEqual([['h-old', 'h-new'], 4, 6]);
    let cur = await sess.rotateOrResetSession(g2, { rotate: true, reason: 'age_expired', hardReset: false },
      env({ nowMs: T0 + sess.MAX_SESSION_AGE_MS }), 'b3');
    expect(cur.handoffBrief?.activeHypotheses.map(h => h.id)).toEqual(['h-new']);
    for (let i = 0; i < 10; i++) cur = await sess.rotateOrResetSession(cur, { rotate: true, reason: 'idle_expired',
      hardReset: false }, env({ nowMs: T0 + (i + 1) * 1000 }), 'b');
    expect(cur.recentRotations).toHaveLength(sess.MAX_RECENT_ROTATIONS);

    const proj = (carePaused: boolean, authChangedTick: number) =>
      sess.projectOrchestratorSessionView(g2, { nowMs: T0 + 60_000, carePaused, authChangedTick });
    const [view, paused, revoked] = [proj(false, 5), proj(true, 5), proj(false, 9)];
    expect([view.activeHypotheses.find(h => h.id === 'h-old')?.remainingGens, paused.status, paused.activeHypotheses,
      paused.openThreads, revoked.status, revoked.activeHypotheses]).toEqual([1, 'paused', [], [], 'paused', []]);
    const { handoffBrief: _drop, ...pausedBase } = g2;
    const resumed = await sess.advanceOrchestratorSession({
      existing: { ...pausedBase, status: 'paused', eventDeltas: [], immutablePrefix: '' },
      env: env({ nowMs: T0 + 120_000 }), baselineSnapshot: 'resumed',
      delta: { atMs: T0 + 120_000, kind: 'directive.changed', summary: 'resume' } });
    expect([resumed.session.status, resumed.session.wakeCount, resumed.session.handoffBrief])
      .toEqual(['active', 1, undefined]);

    const xml = sess.buildImmutablePrefix({ generation: 1, baselineSnapshot: 'a<b&"c>',
      handoffBrief: { activeHypotheses: [], openThreads: ['</handoff-brief><x>'], doNotRepeat: [] } });
    const tag = sess.formatEventDeltaTag({ atMs: T0, kind: 'e"x><y', summary: '</event-delta><x>&' });
    expect([xml.includes('&lt;b&amp;&quot;c&gt;'), xml.includes('&lt;/handoff-brief&gt;&lt;x&gt;'), tag]).toEqual([
      true, true, `<event-delta at="${T0}" kind="e&quot;x&gt;&lt;y">&lt;/event-delta&gt;&lt;x&gt;&amp;</event-delta>`,
    ]);
    for (const bad of [null, { ...s0, generation: 0 }, { ...s0, sessionId: ' ' }, { ...s0, status: 'bad' },
      { ...s0, wakeCount: Number.NaN }, { ...s0, eventDeltas: 'bad' }, { ...s0, recentRotations: null }])
      expect(sess.normalizeOrchestratorSessionRecord(bad)).toBeUndefined();
    const cleaned = sess.normalizeOrchestratorSessionRecord({ ...s0,
      eventDeltas: [{ atMs: T0, kind: 'k', summary: 'ok' }, { atMs: -1, kind: 'x', summary: 'y' }, null],
      handoffBrief: { activeHypotheses: 'bad', openThreads: [1, 'ok-t'], doNotRepeat: null } })!;
    expect([cleaned.eventDeltas.length, cleaned.handoffBrief])
      .toEqual([1, { activeHypotheses: [], openThreads: ['ok-t'], doNotRepeat: [] }]);
  });

  it('S1/S2/C2/C4: throttle, fail-closed wakes, coalesced relay, drift & pause', { timeout: 25_000 }, async () => {
    const base = { carePaused: false, foregroundActive: false, lastEnqueuedAtMs: T0 };
    for (const [input, expected] of [
      [{ nowMs: T0, carePaused: true, foregroundActive: false }, { allow: false, reason: 'care_paused' }],
      [{ nowMs: T0, carePaused: false, foregroundActive: true }, { allow: false, reason: 'foreground_preempted' }],
      [{ ...base, nowMs: T0 + wake.WAKE_DEBOUNCE_MS - 1 }, { allow: false, reason: 'debounced' }],
      [{ ...base, nowMs: T0 + wake.WAKE_DEBOUNCE_MS, lastDispatchedAtMs: T0 }, { allow: false, reason: 'throttled' }],
      [{ ...base, nowMs: T0 + wake.WAKE_DEBOUNCE_MS, lastDispatchedAtMs: T0, urgent: true }, { allow: true }],
      [{ ...base, nowMs: T0 + wake.WAKE_MIN_INTERVAL_MS, lastDispatchedAtMs: T0 }, { allow: true }],
    ] as const) expect(wake.evaluateWakeThrottle(input)).toMatchObject(expected);

    await withLearnerDatabase(studioLearner, async db => {
      const [activity, companion] = await loadStudioTestModules('activity', 'companion');
      const host = studioHost(db);
      await openResearch(db, activity, companion).configure({ requestId: 'os-enable', revision: 0, enabled: true });
      const P = [RESEARCH_PURPOSE];
      const id = (k: string) => factId(stableId('os', k));
      const directiveId = factId(newUlid());
      const room = (t: string, x = {}) => ({ topic: t, minutes: 15, status: 'active', steps: [], plans: [],
        sessionId: id(`${t}s`), lastTurnId: id(`${t}t`), ...x });
      await seedStudioFacts(db, [
        [id('bm'), memoryAssertionType, { text: '坏记忆不泄露', links: 'bad' }, P],
        [id('or'), classroomType, room('线代'), P],
        [id('later'), classroomType, room('几何'), P],
        [id('rm'), classroomType, room('微积分', { currentObject: { kind: 'material', id: id('ho'), rev: 1 } }), P],
        [directiveId, standingDirectiveType, { text: '盯防', status: 'active', match: { kind: 'any_delta' } }, P],
        [id('gl'), 'plan.goal', { text: '期中冲刺', status: 'active' }, ['storage']],
      ]);
      await seedMemoryHold(db, stableId('os', 'hold'), id('ho'));

      const ev = (kind: string, k: string) => host.snapshot(tx => wake.readFacultyWakeEvent(tx, kind, id(k)));
      expect([await ev(wake.facultyEvents.memory, 'bm'), await ev(wake.facultyEvents.classroom, 'rm')])
        .toEqual([undefined, undefined]);

      let nowMs = T0;
      const preemption = createLanePreemptionController();
      const endFg = preemption.beginInteractive();
      const hook = wake.createFacultyWakeHook({ preemption, now: () => nowMs });
      const fire = (fid: FactId, factType: string) => host.lockedTx(tx => tx.withLearnerWrite(tick =>
        hook(tx, tick, [{ kind: 'create', factType, ref: { learner: studioLearner, id: fid, rev: 1 as Revision } }])));
      const throttle = () => host.snapshot(wake.readWakeThrottleRecord);
      const ready = () => host.snapshot(tx =>
        listWorkRows(tx, { states: ['ready'], slotTypes: [wake.facultyWakeSlot] }));
      await fire(directiveId, standingDirectiveType);
      const work = (await ready()).find(r => r.slotKey === `coalesced:directive.changed:${directiveId}`)!;
      const ref = { learner: studioLearner, workId: work.id, generation: String(work.generation) };
      const sig = vi.fn(async () => ({}));
      const fac = openFacultyOrchestrator({ db, modules: [companion], preemption, now: () => nowMs });
      const client = { workflow: { signalWithStart: sig } } as never;
      const relay = (slotKey: string, r: typeof ref, x: string) =>
        fac.relayWake(client, 'q', { slotType: wake.facultyWakeSlot, slotKey }, r, x);
      expect([Boolean(work), (await throttle())?.lastDispatchedAtMs,
        await relay(work.slotKey, ref, work.executionRef!).then(() => 'ok',
          (e: { responseCode?: string }) => e.responseCode),
        await readWork(db, ref) !== null]).toEqual([true, undefined, 'yielded_to_foreground', true]);
      endFg(); nowMs += wake.WAKE_DEBOUNCE_MS;
      expect([await relay(work.slotKey, ref, work.executionRef!), await readWork(db, ref), sig.mock.calls.length,
        (await throttle())?.lastDispatchedAtMs]).toEqual([true, null, 1, nowMs]);
      await fire(directiveId, standingDirectiveType);
      nowMs += 1_000;
      await fire(id('or'), classroomType);
      await fire(id('later'), classroomType);
      const later = (await ready()).find(r => r.slotKey.endsWith(id('later')))!;
      await seedMemoryHold(db, stableId('os', 'lateHold'), id('later'));
      const laterRef = { ...ref, workId: later.id, generation: String(later.generation) };
      await relay(later.slotKey, laterRef, later.executionRef!);
      expect(sig).toHaveBeenCalledTimes(1);
      const classKey = `coalesced:classroom.updated:${id('or')}`;
      const cw = (await ready()).find(r => r.slotKey === classKey)!;
      const cref = { learner: studioLearner, workId: cw.id, generation: String(cw.generation) };
      expect([Boolean(cw), (await throttle())?.lastDispatchedAtMs]).toEqual([true, nowMs - 1_000]);
      await expect(relay(classKey, cref, cw.executionRef!)).rejects.toMatchObject({ responseCode: 'wake_throttled' });
      nowMs += wake.WAKE_MIN_INTERVAL_MS;
      expect(await relay(classKey, cref, cw.executionRef!)).toBe(true);
      expect([sig.mock.calls.length, (await throttle())?.lastDispatchedAtMs]).toEqual([2, nowMs]);

      const care = openCarePause(db, companion);
      let phase: 'init' | 'drift' | 'pause' = 'init';
      const orch = openThinBrainOrchestrator({
        db, parentBudgetMicros: 500, now: () => nowMs,
        workerExecutor: async () => ({ summary: 'ok', verdict: 'supported', findings: [] }),
        decide: async () => {
          if (phase === 'drift') {
            await seedMemoryHold(db, stableId('os', 'hg'), id('gl'));
            await db.tx({ learner: studioLearner }, tx =>
              tx.query('UPDATE learners SET auth_changed_tick=auth_changed_tick+1 WHERE id=$1', [studioLearner]));
            return { sessionUpdates: { addHypotheses: [{ id: 'stale', text: '脏假设', verifyBy: 'v' }] } };
          }
          if (phase === 'pause') {
            await care.pause('rest', nowMs); return { sessionUpdates: { openThreads: ['脏线索'] } }; }
          return { sessionUpdates: { addHypotheses: [{ id: 'h1', text: '初始假设', verifyBy: 'v' }] } };
        },
      });
      const step = (next: typeof phase) => (phase = next, nowMs += 5_000, orch.runTick({ tickId: newUlid() }));
      await step('init'); const g1 = (await orch.readOrchestratorSession())!;
      const dr = await step('drift');
      const g2 = (await orch.readOrchestratorSession())!;
      expect([dr.status, dr.sessionGeneration, dr.sessionRotatedReason, dr.sessionHardReset, g2.handoffBrief,
        g2.goalDigest !== g1.goalDigest, g2.immutablePrefix.includes(g2.goalDigest)])
        .toEqual(['yielded', 2, 'auth_changed', true, undefined, true, true]);
      await step('init'); const po = await step('pause');
      expect([po.status, po.reason, sess.isCleanPausedSession((await orch.readOrchestratorSession())!)])
        .toEqual(['blocked', 'care_paused', true]);
      orch.dispose();
    }, { postgres: Boolean(testDatabaseUrl) });
  });
});
