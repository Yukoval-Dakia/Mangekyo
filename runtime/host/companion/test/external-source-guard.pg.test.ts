import { expect, vi } from 'vitest';
import {
  EXTERNAL_SOURCE_DENIAL_LABEL, externalSourceDenialOwner, snapshotFactReaders, type Db, type Json,
} from '@mangekyo/kernel/host-api';
import { recordLocalRead } from '../../../../kernel/src/work/effects.ts';
import { externalLearningReader, externalSelectionFactId, externalSelectionWitness } from '@mangekyo/module-capture/views/external-selection';
import { prepareExternalIngest } from '@mangekyo/module-capture/views/external-source';
import { captureSourceCommand, captureSourceType } from '@mangekyo/module-capture/views/source';
import { externalSourceRecipient } from '../../core/endpoint-kit.ts';
import {
  createExternalSourceReader, externalSourceSendBasis, openStudioExternalSourceHost,
} from '../../core/external-source-host.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { gardeningRoutePack, readGardeningEffects } from '../../knowledge/kb-gardening.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';

async function selectedSource(db: Db) {
  const mods = await loadStudioTestModules('capture', 'companion', 'content');
  const [capture] = mods;
  const externalHost = openStudioExternalSourceHost(db, capture);
  const connector = externalHost.registry.list().find(c => c.descriptor.kind === 'source')!;
  const connectorId = connector.descriptor.id;
  const { sendAs } = studioTestCommands(db, mods, 'ext-guard', 'storage');
  const pageId = '11111111-1111-1111-1111-111111111111';
  const blockId = '22222222-2222-2222-2222-222222222222';
  const recipientA = externalLearningReader.id;

  const sel = {
    learner: studioLearner,
    id: 'ext-sel-1',
    connectorId,
    selectionEpoch: '1',
    active: true,
    root: { kind: 'page' as const, id: pageId },
    preset: 'learning' as const,
    recipients: [{ id: recipientA, purpose: 'learning' }],
    continuity: [{ id: studioLearner, purpose: 'storage', sinceEpoch: '1' }, { id: recipientA, purpose: 'learning', sinceEpoch: '1' }],
  };
  const grant = (expectedEpoch: string, selection = sel) => externalHost.mutate!(connectorId, 'grant', {
    requestId: `grant-${selection.id}-${expectedEpoch}`, deletionWatermark: '0', selectionId: selection.id, expectedEpoch,
    root: selection.root, preset: selection.preset, recipients: selection.recipients,
  });
  await grant('0');
  const ingest = await prepareExternalIngest(sel, {
    root: sel.root,
    dispatch: externalSelectionWitness(sel),
    resourceId: pageId,
    title: '外部受控笔记',
    lastEditedTime: '2026-12-01T08:00:00.000Z',
    blocks: [{ id: blockId, parentId: null, text: '保密公式 E=mc^2', body: { type: 'paragraph', data: {} } }],
  }, '2026-12-01T08:00:00.000Z', connectorId);
  await sendAs(captureSourceCommand, 'ingest-1', ingest as unknown as Json, 'learner', 'storage');
  return { externalHost, connector, connectorId, grant, sendAs, pageId, blockId, recipientA, sel, ingest };
}

