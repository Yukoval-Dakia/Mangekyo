import { expect, it, vi } from 'vitest';
import { factId, learnerId, type Db, type LoadedModule } from '@mangekyo/kernel/host-api';
import { externalSelectionFactId, externalSelectionType } from '@mangekyo/module-capture/views/external-selection';
import { externalResourceObservationType } from '@mangekyo/module-capture/views/external-source';
import type { ConnectorRegistry } from '@mangekyo/executor-connectors';
import { openStudioExternalSourceHost } from '../external-source-host.ts';

const learner = learnerId('A'.repeat(26));
const facts = new Map<string, unknown>();
const ids: string[] = [];
const rows: unknown[] = [];
const listRows = vi.fn(async () => rows);
const reader = { fact: async (key: string) => facts.get(key) };
vi.mock('../identity.ts', async original => ({
  ...await original<typeof import('../identity.ts')>(),
  studioHost: () => ({ snapshot: (fn: (tx: unknown) => unknown) => fn({ learner }) }),
  storageRead: () => reader,
  get studioLearner() { return learner; },
}));
vi.mock('../settings.ts', () => ({ externalTeachingRecipients: async () => [] }));
vi.mock('../command-hooks.ts', () => ({ createStudioCommandHooks: () => ({}) }));
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<typeof import('@mangekyo/kernel/host-api')>(),
  deletionWatermark: async () => '0',
  listFactIds: async () => ids,
  listLiveFactRows: () => listRows(),
  listExternalSourceDenials: async () => new Set(['revoked']),
  createAuthorizedFactReader: () => reader,
}));

it('keeps selection order, max edit timestamps within each epoch, descending ties and revocation', async () => {
  const descriptor = { id: 'library', kind: 'source' };
  const connector = { descriptor, getAuthStatus: () => 'ok', hasActiveRemote: () => false };
  const registry = { list: () => [connector], get: () => connector, require: () => connector } as unknown as ConnectorRegistry;
  const host = openStudioExternalSourceHost({} as Db, { facts: new Map() } as unknown as LoadedModule, { registry });
  const early = '2026-12-01T00:00:00.000Z';
  const late = '2026-12-02T00:00:00.000Z';
  for (const key of ['first', 'off', 'second']) {
    const id = await externalSelectionFactId(learner, key);
    ids.push(id);
    const root = { kind: 'folder', id: key };
    const value = { id: key, root, active: key !== 'off', preset: 'storage', recipients: [], connectorId: descriptor.id };
    facts.set(id, { ref: { id, learner, rev: 2 }, type: externalSelectionType, value });
    for (const externalId of ['a', 'b', 'c', 'revoked']) {
      const sourceId = factId(String(rows.length).padStart(26, '0'));
      const data = {
        kind: 'external', sourceSelectionId: key, sourceSelectionEpoch: '2', sourceRoot: root, externalId,
        occurredAt: early, recordedAt: early, retentionPolicy: 'retained', originals: [],
        unit: { kind: 'capture', title: '笔记', blocks: [] },
      };
      facts.set(sourceId, { ref: { id: sourceId, learner, rev: 3 }, type: 'capture.source', value: data, purpose: ['storage'] });
      rows.push({ type: 'capture.source', id: sourceId, currentRev: 3, data });
      const selectionEpoch = externalId === 'c' ? '1' : '2';
      rows.push({ type: externalResourceObservationType, data: { sourceId, selectionEpoch, lastEditedTime: late } });
      rows.push({ type: externalResourceObservationType, data: { sourceId, selectionEpoch, lastEditedTime: early } });
    }
  }
  const sources = [{ pageId: 'b', lastEditedTime: late }, { pageId: 'a', lastEditedTime: late }, { pageId: 'c', lastEditedTime: early }];
  expect((await host.settings('library')).selections).toMatchObject([
    { selectionId: 'first', sources }, { selectionId: 'off', sources: [] }, { selectionId: 'second', sources },
  ]);
  expect(listRows).toHaveBeenCalledTimes(1);
});
