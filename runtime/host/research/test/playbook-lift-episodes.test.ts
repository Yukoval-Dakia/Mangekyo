import { expect, it, vi } from 'vitest';
import { runLiftRecompute } from '../playbook-lift-runner.ts';
import { factId } from '@mangekyo/kernel';

const book = { id: factId('01KFS4AAA00000000000000000'), version: 1, strategyId: 's', polarity: 'effective' as const };
const purpose = ['background-research'];
const at = (day: string) => `2026-01-${day}T00:00:00.000Z`;
const events = ['01', '10'].map(day => ({ eventSource: 'event' + day, recordedAt: at(day), coExposureCount: 1, rev: 1 }));
const attempts = vi.fn(async () => ['02', '11', '31', '12', '31'].map((day, i) => ({
  id: day + '-' + i, value: { submittedAt: at(day) },
})));
const fact = vi.fn(async (id: string) => {
  const ref = { id, rev: 1 };
  if (id === book.id) return { ref, type: 'learner.playbook', value: { ...book, scope: { triggerConcepts: ['c'] } }, purpose };
  if (id.startsWith('event')) return { ref, type: 'activity.studyTurn', purpose };
  return { ref, type: 'activity.workbookAttempt', value: { feedback: [] } };
});
vi.mock('@mangekyo/kernel/host-api', async importOriginal => ({
  ...await importOriginal<typeof import('@mangekyo/kernel/host-api')>(),
  requestCatalogedWork: async () => {}, requestWork: async () => ({}), cancelWork: async () => {},
  readCurrentSlotOutcome: async () => undefined,
  createCommandReadContext: () => ({ fact }), readCoRetrievalNeighbors: async () => events,
  gatherSnapshot: async (_db: unknown, _scope: unknown, gather: (ctx: object) => unknown) =>
    ({ plan: await gather({ read: { fact }, snapshotTick: '100' }) }),
}));
vi.mock('@mangekyo/module-learner/views/playbook', async importOriginal => ({
  ...await importOriginal<typeof import('@mangekyo/module-learner/views/playbook')>(),
  playbook: (raw: unknown) => raw, openReflection: async () => {},
}));
vi.mock('@mangekyo/module-activity/views/workbook-values', async importOriginal => ({
  ...await importOriginal<typeof import('@mangekyo/module-activity/views/workbook-values')>(),
  workbookAttempt: (raw: unknown) => raw,
}));
vi.mock('../research-shared.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../research-shared.ts')>(), listLiveFacts: () => attempts(),
}));
const snapshot = (_scope: unknown, run: (tx: object) => unknown) => run({});
const tx = (_scope: unknown, run: (tx: object) => unknown) => run({ withLearnerWrite: (write: () => unknown) => write() });
const run = () => runLiftRecompute({ db: { tx, snapshot } } as unknown as Parameters<typeof runLiftRecompute>[0], book, { asOf: at('31') });

it('reopens overlapping windows newest first with ascending id ties and inclusive bounds', async () => {
  expect(await run()).toMatchObject({ status: 'skipped', lanes: { lane1: 'empty', lane2: 'unknown' } });
  expect(fact.mock.calls.map(([id]) => id).filter(id => id !== book.id)).toEqual([
    'event10', '31-2', '31-4', '12-3', '11-1', 'event01', '12-3', '11-1', '02-0',
  ]);
});

it('lists candidates once per snapshot and honors a new snapshot without carrying over permissions', async () => {
  vi.clearAllMocks();
  await run();
  attempts.mockResolvedValue([]);
  fact.mockClear();
  await run();
  expect(fact.mock.calls.map(([id]) => id).filter(id => id !== book.id)).toEqual(['event10', 'event01']);
  expect(attempts).toHaveBeenCalledTimes(2);
});
