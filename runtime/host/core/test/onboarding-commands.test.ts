import { expect, it, vi } from 'vitest';
import type { Db } from '@mangekyo/kernel/host-api';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { openOnboarding } from '../onboarding.ts';

const writes: { type: string; input: { id: string } }[] = [];
const undo = vi.fn();
const history = vi.fn();
const snapshot = (read: (tx: unknown) => unknown) => read({ withLearnerWrite: (write: () => unknown) => write() });
vi.mock('../identity.ts', async original => ({
  ...await original<typeof import('../identity.ts')>(),
  studioHost: () => ({
    snapshot, lockedTx: snapshot, commandHandler: () => vi.fn(), runCommand: undo,
    boundHandler: () => async (command: typeof writes[number]) => {
      writes.push(command);
      return { state: 'done', wrote: [{ id: command.input.id, rev: 1 }] };
    },
  }),
}));
let receipt: unknown;
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<typeof import('@mangekyo/kernel/host-api')>(),
  listFactsStatus: async (_tx: unknown, ids: string[]) =>
    ids.filter(id => id === sideId || writes.some(w => w.input.id === id)).map(id => ({ id, currentRev: 2, retractedRev: null })),
  readFactsWithRevs: async () => [],
  readFactRevHistory: (...args: unknown[]) => history(...args),
  recordCompletedEffect: async (_tx: unknown, _tick: unknown, effect: unknown) => { receipt = effect; },
  readEffectReceipt: async () => receipt,
  patchEffectResult: vi.fn(),
}));

const sideId = 'A'.repeat(26);
async function onboarding() {
  const [content, companion, plan, learner] = await loadStudioTestModules('content', 'companion', 'plan', 'learner');
  return openOnboarding({} as Db, { content, companion, plan, learner }, {
    now: () => new Date('2026-12-01T10:00:00Z'),
    loadProvider: async () => { throw new Error('offline'); },
    authorizeModel: async () => {},
  });
}

it('uses the plan facts for offline setup and retracts new facts in reverse order without reading old values', async () => {
  const setup = await onboarding();
  history.mockClear();
  const requestId = 'offline-commands';
  const profileText = '数学物理化学，2027-01-03期末考试，每周日休整';
  await setup.durableHandler().run({
    id: requestId, kind: 'onboarding', requestId, checkpoint: null, signal: new AbortController().signal,
    input: { requestId, mode: 'offline_manual', quickPrefs: {
          subjects: ['数学', '物理', '化学'], restWeekdays: [0],
          exams: [{ date: '2027-01-03', title: '期末考试', subjects: ['数学', '物理', '化学'] }],
        }, profileText },
    emit: async () => {}, saveCheckpoint: async () => {}, setStage: async () => {},
  });
  expect(writes[0]).toMatchObject({ type: 'activity.setStudyGoal', input: { data: { text: profileText, status: 'active' } } });
  expect(writes).toContainEqual(expect.objectContaining({
    type: 'plan.saveRule', input: expect.objectContaining({ data: expect.objectContaining({ kind: 'exam', date: '2027-01-03' }) }),
  }));
  expect(writes.some(w => w.type === 'learner.declarePreference')).toBe(true);
  await setup.undo({ undoToken: `undo-ob-${requestId}` });
  expect(undo).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    type: 'plan.undoOnboardingWorkspace',
    input: { items: writes.toReversed().map(w => ({ id: w.input.id, expectedRev: 2 })) },
  }));
  expect(history).not.toHaveBeenCalled();
});

it('restores a previously edited fact with its original purpose and sticky flag', async () => {
  const prior = { data: { text: '原有偏好' }, purpose: ['storage'], sticky: true };
  history.mockResolvedValueOnce([prior]);
  receipt = { result: { manifest: [{ factId: sideId, type: 'learner.preference:side', priorRev: 1 }], undoneAtMs: null } };
  await (await onboarding()).undo({ undoToken: 'undo-ob-restore' });
  expect(history).toHaveBeenLastCalledWith(expect.anything(), { factIds: [sideId], rev: 1 });
  expect(undo).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
    input: { items: [{ id: sideId, expectedRev: 2, ...prior }] },
  }));
});