studioPgTest('MAN-463 园艺建议先确认辅助来源，同一见证只查一次，授权变化后拒绝旧结果', async db => {
  const { externalHost, connector, grant, ingest } = await selectedSource(db);
  const [content, learner] = await loadStudioTestModules('content', 'learner');
  const route = gardeningRoutePack(db, { content, learner, carePause: { paused: async () => false } });
  const http = await startStudioHttp(db, { routePacks: [route] });
  const scan = () => studioJsonApi(http.origin)('GET', '/api/kb/gardening');
  const remote = vi.spyOn(externalHost.registry, 'hasActiveRemote').mockReturnValue(false);
  const check = vi.spyOn(connector, 'confirmResourceAccess').mockResolvedValue('authorized');
  const host = studioHost(db);
  try {
    expect((await scan()).status).toBe(200);
    expect(check).not.toHaveBeenCalled();
    remote.mockReturnValue(true);
    expect((await scan()).status).toBe(200);
    expect(check).toHaveBeenCalledTimes(1);
    const basis = [{ id: ingest.id, rev: 1, epoch: '0', type: captureSourceType }];
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      for (const id of ['left', 'right']) await seedStudioFact(tx, tick, stableId(id), 'content.asset',
        { kind: 'concept', title: '受控概念', blocks: [], basis }, ['storage']);
    }));
    check.mockResolvedValueOnce('temporary-failure');
    expect(await scan()).toMatchObject({ status: 503, body: { code: 'external_source_unconfirmed' } });
    expect(await scan()).toMatchObject({ status: 200, body: { yellow: [{ proposalKind: 'merge_duplicate_concepts' }] } });
    expect(check).toHaveBeenCalledTimes(3);
    check.mockResolvedValueOnce('withdrawn');
    const denied = await scan();
    expect(denied).toMatchObject({ status: 200, body: { yellow: [] } });
    expect(JSON.stringify(denied.body)).not.toContain('受控概念');
    for (const change of [() => grant('1'), () => mutateFactAccess(db, ingest.id, { bumpEpoch: true })]) {
      check.mockImplementationOnce(async () => {
        await change();
        return 'authorized';
      });
      expect(await scan()).toMatchObject({ status: 503, body: { code: 'external_source_unchecked' } });
    }
    expect(await host.snapshot(readGardeningEffects)).toMatchObject({ decisions: [], green: [] });
  } finally {
    check.mockRestore();
    remote.mockRestore();
    await http.close();
  }
});

