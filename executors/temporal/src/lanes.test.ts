import { describe, expect, it } from 'vitest';
import {
  createLanePreemptionController,
  isTemporalLane,
  lanePolicy,
  laneTaskQueue,
  PREEMPTED_REASON,
  routeSlotToLane,
  TEMPORAL_LANE_POLICIES,
  TEMPORAL_LANES,
} from './lanes.ts';
import { createWakeSignal, DEFAULT_SAFETY_SWEEP_MS } from './worker-loop.ts';

describe('temporal 3-lane policies and event-driven wake', () => {
  it('defines the 3 canonical lanes with hyphenated queues and 15s user-async heartbeat', () => {
    expect(TEMPORAL_LANES).toEqual(['interactive-fast', 'user-async', 'bg-staff-speculative']);
    expect(isTemporalLane('user-async')).toBe(true);
    expect(isTemporalLane('lane:user-async')).toBe(false);

    expect(lanePolicy('interactive-fast')).toMatchObject({
      logicalName: 'lane:interactive-fast',
      heartbeatTimeout: '10 seconds',
      preemptible: false,
    });
    expect(lanePolicy('user-async')).toMatchObject({
      logicalName: 'lane:user-async',
      heartbeatTimeout: '15 seconds',
      checkpointResume: true,
    });
    expect(TEMPORAL_LANE_POLICIES['bg-staff-speculative']).toMatchObject({
      logicalName: 'lane:bg-staff-speculative',
      preemptible: true,
      checkpointResume: true,
    });

    for (const lane of TEMPORAL_LANES) {
      const queue = laneTaskQueue('mangekyo-studio-01j00000000000000000000000', lane);
      expect(queue).toMatch(/^[A-Za-z0-9_.-]{1,128}$/);
      expect(queue).not.toContain(':');
    }

    expect(routeSlotToLane('activity.teachingFeedback')).toBe('interactive-fast');
    expect(routeSlotToLane('onboarding')).toBe('user-async');
    expect(routeSlotToLane('research_maintenance')).toBe('bg-staff-speculative');
  });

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

  it('wakes worker-loop immediately on notification without 500ms polling', async () => {
    expect(DEFAULT_SAFETY_SWEEP_MS).toBeGreaterThanOrEqual(30_000);
    const wake = createWakeSignal();
    const controller = new AbortController();

    const start = performance.now();
    const waiting = wake.wait(DEFAULT_SAFETY_SWEEP_MS, controller.signal);
    setTimeout(() => wake.notify(), 10);
    const outcome = await waiting;
    const elapsedMs = performance.now() - start;

    expect(outcome).toBe('woken');
    expect(elapsedMs).toBeLessThan(200);
  });
});
