import { expect, it, vi } from 'vitest';
import { stableId, type Db } from '@mangekyo/kernel/host-api';
import { openLearningTools } from '../learning-tools.ts';
import { openWorkspaceTools } from '../workspace-agent.ts';

it('waits for prior reads and only permits expansion within the returned memory region and intent', async () => {
  const page = { region: 'claims', start: 4, basisDigest: 'a'.repeat(64) } as const;
  const readContext = vi.fn<Parameters<typeof openLearningTools>[0]['readContext']>()
    .mockResolvedValueOnce({ intent: 'management', data: {}, omitted: [{ region: page.region, reason: 'budget', expand: page }] })
    .mockResolvedValueOnce({ intent: 'management', data: {}, omitted: [{ region: page.region, reason: 'basis_stale' }] });
  const scope = {
    db: {} as Db, turn: stableId('learning-tools'), authorize: async () => {}, track: vi.fn(), maySend: () => true,
  };
  const host = openLearningTools({
    ...scope, manageBeliefs: true, workspace: openWorkspaceTools({ ...scope, prior: [] }),
    readContext, trackRetention: vi.fn(), authorizeRemote: async () => true, onDelivered: vi.fn(), saveBelief: async () => '',
  });
  const prior = Promise.withResolvers<void>();
  const run = (args: Record<string, unknown>) => host.execute('read_context', args, {
    step: 1, handles: {}, receiveImage: vi.fn(), priorRead: prior.promise,
  });
  const first = run({ intent: 'management' });
  await Promise.resolve();
  expect(readContext).not.toHaveBeenCalled();
  prior.resolve();
  expect(await first).toMatchObject({ ok: true });
  expect(await run({ intent: 'execution', expand: page })).toMatchObject({ code: 'invalid_args', field: 'expand' });
  expect(await run({ intent: 'management', expand: { ...page, start: 5 } })).toMatchObject({ code: 'not_found', field: 'expand' });
  expect(await run({ intent: 'management', expand: { ...page } })).toMatchObject({ code: 'basis_stale' });
  expect(readContext).toHaveBeenCalledTimes(2);
  expect(readContext).toHaveBeenLastCalledWith('management', 1, page, undefined);
});
