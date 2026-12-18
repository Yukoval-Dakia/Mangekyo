import { expect, it, vi } from 'vitest';
import { factId, learnerId, type Db } from '@mangekyo/kernel/host-api';
import { externalLearningReader, externalSelectionFactId, externalSelectionType } from '@mangekyo/module-capture/views/external-selection';
import { prepareExternalIngest } from '@mangekyo/module-capture/views/external-source';
import { externalBlockDeriver, externalBlockSlot, externalBlockWorkKey } from '@mangekyo/module-capture/views/external-block-work';
import type { ConnectorRegistry } from '@mangekyo/executor-connectors';
import { executeExternalBlockWork } from '../external-source-host.ts';

const learner = learnerId('A'.repeat(26));
const facts = new Map<string, unknown>();
const rows: unknown[] = [];
const listRows = vi.fn(async (_query: unknown) => rows);
const submit = vi.fn();
const cancel = vi.fn();
const ready = vi.fn();
const reader = { fact: async (key: string) => facts.get(key) };
const snapshot = (fn: (tx: unknown) => unknown) => fn({ learner });
vi.mock('../identity.ts', async original => ({
  ...await original<typeof import('../identity.ts')>(),
  studioHost: () => ({ snapshot, lockedTx: snapshot, boundDb: vi.fn() }),
  storageRead: () => reader,
  get studioLearner() { return learner; },
}));
vi.mock('@mangekyo/executor-connectors', () => ({
  createConnectorRegistry: () => registry, createCredentialVault: vi.fn(), registerBuiltinConnectors: vi.fn(),
}));
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<typeof import('@mangekyo/kernel/host-api')>(),
  deletionWatermark: async () => '0',
  recordLocalRead: (_db: unknown, _request: unknown, read: () => Promise<string>) => read(),
  listLiveFactRows: (_tx: unknown, query: unknown) => listRows(query),
  listExternalSourceDenials: async () => new Set(['revoked']),
  createAuthorizedFactReader: () => reader,
  assertDeletionWatermark: vi.fn(),
  readReadyWork: () => ready(),
  gatherSnapshot: (_db: unknown, _scope: unknown, gather: (ctx: unknown) => unknown) => gather({ learner, read: reader }),
  sealCandidate: async (_db: unknown, _ref: unknown, _policy: unknown, plan: unknown) => ({ kind: 'sealed', id: 'derived', plan }),
  submitCandidate: (...args: unknown[]) => submit(...args),
  cancelWork: (...args: unknown[]) => cancel(...args),
}));

const descriptor = { id: 'library', kind: 'source' };
const confirmResourceAccess = vi.fn(async ({ authorize }: { authorize: () => Promise<void> }) => {
  await authorize();
  return 'authorized';
});
const connector = { descriptor, getAuthStatus: () => 'ok', hasActiveRemote: () => false, confirmResourceAccess };
const registry = {
  list: () => [connector], get: () => connector, require: () => connector,
} as unknown as ConnectorRegistry;

it('runs the registered block deriver and cancels work when authorization is revoked before publication', async () => {
  const { id, purpose } = externalLearningReader;
  const selection = {
    id: 'course', root: { kind: 'folder', id: 'course' }, active: true, preset: 'learning' as const, recipients: [{ id, purpose }],
  };
  const key = await externalSelectionFactId(learner, selection.id);
  facts.set(key, { ref: { id: key, learner, rev: 1 }, type: externalSelectionType, value: selection });
  const at = '2026-12-01T00:00:00.000Z';
  const item = await prepareExternalIngest(
    { ...selection, learner, selectionEpoch: '1', continuity: [] },
    { resourceId: 'chapter', title: '代数', lastEditedTime: at, blocks: [{ id: 'b1', text: '解方程', body: {} }] },
    at, descriptor.id,
  );
  const basis = { id: item.id, rev: 1, accessEpoch: '0', blockId: 'b1' };
  facts.set(item.id, {
    ref: { id: item.id, learner, rev: 1 }, accessEpoch: '0', type: 'capture.source', value: item.envelope, purpose: item.purpose,
  });
  const target = { id: factId('B'.repeat(26)), rev: 2, accessEpoch: '0' };
  listRows.mockResolvedValueOnce([{ ...target, currentRev: 2, data: { kind: 'concept', title: '方程' } }]);
  ready.mockResolvedValue({ slotType: externalBlockSlot, deriver: externalBlockDeriver, slotKey: externalBlockWorkKey(basis) });
  const ref = { learner, workId: 'work', generation: '1' };
  await executeExternalBlockWork({} as Db, ref, false);
  expect(submit.mock.calls[0]?.[4]).toMatchObject({
    kind: 'value', value: { slice: { basis }, links: [{ target, confidence: 0.78 }] },
  });
  expect(listRows).toHaveBeenLastCalledWith({
    types: ['content.asset'], purposes: ['teaching', 'background-research'],
    order: 'created_desc', jsonField: ['kind', 'concept'], limit: 128,
  });
  confirmResourceAccess.mockResolvedValueOnce('withdrawn');
  await executeExternalBlockWork({} as Db, ref, false);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(1);
});
