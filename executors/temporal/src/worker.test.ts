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