studioPgTest('ExternalSourceGuard enforces recipient scoping, tombstones, and zero-leak revocation on next request', async db => {
  const { externalHost, connector, connectorId, grant, sendAs, pageId, blockId, recipientA, sel, ingest } = await selectedSource(db);
  const host = studioHost(db);
  const recipientB = 'studio:model:recipient-beta';

  // 1. Recipient A can read; unauthorized recipient B is denied immediately.
  const maySendA = externalSourceRecipient(recipientA);
  const maySendB = externalSourceRecipient(recipientB);
  const openedA = await host.snapshot(tx =>
    createExternalSourceReader(tx, { purpose: 'learning', recipient: maySendA }).fact(ingest.id, { mode: 'following' }),
  );
  expect(openedA.ref.id).toBe(ingest.id);
  await expect(host.snapshot(tx =>
    createExternalSourceReader(tx, { purpose: 'learning', recipient: maySendB }).fact(ingest.id, { mode: 'following' }),
  )).rejects.toThrow();

  // Model dispatch witness basis succeeds for A and rejects B.
  const witness = [{ id: ingest.id, rev: openedA.ref.rev, epoch: openedA.accessEpoch, type: captureSourceType }];
  expect(await host.snapshot(tx => externalSourceSendBasis(tx, witness, maySendA, undefined, 'learning'))).toHaveLength(1);
  await expect(host.snapshot(tx => externalSourceSendBasis(tx, witness, maySendB, undefined, 'learning'))).rejects.toThrow();

  // 2. Canonical connector discovery, settings, and missing-source behavior.
  const { origin, close } = await startStudioHttp(db, { externalSources: externalHost });
  try {
    const api = studioJsonApi<Record<string, unknown>>(origin);
    const list = await api('GET', '/api/connectors');
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.connectors)).toBe(true);
    const statusRes = await api('GET', `/api/connectors/${connectorId}/status`);
    expect(statusRes.status).toBe(200);
    const settings = await api('GET', `/api/connectors/${connectorId}/settings`);
    expect(settings.status).toBe(200);
    expect(typeof settings.body.watermark).toBe('string');
    expect(typeof settings.body.configured).toBe('boolean');
    const missing = await api('GET', `/api/connectors/${connectorId}/sources/01ARZ3NDEKTSV4RRFFQ69G5FAV`);
    expect(missing.status).toBe(404);
    if (connector.descriptor.legacyRoutePrefix) {
      const aliasSettings = await api('GET', `${connector.descriptor.legacyRoutePrefix}/settings`);
      expect(aliasSettings.status).toBe(404);
    }
  } finally {
    await close();
  }

  // 3. Revoke selection -> ZERO leakage on the VERY NEXT fact reader snapshot, model sendBasis, and readTool!
  await externalHost.mutate!(connectorId, 'revoke', {
    requestId: 'ext-revoke-01',
    deletionWatermark: '0',
    selectionId: 'ext-sel-1',
    expectedEpoch: '1',
  });
  await expect(host.snapshot(tx =>
    createExternalSourceReader(tx, { purpose: 'learning', recipient: maySendA }).fact(ingest.id, { mode: 'following' }),
  )).rejects.toThrow();
  await expect(host.snapshot(tx => externalSourceSendBasis(tx, witness, maySendA, undefined, 'learning'))).rejects.toThrow();
  const toolOut = await externalHost.readTool!(
    { sourceId: ingest.id, refresh: false },
    1,
    { purpose: 'learning', recipientId: recipientA, maySend: maySendA },
    async () => {},
  );
  expect(toolOut.ok).toBe(false);
  if (!toolOut.ok) expect(['denied', 'withdrawn']).toContain(toolOut.kind);

  // 4. Mode 7 (external_block) in createIngestionPipeline + real pre-MAN-5 tombstone & legacy selection disconnect.
  const page2 = '33333333-3333-3333-3333-333333333333';
  const sel2 = { ...sel, id: 'ext-sel-2', root: { kind: 'page' as const, id: page2 } };
  await grant('0', sel2);
  const mode7Prep = await prepareExternalIngest(sel2, {
    root: sel2.root, dispatch: externalSelectionWitness(sel2), resourceId: page2, title: 'Mode7 外部笔记',
    lastEditedTime: '2026-12-01T09:00:00.000Z',
    blocks: [{ id: blockId, parentId: null, text: 'Mode7 保密文本', body: { type: 'paragraph', data: {} } }],
  }, '2026-12-01T09:00:00.000Z', connectorId);
  const receipt = await sendAs(captureSourceCommand, 'mode7-req-01', mode7Prep as unknown as Json, 'learner', 'storage');
  expect(receipt.wrote).toContainEqual(expect.objectContaining({ id: mode7Prep.id }));

  // Seed REAL pre-MAN-5 legacy tombstone hashed with stableId(`${connectorId}-access-denial`, ...) -> ZERO leakage!
  const ownerLegacy = stableId(`${connectorId}-access-denial`, 'ext-sel-2', '1');
  await host.lockedTx(async tx => {
    await recordLocalRead(host.boundDb(tx), { learner: studioLearner, ownerKind: 'session', ownerId: ownerLegacy, stepKey: page2, label: `${connectorId}-access-denial`, input: {} }, async () => 'denied', async () => {});
    await recordLocalRead(host.boundDb(tx), { learner: studioLearner, ownerKind: 'session', ownerId: externalSourceDenialOwner('ext-sel-1', '2'), stepKey: pageId, label: EXTERNAL_SOURCE_DENIAL_LABEL, input: {} }, async () => 'denied', async () => {});
  });
  await expect(externalHost.guard.readScope(studioLearner).read((tx, check) =>
    snapshotFactReaders(tx)('learning', maySendA, { guard: externalHost.guard, check }).fact(mode7Prep.id, { mode: 'following' }),
  )).rejects.toThrow();

  // Seed pre-MAN-5 legacy capture.<connectorId>Selection row -> clearConnectorLocal revokes it cleanly without crashing.
  const legacySelType = `capture.${connectorId}Selection`;
  const legacySelFactId = await externalSelectionFactId(studioLearner, 'ext-sel-legacy', legacySelType);
  await host.lockedTx(async tx => {
    const legacyData = JSON.stringify({
      id: 'ext-sel-legacy', root: { kind: 'page', id: '44444444-4444-4444-4444-444444444444' },
      preset: 'storage', recipients: [], active: true,
      continuity: [{ id: studioLearner, purpose: 'storage', sinceEpoch: '1' }],
    });
    await tx.insert('facts', {
      learner_id: studioLearner, id: legacySelFactId, type: legacySelType, current_rev: 1,
      access_epoch: 0, purpose: ['storage'], sticky: true, retracted_rev: null, created_tick: 1, changed_tick: 1,
    });
    await tx.insert('fact_revs', {
      learner_id: studioLearner, fact_id: legacySelFactId, rev: 1, data: legacyData,
      purpose: ['storage'], sticky: true, source_derivation_id: null, kind: 'value', author: 'learner', command_id: stableId('legacy-sel-seed'), tick: 1, corrects_rev: null,
    });
  });
  await expect(externalHost.clearConnectorLocal!(connectorId, 'rest')).resolves.toBeUndefined();
});
