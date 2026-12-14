import { describe, expect, it } from 'vitest';
import { FACULTY_WAKE_EVENT_KINDS, isFacultyWakeEventKind, isFacultyWakeHint } from './faculty-orchestrator.ts';
import {
  ACTIVITY_TURN_SAFETY_MARGIN_MS,
  createLanePreemptionController,
  lanePolicy,
  laneTurnTimeoutBudgetMs,
  PREEMPTED_REASON,
  TEMPORAL_LANES,
} from './lanes.ts';

describe('temporal 3-lane policies and event-driven wake', () => {
  it('preempts bg-staff-speculative in <50ms when interactive-fast begins', () => {
    const ctrl = createLanePreemptionController();
    const bg = ctrl.registerPreemptible();
    expect(bg.signal.aborted).toBe(false);

    const start = performance.now();
    const release = ctrl.beginInteractive();
    const elapsedMs = performance.now() - start;

    expect(bg.signal.aborted).toBe(true);
    expect((bg.signal.reason as Error)?.message).toBe(PREEMPTED_REASON);
    expect(elapsedMs).toBeLessThan(50);
    expect(ctrl.isInteractiveActive()).toBe(true);

    // New speculative registration while interactive is active aborts immediately
    const bg2 = ctrl.registerPreemptible();
    expect(bg2.signal.aborted).toBe(true);
    bg.dispose();
    bg2.dispose();

    release();
    expect(ctrl.isInteractiveActive()).toBe(false);
  });

  it('keeps turn timeout budgets strictly below startToCloseTimeout - 60_000 and rejects arbitrary wake eventKind', () => {
    expect(ACTIVITY_TURN_SAFETY_MARGIN_MS).toBe(60_000);
    for (const lane of TEMPORAL_LANES) {
      const policy = lanePolicy(lane);
      expect(policy.turnTimeoutBudgetMs).toBeLessThan(policy.startToCloseTimeoutMs - ACTIVITY_TURN_SAFETY_MARGIN_MS);
      expect(laneTurnTimeoutBudgetMs(lane, policy.startToCloseTimeoutMs)).toBeLessThan(
        policy.startToCloseTimeoutMs - ACTIVITY_TURN_SAFETY_MARGIN_MS,
      );
      expect(laneTurnTimeoutBudgetMs(lane, 120_000)).toBe(120_000);
    }

    for (const kind of FACULTY_WAKE_EVENT_KINDS) {
      expect(isFacultyWakeEventKind(kind)).toBe(true);
      expect(isFacultyWakeHint({ beat: 'fast', eventKind: kind, source: 'event' })).toBe(true);
    }
    expect(isFacultyWakeHint({ beat: 'fast', eventKind: 'free-text learner secret' })).toBe(false);
    expect(isFacultyWakeHint({ beat: 'fast', source: 'bogus' })).toBe(false);
    expect(isFacultyWakeHint({ beat: 'fast', extra: 'leak' })).toBe(false);
  });
});
