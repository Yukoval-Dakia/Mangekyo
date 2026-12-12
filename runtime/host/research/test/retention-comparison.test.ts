import { expect, it, vi } from 'vitest';
import type { Db, WorkRef } from '@mangekyo/kernel/host-api';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import { openRetentionComparison } from '../retention.ts';

const key = '01KFS4AAA00000000000000000';
const pairs = ['later', 'earlier'].map(name => ({
  forecastKey: 'f', forecastId: 'forecast', reconciliationKey: name, reconciliationId: name,
}));
const plan = { pairs, method: 'cognition@6.1', manifest: {} };
const recorded = {
  method: { id: 'recorded', version: '1' }, estimate: { kind: 'categorical', expected: 'correct' },
  input: {
    target: { paper: { id: 'p', rev: 1 }, itemId: 'q', condition: 'same-item' },
    window: { requestedAt: '2026-01-01T00:00:00Z', through: '2026-01-04T00:00:00Z' },
    observations: [], observedThrough: '2',
  },
};
const read = vi.fn(async (phase: string, { id }: { id: string }) => {
  const earlier = id === 'earlier';
  const outcome = {
    observedThrough: '5', status: earlier ? 'missed' : 'matched',
    observation: {
      admittedAt: earlier ? '3' : '4', submission: { id, rev: 1 },
      submittedAt: '2026-01-03T00:00:00Z', result: earlier ? 'incorrect' : 'correct', exposure: { kind: 'independent' },
    },
  };
  return { value: { kind: 'value', value: id === 'forecast' ? recorded : outcome } };
});
const history = vi.fn(async (_tx: object, _id: string, _observation: unknown) => true);
const insert = vi.fn();
const finish = { insert };
const manifest = vi.fn(async (_tx: object) => ({ kind: 'valid' }));
vi.mock('@mangekyo/kernel/host-api', async importOriginal => ({
  ...await importOriginal<typeof import('@mangekyo/kernel/host-api')>(),
  parseManifest: (raw: unknown) => raw,
  listWorkRows: async () => [{ slotChangedTick: '1', slotScopeKeys: plan }],
  readEffectiveDerivation: (...args: Parameters<typeof read>) => read(...args),
  revalidateManifest: (tx: object) => manifest(tx),
  finishWork: async (_db: Db, _ref: WorkRef, publish?: (tx: object) => Promise<void>) => publish?.(finish),
}));
vi.mock('../../core/identity.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../core/identity.ts')>(),
  studioHost: () => ({ snapshot: (load: (tx: string) => unknown) => load('gather') }),
}));
vi.mock('../../knowledge/retention-history.ts', () => ({
  retentionHistoryValid: (...args: Parameters<typeof history>) => history(...args),
}));
vi.mock('@mangekyo/temporal', () => ({ withActivityProgressPulse: (run: () => unknown) => run() }));

const execute = () => openRetentionComparison({} as Db, {
  derive: async () => ({ kind: 'ok', outcome: { kind: 'value', value: { method_version: plan.method, state_vector: [] } } }),
} as unknown as PythonDeriverHost).execute({} as WorkRef, key, false);

it('keeps both cases in plan order, scores the earlier tick, and rechecks history before publishing', async () => {
  vi.clearAllMocks();
  await execute();
  expect(manifest.mock.calls).toEqual([['gather'], [finish]]);
  expect(history.mock.calls.map(([tx, , obs]) => [tx, obs])).toEqual(['gather', finish].flatMap(tx =>
    pairs.map(pair => [tx, expect.objectContaining({ submission: { id: pair.reconciliationId, rev: 1 } })]),
  ));
  expect(insert).toHaveBeenCalledOnce();
  const report = JSON.parse(insert.mock.calls[0]![1].value);
  expect(report).toMatchObject({
    forecasts: 1, recorded: { missed: 1, matched: 0 },
    cases: [{ reconciliationKey: 'later' }, { reconciliationKey: 'earlier' }],
  });
  expect(report.cases[0]).not.toHaveProperty('observation');
});

it('does not publish when the second observation loses authorization between gather and finish', async () => {
  vi.clearAllMocks();
  history.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await execute();
  expect(history).toHaveBeenCalledTimes(4);
  expect(insert).not.toHaveBeenCalled();
});

it('stops before loading forecasts when the first observation is already stale', async () => {
  vi.clearAllMocks();
  history.mockResolvedValueOnce(false);
  await execute();
  expect(read.mock.calls.map(([, query]) => query.id)).toEqual(['later']);
  expect(insert).not.toHaveBeenCalled();
});

it('reads each frozen pair member once per snapshot, including shared forecasts', async () => {
  vi.clearAllMocks();
  await execute();
  expect(read.mock.calls.map(([tx, query]) => [tx, query.id])).toEqual([
    ['gather', 'later'], ['gather', 'earlier'], ['gather', 'forecast'], [finish, 'later'], [finish, 'earlier'],
  ]);
});
