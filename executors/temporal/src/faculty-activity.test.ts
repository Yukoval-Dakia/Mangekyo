import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';

const activityMock = vi.hoisted(() => ({
  heartbeat: vi.fn(),
  aborted: false,
}));

vi.mock('@temporalio/activity', () => ({
  heartbeat: activityMock.heartbeat,
  cancellationSignal: () => {
    const controller = new AbortController();
    if (activityMock.aborted) controller.abort();
    return controller.signal;
  },
}));

import { runWithActivityHeartbeat, withActivityProgressPulse } from './activity-heartbeat.ts';
import { createFacultyActivity } from './faculty-activity.ts';
import { planFacultyCruiseStep, type FacultyPendingWake } from './faculty-orchestrator.ts';

const ORCH_REF = '11111111-1111-4111-8111-111111111111';
const WAKE_ULID = '01J00000000000000000000001';
const DIRECTIVE_ULID = '01J00000000000000000000002';

describe('withActivityProgressPulse heartbeat keepalive', () => {
  it('keeps long-running activities alive past stallTimeoutMs and stops cleanly on finish or abort', async () => {
    let beats = 0;
    const result = await runWithActivityHeartbeat(
      () =>
        withActivityProgressPulse(
          async () => {
            await delay(140);
            return 'completed';
          },
          { intervalMs: 15 },
        ),
      {
        intervalMs: 20,
        stallTimeoutMs: 45,
        sendHeartbeat: () => {
          beats += 1;
        },
      },
    );
    expect(result).toBe('completed');
    expect(beats).toBeGreaterThanOrEqual(5);

    const ac = new AbortController();
    ac.abort();
    let abortedBeats = 0;
    await runWithActivityHeartbeat(
      () => withActivityProgressPulse(async () => delay(50), { intervalMs: 10, signal: ac.signal }),
      {
        intervalMs: 10,
        stallTimeoutMs: 100,
        signal: ac.signal,
        sendHeartbeat: () => {
          abortedBeats += 1;
        },
      },
    );
    expect(abortedBeats).toBe(0);
  });
});

describe('createFacultyActivity fidelity', () => {
  it('forwards cruiseAtMs and lastSlowWeek to advance and preserves weeklyAuditDeferred with or without recheckAtMs', async () => {
    activityMock.aborted = false;
    const seen: unknown[] = [];
    const cruiseAtMs = 1_760_000_100_000;
    const run = createFacultyActivity(async req => {
      seen.push(req);
      if (req.wakeRef === WAKE_ULID) {
        return { status: 'waiting', weeklyAuditDeferred: true };
      }
      return { status: 'waiting', recheckAtMs: cruiseAtMs + 60_000, weeklyAuditDeferred: true };
    });

    const withoutRecheck = await run({
      orchestratorRef: ORCH_REF,
      wakeRef: WAKE_ULID,
      wakeHint: { beat: 'slow', source: 'timer' },
      lastSlowWeek: 100,
      cruiseAtMs,
    });
    expect(withoutRecheck).toEqual({ status: 'waiting', weeklyAuditDeferred: true });
    expect(seen[0]).toMatchObject({
      orchestratorRef: ORCH_REF,
      wakeRef: WAKE_ULID,
      lastSlowWeek: 100,
      cruiseAtMs,
    });

    const withRecheck = await run({ orchestratorRef: ORCH_REF, cruiseAtMs });
    expect(withRecheck).toEqual({ status: 'waiting', recheckAtMs: cruiseAtMs + 60_000, weeklyAuditDeferred: true });
  });
});

describe('planFacultyCruiseStep slowDue vs wake.hint preservation', () => {
  it('never overwrites an explicit medium/fast/manual wake.hint when lastSlowWeek < week', () => {
    const nowMs = 1_760_000_250_000;
    const expectedBucket = Math.floor(nowMs / 300_000) * 300_000;
    const mediumHint = {
      beat: 'medium' as const,
      eventKind: 'workbook.attempt' as const,
      directiveIds: [DIRECTIVE_ULID],
      source: 'event' as const,
    };
    const wakes: FacultyPendingWake[] = [{ ref: WAKE_ULID, hint: mediumHint }];

    const step1 = planFacultyCruiseStep(ORCH_REF, wakes, 10, 11, nowMs, true);
    expect(step1.slowDue).toBe(false);
    expect(step1.ranSlow).toBe(false);
    expect(step1.request.wakeRef).toBe(WAKE_ULID);
    expect(step1.request.wakeHint).toEqual(mediumHint);
    expect(step1.request.cruiseAtMs).toBe(expectedBucket);
    expect(wakes).toHaveLength(0);

    // Next empty-queue iteration runs the weekly slow timer cruise cleanly.
    const step2 = planFacultyCruiseStep(ORCH_REF, wakes, 10, 11, nowMs, true);
    expect(step2.slowDue).toBe(true);
    expect(step2.ranSlow).toBe(true);
    expect(step2.request.wakeHint).toEqual({ beat: 'slow', source: 'timer' });
    expect(step2.request.cruiseAtMs).toBe(expectedBucket);
  });

  it('preserves manual slow wake directives while still marking ranSlow', () => {
    const manualSlow = { beat: 'slow' as const, directiveIds: [DIRECTIVE_ULID], source: 'manual' as const };
    const wakes: FacultyPendingWake[] = [{ ref: WAKE_ULID, hint: manualSlow }];
    const step = planFacultyCruiseStep(ORCH_REF, wakes, 10, 11, 1_760_000_300_000, true);
    expect(step.slowDue).toBe(false);
    expect(step.ranSlow).toBe(true);
    expect(step.request.wakeHint).toEqual(manualSlow);
  });
});
