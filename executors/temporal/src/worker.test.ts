import { expect, it, vi } from 'vitest';

const worker = vi.hoisted(() => ({
  bundle: vi.fn(),
  create: vi.fn(),
  close: vi.fn(),
}));

vi.mock('@temporalio/worker', () => ({
  bundleWorkflowCode: worker.bundle,
  NativeConnection: { connect: async () => ({ close: worker.close }) },
  Worker: { create: worker.create },
}));

import { setTimeout as delay } from 'node:timers/promises';
import { activeActivitySignal, reportActivityProgress, runWithActivityHeartbeat } from './activity-heartbeat.ts';
import { createWorkWorker } from './worker.ts';

it('retries one failed bundle, then shares the successful bundle across task queues', async () => {
  const bundle = { code: 'workflow bundle' };
  worker.bundle.mockRejectedValueOnce(new Error('bundler failed')).mockResolvedValue(bundle);
  const start = (taskQueue: string) => createWorkWorker(async () => {}, {
    taskQueue, address: 'localhost:7233', namespace: 'default', deploymentName: 'test',
    buildId: 'build', onTerminalFailure: async () => {},
  });
  await expect(Promise.all([start('interactive'), start('background')])).rejects.toThrow('bundler failed');
  expect(worker.bundle).toHaveBeenCalledTimes(1);
  expect(worker.close).toHaveBeenCalledTimes(2);
  await Promise.all([start('interactive'), start('background')]);
  await start('reconnected');
  expect(worker.bundle).toHaveBeenCalledTimes(2);
  expect(worker.create.mock.calls.map(([options]) => [options.taskQueue, options.workflowBundle]))
    .toEqual(['interactive', 'background', 'reconnected'].map(queue => [queue, bundle]));
});

it('stops heartbeating stalled or aborted activities, and renews lease on real progress', async () => {
  let stalledBeats = 0;
  await runWithActivityHeartbeat(async () => {
    await delay(140);
  }, {
    intervalMs: 15,
    stallTimeoutMs: 45,
    sendHeartbeat: () => { stalledBeats += 1; },
  });
  // Without progress, ticks stop around 45ms (<= 3 ticks) instead of firing all 140ms (~9 ticks).
  expect(stalledBeats).toBeGreaterThanOrEqual(1);
  expect(stalledBeats).toBeLessThanOrEqual(3);

  let activeBeats = 0;
  await runWithActivityHeartbeat(async () => {
    for (let step = 0; step < 5; step += 1) {
      await delay(25);
      expect(reportActivityProgress()).toBe(true);
    }
  }, {
    intervalMs: 20,
    stallTimeoutMs: 45,
    sendHeartbeat: () => { activeBeats += 1; },
  });
  expect(activeBeats).toBeGreaterThanOrEqual(5);

  const ac = new AbortController();
  ac.abort();
  let abortedBeats = 0;
  await runWithActivityHeartbeat(async () => {
    await delay(60);
    expect(reportActivityProgress()).toBe(false);
  }, {
    intervalMs: 10,
    stallTimeoutMs: 200,
    signal: ac.signal,
    sendHeartbeat: () => { abortedBeats += 1; },
  });
  expect(abortedBeats).toBe(0);
});

it('aborts the in-flight work locally when the stall watchdog fires (A7-05)', async () => {
  // Without a local abort, a stalled activity keeps holding its model stream and database
  // transaction while the heartbeat-timeout retry executes the same work concurrently.
  let observedAbort = false;
  let finished = false;
  const run = runWithActivityHeartbeat(async stallSignal => {
    expect(activeActivitySignal()?.aborted).toBe(false);
    stallSignal?.addEventListener('abort', () => { observedAbort = true; });
    await delay(120);
    finished = true;
  }, {
    intervalMs: 10,
    stallTimeoutMs: 40,
    sendHeartbeat: () => {},
  });
  await run;
  expect(finished).toBe(true);
  expect(observedAbort).toBe(true);
  expect(activeActivitySignal()).toBeUndefined();

  // The lease signal stays live while progress is reported within the stall window.
  let leaseAborted = false;
  await runWithActivityHeartbeat(async stallSignal => {
    stallSignal?.addEventListener('abort', () => { leaseAborted = true; });
    for (let step = 0; step < 4; step += 1) {
      await delay(30);
      reportActivityProgress();
    }
  }, {
    intervalMs: 10,
    stallTimeoutMs: 60,
    sendHeartbeat: () => {},
  });
  expect(leaseAborted).toBe(false);
  // A progress report after the stall abort must not resume heartbeats.
  let postStallBeats = 0;
  await runWithActivityHeartbeat(async () => {
    await delay(80);
    expect(reportActivityProgress()).toBe(false);
  }, {
    intervalMs: 10,
    stallTimeoutMs: 30,
    sendHeartbeat: () => { postStallBeats += 1; },
  });
  expect(postStallBeats).toBeLessThanOrEqual(4);

  // The server cancellation signal flows into the same lease signal.
  const ac = new AbortController();
  let cancelSeen = false;
  const pending = runWithActivityHeartbeat(async stallSignal => {
    stallSignal?.addEventListener('abort', () => { cancelSeen = true; });
    await delay(200);
  }, {
    intervalMs: 10,
    stallTimeoutMs: 500,
    signal: ac.signal,
    sendHeartbeat: () => {},
  });
  ac.abort();
  await pending;
  expect(cancelSeen).toBe(true);
});
