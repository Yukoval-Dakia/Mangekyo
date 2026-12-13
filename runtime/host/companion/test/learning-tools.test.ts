import { expect, it, vi } from 'vitest';
import { stableId, type Db } from '@mangekyo/kernel/host-api';
import { openLearningTools } from '../learning-tools.ts';
import { openWorkspaceTools } from '../workspace-agent.ts';

const holds = vi.fn(async () => new Set(['held']));
const witness = { id: stableId('model-query'), rev: 2, type: 'companion.claim', epoch: '8' };
const query = vi.fn(async (..._args: unknown[]) => ({ witnesses: [witness] }));
vi.mock('../../knowledge/memory-holds.ts', () => ({ listMemoryHolds: () => holds() }));
vi.mock('@mangekyo/executor-memory-engine/dialectic', () => ({ queryLearnerModel: (...args: unknown[]) => query(...args) }));

it('waits for authorization, preserves held targets and limits model queries by code point before tracking witnesses', async () => {
  const tx = {};
  const db = { snapshot: (_scope: unknown, run: (tx: object) => unknown) => run(tx) } as Db;
  const authorize = vi.fn(async () => {});
  const scope = { db, turn: stableId('model'), authorize, track: vi.fn(), maySend: () => true };
  const tools = openLearningTools({
    ...scope, manageBeliefs: false, workspace: openWorkspaceTools({ ...scope, prior: [] }),
    readContext: vi.fn(), trackRetention: vi.fn(), authorizeRemote: vi.fn(), onDelivered: vi.fn(), saveBelief: vi.fn(),
  });
  const prior = Promise.withResolvers<void>();
  const question = '题'.repeat(319) + '🪐';
  const run = () => tools.execute('query_learner_model', { question: ' ' + question + '末尾 ', depth: 'dialectic' }, {
    step: 1, handles: {}, receiveImage: vi.fn(), priorRead: prior.promise,
  });
  const pending = run();
  await Promise.resolve();
  expect(authorize).not.toHaveBeenCalled();
  prior.resolve();
  expect(await pending).toMatchObject({ ok: true, data: { witnesses: [witness] } });
  expect(query).toHaveBeenCalledWith(tx, { question, depth: 'deep', anchors: [] }, expect.objectContaining({ held: new Set(['held']) }));
  expect(scope.track).toHaveBeenCalledWith({ ...witness, mode: 'following' });
  authorize.mockRejectedValueOnce(new Error('revoked'));
  await expect(run()).rejects.toThrow('revoked');
  expect(holds).toHaveBeenCalledOnce();
  expect(query).toHaveBeenCalledOnce();
});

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
