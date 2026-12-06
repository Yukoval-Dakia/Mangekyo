import { CancelledFailure } from '@temporalio/common';
import { expect, it, vi } from 'vitest';

let aborted = false;
vi.mock('@temporalio/activity', () => ({
  heartbeat: vi.fn(),
  cancellationSignal: () => ({ aborted }) as AbortSignal,
}));
const { createCoordinatorActivity } = await import('../src/coordinator-activity.ts');

it('propagates opaque CancelledFailure when coordinator activity is cancelled', async () => {
  const ref = '11111111-1111-4111-8111-111111111111';
  const run = createCoordinatorActivity(async () => { throw new Error('secret-payload'); });
  aborted = true;
  const err = await run({ coordinatorRef: ref }).catch(error => error);
  expect(err).toBeInstanceOf(CancelledFailure);
  expect(err.stack).toBeUndefined();
  expect(err.message).not.toContain('secret-payload');
  aborted = false;
  await expect(run({ coordinatorRef: ref })).rejects.toMatchObject({ type: 'CoordinatorAdvanceFailed', nonRetryable: false });
});
