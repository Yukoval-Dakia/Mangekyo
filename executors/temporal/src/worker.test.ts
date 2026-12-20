import { expect, it, vi } from 'vitest';

const worker = vi.hoisted(() => ({ bundle: vi.fn(), create: vi.fn(), close: vi.fn() }));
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
  expect([worker.bundle.mock.calls.length, worker.close.mock.calls.length]).toEqual([1, 2]);
  await Promise.all([start('interactive'), start('background')]);
  await start('reconnected');
  expect([worker.bundle.mock.calls.length, worker.create.mock.calls.map(([o]) => [o.taskQueue, o.workflowBundle])])
    .toEqual([2, ['interactive', 'background', 'reconnected'].map(queue => [queue, bundle])]);
});

it('aborts the in-flight work locally when the stall watchdog fires (A7-05)', async () => {
  const heartbeat = (stallTimeoutMs: number, sendHeartbeat = () => {}) =>
    ({ intervalMs: 10, stallTimeoutMs, sendHeartbeat });
  let [observedAbort, finished, leaseAborted, cancelSeen, postStallBeats] = [false, false, false, false, 0];
  await runWithActivityHeartbeat(async stallSignal => {
    expect(activeActivitySignal()?.aborted).toBe(false);
    stallSignal?.addEventListener('abort', () => { observedAbort = true; });
    await delay(120);
    finished = true;
  }, heartbeat(40));
  const afterStall = activeActivitySignal();
  await runWithActivityHeartbeat(async stallSignal => {
    stallSignal?.addEventListener('abort', () => { leaseAborted = true; });
    for (let step = 0; step < 4; step += 1) {
      await delay(30);
      reportActivityProgress();
    }
  }, heartbeat(60));
  await runWithActivityHeartbeat(async () => {
    await delay(80);
    expect(reportActivityProgress()).toBe(false);
  }, heartbeat(30, () => { postStallBeats += 1; }));
  const ac = new AbortController();
  const pending = runWithActivityHeartbeat(async stallSignal => {
    stallSignal?.addEventListener('abort', () => { cancelSeen = true; });
    await delay(200);
  }, { ...heartbeat(500), signal: ac.signal });
  ac.abort();
  await pending;
  expect([finished, observedAbort, afterStall, leaseAborted, postStallBeats <= 4, cancelSeen])
    .toEqual([true, true, undefined, false, true, true]);
});
