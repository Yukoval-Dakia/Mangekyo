import { describe, expect, it } from 'vitest';
import { FACULTY_WAKE_EVENT_KINDS, isFacultyWakeEventKind, isFacultyWakeHint } from './faculty-orchestrator.ts';
import {
  ACTIVITY_TURN_SAFETY_MARGIN_MS, createLanePreemptionController, lanePolicy, laneTurnTimeoutBudgetMs,
  PREEMPTED_REASON, TEMPORAL_LANES,
} from './lanes.ts';

describe('temporal 3-lane policies and event-driven wake', () => {
  it('preempts bg-staff-speculative in <50ms when interactive-fast begins', () => {
    const ctrl = createLanePreemptionController(), bg = ctrl.registerPreemptible();
    expect(bg.signal.aborted).toBe(false);
    const start = performance.now(), release = ctrl.beginInteractive(), elapsedMs = performance.now() - start;
    expect([bg.signal.aborted, (bg.signal.reason as Error)?.message, ctrl.isInteractiveActive()])
      .toEqual([true, PREEMPTED_REASON, true]);
    expect(elapsedMs).toBeLessThan(50);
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
      const policy = lanePolicy(lane), ceiling = policy.startToCloseTimeoutMs - ACTIVITY_TURN_SAFETY_MARGIN_MS;
      expect(policy.turnTimeoutBudgetMs).toBeLessThan(ceiling);
      expect(laneTurnTimeoutBudgetMs(lane, policy.startToCloseTimeoutMs)).toBeLessThan(ceiling);
      expect(laneTurnTimeoutBudgetMs(lane, 120_000)).toBe(120_000);
    }
    for (const kind of FACULTY_WAKE_EVENT_KINDS) {
      expect([isFacultyWakeEventKind(kind), isFacultyWakeHint({ beat: 'fast', eventKind: kind, source: 'event' })])
        .toEqual([true, true]);
    }
    for (const bad of [
      { beat: 'fast', eventKind: 'free-text learner secret' }, { beat: 'fast', source: 'bogus' },
      { beat: 'fast', extra: 'leak' },
    ]) expect(isFacultyWakeHint(bad)).toBe(false);
  });
});
