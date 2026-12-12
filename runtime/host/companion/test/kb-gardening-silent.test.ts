import { beforeEach, expect, it, vi } from 'vitest';
import { factId } from '@mangekyo/kernel';
import { openSilentGardening } from '../../knowledge/kb-gardening.ts';

const fixture = vi.hoisted(() => ({
  list: vi.fn(), dependencies: vi.fn(), effects: vi.fn(), write: vi.fn(), command: vi.fn(), reopen: vi.fn(),
}));
vi.mock('@mangekyo/module-companion/views/gardening-inputs', () => ({
  listGardeningContent: fixture.list, listGardeningDependencies: fixture.dependencies,
}));
vi.mock('@mangekyo/kernel/host-api', async importOriginal => ({
  ...await importOriginal<typeof import('@mangekyo/kernel/host-api')>(),
  listEffectReceipts: fixture.effects, readEffectReceipt: async () => null, readLearnerClock: async () => 20,
  expireGardeningJournal: async () => 0, reclassifyRetrievalTiers: async () => ({}),
}));
vi.mock('../../core/external-source-host.ts', () => ({
  createExternalSourceReader: () => ({ reopen: fixture.reopen }),
  externalSourceReadScope: () => ({ read: (_probe: unknown, run: () => unknown) => run() }),
}));
vi.mock('../../core/command-hooks.ts', () => ({ createStudioCommandHooks: () => ({}) }));
vi.mock('../../core/session-effects.ts', () => ({ bindStudioSessionEffectWriter: () => fixture.write }));
vi.mock('../../core/endpoint-kit.ts', () => ({ openStudioEndpointHost: () => ({ boundHandler: () => fixture.command }) }));

const id = (n: number) => factId('01KFS4W4C000000000000000' + String(n).padStart(2, '0'));
const row = { rev: 1, accessEpoch: '1', purpose: ['storage'], retracted: false, sticky: false, changedTick: '1' };
const gardening = () => openSilentGardening({} as never, {
  carePause: { paused: async () => false }, content: {} as never, companion: {} as never, learner: {} as never,
  masterySnapshot: async () => ({ mastery: new Map(), attempts: [] }),
});

beforeEach(() => {
  vi.clearAllMocks();
  fixture.dependencies.mockResolvedValue({ rows: [] });
  fixture.command.mockResolvedValue({ state: 'done' });
});

it('静默整理排除已撤销目标，预算只取前十二条，每次执行前重读并拒绝新置顶边', async () => {
  const data = { kind: 'targets_concept', from: { sourceUse: { id: id(1) } }, to: { sourceUse: { id: id(2) } } };
  const edge = { ...row, data, type: 'content.knowledgeEdge' };
  const rows = [
    { ...row, id: id(1), type: 'content.asset', data: { kind: 'question' } },
    { ...row, id: id(2), type: 'content.asset', data: { kind: 'concept' } },
    { ...edge, id: id(3), data: { ...data, verification: {} } },
    ...Array.from({ length: 14 }, (_, i) => ({ ...edge, id: id(i + 4) })),
  ];
  fixture.list.mockResolvedValueOnce({ rows }).mockResolvedValue({ rows: rows.map(r => ({ ...r, sticky: r.id === id(5) })) });
  fixture.effects.mockResolvedValue([
    { state: 'done', step_key: 'green', label: 'kb-gardening-green', result: {
      status: 'executed', actionId: 'old', undoToken: 'undo', action: { targetId: id(4), actionKind: 'retire_invalid_edge' },
    } },
    { state: 'done', step_key: 'undo', label: 'kb-gardening-undo', result: { undoToken: 'undo' } },
  ]);
  const run = gardening();
  const result = await run(new Date('2026-12-12T00:00:00Z'));
  expect(result).toMatchObject({ scanned: 13, skipped: [{ actionId: 'green:supersede_edge:' + id(5) }] });
  expect(fixture.list).toHaveBeenCalledTimes(13);
  expect(fixture.effects).toHaveBeenCalledTimes(13);
  expect(fixture.command.mock.calls.map(([c]) => c.input.id)).toEqual(Array.from({ length: 11 }, (_, i) => id(i + 6)));
  expect(fixture.write.mock.calls.filter(([, label]) => label === 'kb-gardening-green')).toHaveLength(11);
});

it('错因规律使用当前作答代次，执行前撤销一条教学授权就不足三条依据', async () => {
  const purpose = ['storage', 'teaching'];
  const attempts = [2, 3, 4].map(n => ({
    ...row, id: id(n), type: 'activity.workbookAttempt', purpose, rev: 2, accessEpoch: String(n),
    data: { feedback: [{ questionId: 'item', result: n === 2 ? 'partial' : 'incorrect' }] },
  }));
  const assertion = {
    ...row, id: id(5), type: 'companion.memoryAssertion', purpose,
    data: {
      text: '复合函数求导漏掉内层导数', scope: { kind: 'object', object: id(1) },
      evidence_refs: attempts.map(({ id }) => ({ id, rev: 1, accessEpoch: '1', itemId: 'item', direction: 'support' })),
    },
  };
  fixture.list.mockResolvedValue({ rows: [{ ...row, id: id(1), type: 'content.asset', data: { kind: 'concept', title: '链式法则' } }] });
  fixture.effects.mockResolvedValue([]);
  const rows = [...attempts, assertion];
  fixture.dependencies.mockResolvedValueOnce({ rows })
    .mockResolvedValueOnce({ rows: rows.map(r => r.id === id(2) ? { ...r, purpose: ['storage'] } : r) })
    .mockResolvedValue({ rows });
  const run = gardening();
  await expect(run()).resolves.toMatchObject({ scanned: 1, applied: [], skipped: [expect.any(Object)] });
  expect(fixture.command).not.toHaveBeenCalled();
  await expect(run()).resolves.toMatchObject({ scanned: 1, skipped: [] });
  expect(fixture.command).toHaveBeenCalledTimes(1);
  expect(fixture.command.mock.calls[0]?.[0]).toMatchObject({
    type: 'companion.publishMistakeCrystal', purpose: 'storage',
    input: { action: 'publish', data: {
      conceptId: id(1), sourceRefs: attempts.map(({ id, rev, accessEpoch }) => ({ id, rev, accessEpoch, direction: 'support' })),
    } },
  });
});
