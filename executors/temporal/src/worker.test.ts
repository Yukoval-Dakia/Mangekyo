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
import { reportActivityProgress, runWithActivityHeartbeat } from './activity-heartbeat.ts';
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
