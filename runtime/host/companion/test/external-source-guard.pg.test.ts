import { expect, vi } from 'vitest';
import {
  EXTERNAL_SOURCE_DENIAL_LABEL, externalSourceDenialOwner, snapshotFactReaders, type Json, type Tick,
} from '@mangekyo/kernel/host-api';
import { recordLocalRead } from '../../../../kernel/src/work/effects.ts';
import { externalSelectionFactId, externalSelectionWitness } from '@mangekyo/module-capture/views/external-selection';
import { prepareExternalIngest } from '@mangekyo/module-capture/views/external-source';
import { captureSourceCommand, captureSourceType } from '@mangekyo/module-capture/views/source';
import { externalSourceRecipient } from '../../core/endpoint-kit.ts';
import {
  createExternalSourceReader, externalSourceSendBasis,
} from '../../core/external-source-host.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { externalTeachingRecipients, syncWorkspaceRouteAuthorization } from '../../core/settings.ts';
import { gardeningRoutePack, readGardeningEffects } from '../../knowledge/kb-gardening.ts';
import { openKnowledgeMaintenance } from '../../research/research-maintenance.ts';
import { loadStudioTestModules } from './modules.ts';
import { selectedSource } from './fixtures/selected-source.ts';
import { mockProviderSettings, openStudioTestConfig } from './fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import {
  conceptAsset, mutateFactAccess, seedLegacySelection, seedStudioFact, seedStudioFacts, studioPgTest,
} from './fixtures/studio-pg.ts';

for (const [after, access] of [
  [0, 'withdrawn'], [0, 'temporary-failure'], [2, 'withdrawn'], [3, 'withdrawn'], [4, 'unconfirmed'], [4, 'authorized'],
] as const) {
  studioPgTest(`MAN-545 自动编书在模型第 ${after} 次响应后复核外部摘录 ${access}`, async db => {
    const config = openStudioTestConfig('maintenance-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
    try {
      config.writeSettings(mockProviderSettings({ apiKey: '' }));
      await syncWorkspaceRouteAuthorization();
      const { connector, ingest } = await selectedSource(db, (await externalTeachingRecipients())[0]!.id);
      const [activity, content] = await loadStudioTestModules('activity', 'content');
      const topic = '保密公式';
      const grant = ['storage', 'teaching', 'background-research'];
      await seedStudioFacts(db, [
        [stableId('goal'), 'activity.studyGoal', { text: topic }, ['storage']],
        [stableId(topic), 'content.asset', conceptAsset(topic), grant],
        [stableId('单位'), 'content.asset', conceptAsset('单位'), grant],
      ]);
      const draft = {
        title: topic, summary: '测量时要先统一单位。', sourceIds: [ingest.id],
        sections: ['比较', '换算'].map(heading => ({
          heading, kind: 'explanation', body: '一米和一百厘米表示相同的长度。',
        })),
      };
      const readEvidenceCall = {
        role: 'assistant', content: '',
        tool_calls: [{
          id: 'tc-ext-1', type: 'function',
          function: { name: 'read_textbook_evidence', arguments: JSON.stringify({ ref: `${ingest.id}@1`, rev: 1 }) },
        }],
      };
      const replies: { finish_reason: string; message: Record<string, unknown> }[] = [
        { finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ shouldAct: false }) } },
        { finish_reason: 'tool_calls', message: readEvidenceCall },
        { finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({}) } },
        { finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(draft) } },
      ];
      const excerpts: boolean[] = [];
      using check = vi.spyOn(connector, 'confirmResourceAccess').mockImplementation(async () =>
        excerpts.length >= after ? access : 'authorized');
      using model = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
        excerpts.push(String(init?.body).includes(ingest.envelope.unit.blocks[0]!.body.text));
        return Response.json({ choices: [replies.shift()] });
      });
      const maintenance = openKnowledgeMaintenance(db, { activity, content, carePause: { paused: async () => false } });
      const result = await maintenance.run({ eventTrigger: 'goal_established' });
      expect(excerpts).toEqual(Array.from({ length: after }, (_, i) => i >= 2));
      if (!after) expect(result).toMatchObject({
        ran: false, reason: access === 'withdrawn' ? 'source_withdrawn' : 'source_unconfirmed',
      });
      expect(result.authoredTextbookPages).toBe(access === 'authorized' ? 1 : 0);
    } finally { config.close(); }
  });
}

