import { describe, expect, it } from 'vitest';
import { evaluateWakeThrottle, WAKE_DEBOUNCE_MS, WAKE_MIN_INTERVAL_MS } from '../faculty-wake.ts';
import {
  advanceOrchestratorSession, appendEventDelta, applySessionUpdates, CONTEXT_ROTATE_RATIO,
  createInitialOrchestratorSession, evaluateSessionRotation, formatSessionWorkingPrompt, IDLE_ROTATE_TTL_MS,
  MAX_RECENT_ROTATIONS, MAX_SESSION_AGE_MS, MAX_SESSION_WAKES, projectOrchestratorSessionView, rotateOrResetSession,
  type OrchestratorSessionRecord, type SessionEvaluationContext,
} from '../orchestrator-session.ts';

const T0 = Date.UTC(2026, 11, 22, 9, 0, 0);
const env = (o: Partial<SessionEvaluationContext> = {}): SessionEvaluationContext => ({
  nowMs: T0, authChangedTick: 5, carePaused: false, providerKey: 'openai:gpt-5',
  goalDigest: 'g1', directiveDigest: 'd1', contextWindowLimit: 10_000, ...o,
});

describe('orchestrator-session lease rotation & hard reset', () => {
  it('enforces 4 normal rotations and 4 hard resets with zero carryover', async () => {
    const s0 = createInitialOrchestratorSession(env(), '{"goals":1}');
    const s = applySessionUpdates(appendEventDelta(s0, { atMs: T0 + 1_000, kind: 'tick', summary: 's1' }), {
      addHypotheses: [{ id: 'h1', text: '敏感观察假设', verifyBy: 'quiz' }],
      openThreads: ['秘密线索'], doNotRepeat: ['旧失败路径'],
    });
    expect(evaluateSessionRotation(s, env({ nowMs: T0 + 2_000 }))).toEqual({ rotate: false });
    const normal: readonly [OrchestratorSessionRecord, SessionEvaluationContext, string][] = [
      [{ ...s, wakeCount: MAX_SESSION_WAKES }, env(), 'wake_cap'],
      [s, env({ nowMs: T0 + MAX_SESSION_AGE_MS }), 'age_expired'],
      [s, env({ nowMs: s.lastWakeAtMs + IDLE_ROTATE_TTL_MS }), 'idle_expired'],
      [{ ...s, estimatedTokens: Math.floor(10_000 * CONTEXT_ROTATE_RATIO) }, env(), 'context_ceiling'],
    ];
    for (const [rec, ctx, reason] of normal) {
      expect(evaluateSessionRotation(rec, ctx)).toEqual({ rotate: true, reason, hardReset: false });
    }
    const hard: readonly [SessionEvaluationContext, string][] = [
      [env({ authChangedTick: 6 }), 'auth_changed'], [env({ carePaused: true }), 'care_pause'],
      [env({ goalDigest: 'g2' }), 'goal_or_directive_changed'],
      [env({ directiveDigest: 'd2' }), 'goal_or_directive_changed'],
      [env({ providerKey: 'anthropic:claude' }), 'model_changed'],
    ];
    for (const [ctx, reason] of hard) {
      const dec = evaluateSessionRotation({ ...s, wakeCount: MAX_SESSION_WAKES }, ctx);
      expect(dec).toEqual({ rotate: true, reason, hardReset: true });
      if (!dec.rotate) continue;
      const wiped = await rotateOrResetSession(s, dec, ctx, '{"goals":2}');
      expect([wiped.generation, wiped.handoffBrief, wiped.eventDeltas, wiped.status]).toEqual([
        2, undefined, [], reason === 'care_pause' ? 'paused' : 'active',
      ]);
      expect(wiped.immutablePrefix).not.toContain('敏感观察假设');
    }
  });

  it('auto-GCs hypotheses after 2 gens, preserves append-only prefix/deltas, and redacts paused views', async () => {
    const init = createInitialOrchestratorSession(env(), 'base-v1');
    const d1 = appendEventDelta(init, { atMs: T0 + 1_000, kind: 'workbook.attempt', summary: '第一轮错题' });
    const d2 = appendEventDelta(d1, { atMs: T0 + 2_000, kind: 'classroom.updated', summary: '第二轮结课' });
    expect([d2.immutablePrefix, d2.eventDeltas[0]]).toEqual([init.immutablePrefix, d1.eventDeltas[0]]);
    expect(formatSessionWorkingPrompt(d2)).toContain('<event-delta at=');

    const withH = applySessionUpdates(d2, { addHypotheses: [{ id: 'h-old', text: '一代假设', verifyBy: 'c' }] });
    const g2 = await rotateOrResetSession(
      withH, { rotate: true, reason: 'wake_cap', hardReset: false }, env({ nowMs: T0 + 60_000 }), 'base-v2',
      async (_prev, nextGen) => ({
        activeHypotheses: [
          { id: 'h-old', text: '一代假设', bornGen: 1, verifyBy: 'c' },
          { id: 'h-new', text: '二代假设', bornGen: nextGen, verifyBy: 'c2' },
        ],
        openThreads: ['t1', 't2', 't3', 't4', 't5'],
        doNotRepeat: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'],
      }),
    );
    expect([
      g2.handoffBrief?.activeHypotheses.map(h => h.id),
      g2.handoffBrief?.openThreads.length, g2.handoffBrief?.doNotRepeat.length,
    ]).toEqual([['h-old', 'h-new'], 4, 6]);

    let cur: OrchestratorSessionRecord = await rotateOrResetSession(
      g2, { rotate: true, reason: 'age_expired', hardReset: false }, env({ nowMs: T0 + MAX_SESSION_AGE_MS }), 'b3',
    );
    expect(cur.handoffBrief?.activeHypotheses.map(h => h.id)).toEqual(['h-new']);
    for (let i = 0; i < 10; i++) {
      cur = await rotateOrResetSession(
        cur, { rotate: true, reason: 'idle_expired', hardReset: false }, env({ nowMs: T0 + (i + 1) * 1000 }), 'b',
      );
    }
    expect(cur.recentRotations).toHaveLength(MAX_RECENT_ROTATIONS);

    const view = projectOrchestratorSessionView(g2, { nowMs: T0 + 60_000, carePaused: false, authChangedTick: 5 });
    const paused = projectOrchestratorSessionView(g2, { nowMs: T0 + 60_000, carePaused: true, authChangedTick: 5 });
    const revoked = projectOrchestratorSessionView(g2, { nowMs: T0 + 60_000, carePaused: false, authChangedTick: 9 });
    expect([
      view.activeHypotheses.find(h => h.id === 'h-old')?.remainingGens,
      paused.status, paused.activeHypotheses, paused.openThreads, revoked.status, revoked.activeHypotheses,
    ]).toEqual([1, 'paused', [], [], 'paused', []]);

    const { handoffBrief: _dropped, ...pausedBase } = g2;
    const resumed = await advanceOrchestratorSession({
      existing: { ...pausedBase, status: 'paused', eventDeltas: [], immutablePrefix: '' },
      env: env({ nowMs: T0 + 120_000 }), baselineSnapshot: 'resumed',
      delta: { atMs: T0 + 120_000, kind: 'directive.changed', summary: 'resume' },
    });
    expect([resumed.session.status, resumed.session.wakeCount, resumed.session.handoffBrief]).toEqual([
      'active', 1, undefined,
    ]);
  });

  it('throttles burst wakes with debounce, min interval, carePause, and foreground preemption', () => {
    const base = { carePaused: false, foregroundActive: false, lastEnqueuedAtMs: T0 };
    const cases = [
      [{ nowMs: T0, carePaused: true, foregroundActive: false }, { allow: false, reason: 'care_paused' }],
      [{ nowMs: T0, carePaused: false, foregroundActive: true }, { allow: false, reason: 'foreground_preempted' }],
      [{ ...base, nowMs: T0 + WAKE_DEBOUNCE_MS - 1 }, { allow: false, reason: 'debounced' }],
      [{ ...base, nowMs: T0 + WAKE_DEBOUNCE_MS, lastDispatchedAtMs: T0 }, { allow: false, reason: 'throttled' }],
      [{ ...base, nowMs: T0 + WAKE_DEBOUNCE_MS, lastDispatchedAtMs: T0, urgent: true }, { allow: true }],
      [{ ...base, nowMs: T0 + WAKE_MIN_INTERVAL_MS, lastDispatchedAtMs: T0 }, { allow: true }],
    ] as const;
    for (const [input, expected] of cases) expect(evaluateWakeThrottle(input)).toMatchObject(expected);
  });
});