studioPgTest('MAN-463 园艺建议先确认辅助来源，同一见证只查一次，授权变化后拒绝旧结果', async db => {
  const { externalHost, connector, grant, ingest } = await selectedSource(db);
  const [content, learner] = await loadStudioTestModules('content', 'learner');
  const route = gardeningRoutePack(db, { content, learner, carePause: { paused: async () => false } });
  await using http = await startStudioHttp(db, { routePacks: [route] });
  const scan = () => studioJsonApi(http.origin)('GET', '/api/kb/gardening');
  using remote = vi.spyOn(externalHost.registry, 'hasActiveRemote').mockReturnValue(false);
  using check = vi.spyOn(connector, 'confirmResourceAccess').mockResolvedValue('authorized');
  const host = studioHost(db);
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
});

studioPgTest('ExternalSourceGuard enforces recipient scoping, tombstones, and zero-leak revocation on next request', async db => {
  const { externalHost, connector, connectorId, grant, sendAs, pageId, blockId, recipientA, sel, ingest } = await selectedSource(db);
  const host = studioHost(db);
  const recipientB = 'studio:model:recipient-beta';

  const maySendA = externalSourceRecipient(recipientA), maySendB = externalSourceRecipient(recipientB);
  const readAs = (recipient: typeof maySendA) => host.snapshot(tx =>
    createExternalSourceReader(tx, { purpose: 'learning', recipient }).fact(ingest.id, { mode: 'following' }));
  const openedA = await readAs(maySendA);
  expect(openedA.ref.id).toBe(ingest.id);
  await expect(readAs(maySendB)).rejects.toThrow();

  const witness = [{ id: ingest.id, rev: openedA.ref.rev, epoch: openedA.accessEpoch, type: captureSourceType }];
  const sendBasis = (recipient: typeof maySendA) =>
    host.snapshot(tx => externalSourceSendBasis(tx, witness, recipient, undefined, 'learning'));
  expect(await sendBasis(maySendA)).toHaveLength(1);
  await expect(sendBasis(maySendB)).rejects.toThrow();

  {
    await using http = await startStudioHttp(db, { externalSources: externalHost });
    const api = studioJsonApi<Record<string, unknown>>(http.origin);
    expect(await api('GET', '/api/connectors')).toMatchObject({ status: 200, body: { connectors: expect.any(Array) } });
    expect((await api('GET', `/api/connectors/${connectorId}/status`)).status).toBe(200);
    expect(await api('GET', `/api/connectors/${connectorId}/settings`)).toMatchObject({
      status: 200, body: { watermark: expect.any(String), configured: expect.any(Boolean) },
    });
    expect((await api('GET', `/api/connectors/${connectorId}/sources/01ARZ3NDEKTSV4RRFFQ69G5FAV`)).status).toBe(404);
    if (connector.descriptor.legacyRoutePrefix) {
      expect((await api('GET', `${connector.descriptor.legacyRoutePrefix}/settings`)).status).toBe(404);
    }
  }

  await externalHost.mutate!(connectorId, 'revoke', {
    requestId: 'ext-revoke-01', deletionWatermark: '0', selectionId: 'ext-sel-1', expectedEpoch: '1',
  });
  await expect(readAs(maySendA)).rejects.toThrow();
  await expect(sendBasis(maySendA)).rejects.toThrow();
  const toolOut = await externalHost.readTool!(
    { sourceId: ingest.id, refresh: false }, 1,
    { purpose: 'learning', recipientId: recipientA, maySend: maySendA }, async () => {},
  );
  expect(toolOut.ok).toBe(false);
  if (!toolOut.ok) expect(['denied', 'withdrawn']).toContain(toolOut.kind);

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

  const ownerLegacy = stableId(`${connectorId}-access-denial`, 'ext-sel-2', '1');
  await host.lockedTx(async tx => {
    const deny = (ownerId: string, stepKey: string, label: string) => recordLocalRead(host.boundDb(tx),
      { learner: studioLearner, ownerKind: 'session', ownerId, stepKey, label, input: {} },
      async () => 'denied', async () => {});
    await deny(ownerLegacy, page2, `${connectorId}-access-denial`);
    await deny(externalSourceDenialOwner('ext-sel-1', '2'), pageId, EXTERNAL_SOURCE_DENIAL_LABEL);
  });
  await expect(externalHost.guard.readScope(studioLearner).read((tx, check) =>
    snapshotFactReaders(tx)('learning', maySendA, { guard: externalHost.guard, check }).fact(mode7Prep.id, { mode: 'following' }),
  )).rejects.toThrow();

  const legacySelType = `capture.${connectorId}Selection`;
  const legacySelFactId = await externalSelectionFactId(studioLearner, 'ext-sel-legacy', legacySelType);
  await host.lockedTx(tx =>
    seedLegacySelection(tx, '1' as Tick, legacySelFactId, legacySelType, 'ext-sel-legacy', stableId('legacy-sel-seed')));
  await expect(externalHost.clearConnectorLocal!(connectorId, 'rest')).resolves.toBeUndefined();
});
