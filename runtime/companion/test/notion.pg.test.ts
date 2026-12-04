import { expect } from 'vitest';
import type { FactChange } from '../../../kernel/src/commands/contracts.ts';
import { createCommandHandler } from '../../../kernel/src/commands/handle.ts';
import { createCommandReadContext } from '../../../kernel/src/commands/reads.ts';
import { commandId, factId, type Revision } from '../../../kernel/src/declarations/ids.ts';
import type { Json } from '../../../kernel/src/declarations/types.ts';
import { notionSelectionWitness, readNotionSelection } from '../../../modules/capture/notion-selection.ts';
import { notionBlockDeriver, notionBlockSlot, notionBlockWorkKey, prepareNotionIngest } from '../../../modules/capture/notion-source.ts';
import { captureSourceCommand, captureSourceType } from '../../../modules/capture/source.ts';
import { createStudioCommandHooks } from '../../host-core/command-hooks.ts';
import { notionModelRecipient, slotType as teachingSlotType, stableId, studioLearner } from '../../host-core/identity.ts';
import { openStudioNotion, readStudioNotionSource } from '../../knowledge/notion.ts';
import { loadStudioTestModule } from './modules.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { seedDerivationSlot, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';

studioPgTest('binds the Notion settings receipt to the command and current generation', async db => {
  const host = openStudioNotion(db, await loadStudioTestModule('capture'));
  const target = { requestId: 'settings-first', deletionWatermark: '0', selectionId: 'course', expectedEpoch: '0' };
  const grant = { ...target, root: { kind: 'page', id: '00000000000000000000000000000001' }, preset: 'storage', recipients: [] };
  const first = await host.mutate('grant', grant);
  expect(await host.mutate('grant', grant)).toEqual(first);
  await expect(host.mutate('grant', { ...grant, preset: 'learning' })).rejects.toMatchObject({ status: 409 });
  await expect(host.mutate('grant', { ...grant, requestId: 'settings-temp', preset: 'temporary' })).rejects.toMatchObject({ status: 422 });
  expect(await host.mutate('revoke', { ...target, requestId: 'settings-revoke', expectedEpoch: '1' })).toMatchObject({ active: false, epoch: '2' });
  await expect(host.mutate('grant', grant)).rejects.toMatchObject({ status: 409 });
  expect((await host.settings()).selections).toMatchObject([{ active: false, sources: [] }]);
});

studioPgTest('propagates afterFactsChanged, recipient-scoped selection invalidation, and source retract block retirement', async db => {
  const config = openStudioTestConfig('mangekyo-notion-pg-');
  const baseUrl = 'https://model.example/v1';
  const provider = (id: string, model: string) => ({ id, label: id, baseUrl, protocol: 'openai' as const, model, reasoningEffort: 'high', apiKey: 'test', credentialRevision: 'cred-1' });
  const route = (revision: string) => ({ enabled: true, baseUrl, protocol: 'openai', revision, credentialRevision: 'cred-1' });
  try {
    config.writeSettings({ version: 2, activeProviderId: 'alpha', allowSearch: false, mcpServers: [], providers: [provider('alpha', 'm-a'), provider('beta', 'm-b')] });
    config.writeAccess({ version: 1, routes: { alpha: route('rev-a'), beta: route('rev-b') } });
    const capture = await loadStudioTestModule('capture');
    const received: FactChange[] = [];
    const host = openStudioNotion(db, capture, async (_tx, _tick, changes) => { received.push(...changes); });
    const reader = { id: 'studio:learning-reader', purpose: 'learning' };
    const modelA = { id: notionModelRecipient('alpha', baseUrl, 'openai', 'm-a', 'rev-a'), purpose: 'teaching' };
    const modelB = { id: notionModelRecipient('beta', baseUrl, 'openai', 'm-b', 'rev-b'), purpose: 'teaching' };
    const [page1, page2, block1, block2] = ['1', '2', '3', '4'].map(n => `00000000-0000-0000-0000-00000000000${n}`) as [string, string, string, string];
    await host.mutate('grant', { requestId: 'notion-grant-1', deletionWatermark: '0', selectionId: 'course', expectedEpoch: '0',
      root: { kind: 'page', id: page1 }, preset: 'learning', recipients: [reader, modelA, modelB] });
    expect(received.at(-1)).toMatchObject({ factType: 'capture.notionSelection', kind: 'create' });
    const ingest = async (pageId: string, key: string) => {
      const sel = (await db.snapshot({ learner: studioLearner }, tx => readNotionSelection(createCommandReadContext(tx, 'storage'), studioLearner, 'course')))!;
      const payload = await prepareNotionIngest(sel, { root: sel.root, dispatch: notionSelectionWitness(sel), pageId, title: '微积分', lastEditedTime: '2026-11-21T08:00:00.000Z',
        blocks: [block1, block2].map(id => ({ id, parentId: null, text: `要点 ${id}`, body: { type: 'paragraph', data: {} } })) }, '2026-11-21T08:00:00.000Z');
      await createCommandHandler(db, { modules: [capture], hooks: createStudioCommandHooks() })({ learner: studioLearner, actor: 'companion', purpose: 'storage',
        id: commandId(stableId('ingest', key)), type: captureSourceCommand, input: { ...payload, purpose: ['storage', 'learning', 'teaching'] } as unknown as Json });
      return payload.id;
    };
    const src1 = await ingest(page1, 'p1');
    const [turnA, turnB, derA, derB, derRead, derStore, workA, workB, workRead] =
      ['tA', 'tB', 'dA', 'dB', 'dR', 'dS', 'wA', 'wB', 'wR'].map(tag => stableId('npg', tag)) as [string, string, string, string, string, string, string, string, string];
    const b1Key = notionBlockWorkKey({ id: src1, rev: 1 as Revision, accessEpoch: '0', blockId: block1 });
    const b2Key = notionBlockWorkKey({ id: src1, rev: 1 as Revision, accessEpoch: '0', blockId: block2 });
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      const mkManifest = (purpose: string) => ({ version: 1, learner: studioLearner, purpose, gatherTick: tick, inputs: [{ kind: 'fact', id: src1, rev: 1, accessEpoch: '0', mode: 'pinned' }] });
      for (const [id, providerId, model, workspaceRevision] of [[turnA, 'alpha', 'm-a', 'rev-a'], [turnB, 'beta', 'm-b', 'rev-b']] as const)
        await seedStudioFact(tx, tick, id, 'activity.studyTurn', { providerId, baseUrl, protocol: 'openai', model, workspaceRevision }, ['teaching'], { commandId: stableId('cmd', id) });
      for (const [id, slotType, slotKey, purpose, scope] of [
        [derA, teachingSlotType, turnA, 'teaching', {}], [derB, teachingSlotType, turnB, 'teaching', {}],
        [derRead, notionBlockSlot, b1Key, 'learning', { purpose: 'learning', recipientId: reader.id }],
        [derStore, 'test.storage', src1, 'storage', { purpose: 'storage', recipientId: studioLearner }],
      ] as const) await seedDerivationSlot(tx, tick, { id, slotType, slotKey, deriver: 'test', value: {}, manifest: mkManifest(purpose), scopeKeys: JSON.stringify(scope), pending: 'none' });
      for (const [id, slotKey, scope, purpose] of [
        [workA, b2Key, { purpose: 'teaching', recipientId: modelA.id }, 'teaching'],
        [workB, stableId('wb'), { purpose: 'teaching', recipientId: modelB.id }, 'teaching'],
        [workRead, stableId('wr'), { purpose: 'learning', recipientId: reader.id }, 'learning'],
      ] as const) {
        const slotType = slotKey === b2Key ? notionBlockSlot : 'test.work';
        await tx.insert('slot_state', { learner_id: studioLearner, slot_type: slotType, slot_key: slotKey, pending: 'queued', scope_keys: JSON.stringify(scope), changed_tick: tick });
        await tx.insert('work', { learner_id: studioLearner, id, slot_type: slotType, slot_key: slotKey, deriver: notionBlockDeriver, state: 'ready', generation: 1, requested_tick: tick, execution_ref: stableId('ex', id), gather_manifest: slotKey === b2Key ? null : JSON.stringify(mkManifest(purpose)) });
      }
    }));
    const states = () => db.snapshot({ learner: studioLearner }, async tx => ({
      der: Object.fromEntries((await tx.query<{ id: string; lifecycle: string }>('SELECT id, lifecycle FROM derivations WHERE learner_id=$1', [studioLearner])).rows.map(r => [r.id, r.lifecycle])),
      work: Object.fromEntries((await tx.query<{ id: string; state: string }>('SELECT id, state FROM work WHERE learner_id=$1', [studioLearner])).rows.map(r => [r.id, r.state])),
    }));
    const canRead = (id: string, use: { id: string; purpose: string }) => db.snapshot({ learner: studioLearner }, tx =>
      readStudioNotionSource(tx, factId(id), { mode: 'following' }, { purpose: use.purpose, recipientId: use.id, maySend: () => true }));
    await host.mutate('revoke', { requestId: 'notion-revoke-a', deletionWatermark: '0', selectionId: 'course', expectedEpoch: '1', recipient: modelA });
    expect(received.at(-1)).toMatchObject({ factType: 'capture.notionSelection', kind: 'correct' });
    expect(await states()).toEqual({ der: { [derA]: 'stale', [derB]: 'effective', [derRead]: 'effective', [derStore]: 'effective' }, work: { [workA]: 'cancelled', [workB]: 'ready', [workRead]: 'ready' } });
    await expect(canRead(src1, modelA)).rejects.toThrow();
    await expect(canRead(src1, modelB)).resolves.toMatchObject({ ref: { id: src1 } });
    await expect(canRead(src1, reader)).resolves.toMatchObject({ ref: { id: src1 } });
    await host.mutate('grant', { requestId: 'notion-grant-root', deletionWatermark: '0', selectionId: 'course', expectedEpoch: '2', root: { kind: 'page', id: page2 }, preset: 'learning', recipients: [reader, modelB] });
    expect(await states()).toEqual({ der: { [derA]: 'stale', [derB]: 'stale', [derRead]: 'stale', [derStore]: 'stale' }, work: { [workA]: 'cancelled', [workB]: 'cancelled', [workRead]: 'cancelled' } });
    await expect(canRead(src1, modelB)).rejects.toThrow();
    await expect(canRead(src1, { id: studioLearner, purpose: 'storage' })).rejects.toThrow();

    const src2 = await ingest(page2, 'p2');
    const [dBlock1, dDownstream, wReady, wBlocked] = ['db1', 'ddown', 'wr2', 'wb2'].map(tag => stableId('ret', tag)) as [string, string, string, string];
    const s2b1 = notionBlockWorkKey({ id: src2, rev: 1 as Revision, accessEpoch: '0', blockId: block1 });
    const s2b2 = notionBlockWorkKey({ id: src2, rev: 1 as Revision, accessEpoch: '0', blockId: block2 });
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedDerivationSlot(tx, tick, { id: dBlock1, slotType: notionBlockSlot, slotKey: s2b1, deriver: notionBlockDeriver, value: {}, pending: 'none',
        manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [{ kind: 'fact', id: src2, rev: 1, accessEpoch: '0', mode: 'pinned' }] } });
      await seedDerivationSlot(tx, tick, { id: dDownstream, slotType: 'test.down', slotKey: 'k', deriver: 'test', value: {}, pending: 'none',
        manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [{ kind: 'slot', slotType: notionBlockSlot, slotKey: s2b1, derivationId: dBlock1, mode: 'pinned' }] } });
      await tx.insert('slot_state', { learner_id: studioLearner, slot_type: notionBlockSlot, slot_key: s2b2, pending: 'queued', scope_keys: '{}', changed_tick: tick });
      for (const [id, slot_key, state] of [[wReady, s2b2, 'ready'], [wBlocked, s2b1, 'blocked']] as const)
        await tx.insert('work', { learner_id: studioLearner, id, slot_type: notionBlockSlot, slot_key, deriver: notionBlockDeriver, state, generation: 1, requested_tick: tick, execution_ref: stableId('ex', id) });
    }));
    const beforeCount = received.length;
    const retractReq = { requestId: 'notion-retract-src2', deletionWatermark: '0', selectionId: 'course', expectedEpoch: '3', expectedRev: 1, accessEpoch: '0' };
    const retracted = await host.mutate('retract', retractReq, src2);
    expect(retracted).toEqual({ id: src2, rev: 2, accessEpoch: '1', retracted: true });
    expect(await host.mutate('retract', retractReq, src2)).toEqual(retracted);
    expect(received.slice(beforeCount)).toMatchObject([{ factType: captureSourceType, kind: 'retract', ref: { id: src2, rev: 2 } }]);
    expect(await states()).toMatchObject({ der: { [dBlock1]: 'stale', [dDownstream]: 'stale' }, work: { [wReady]: 'cancelled', [wBlocked]: 'cancelled' } });
    await expect(canRead(src2, { id: studioLearner, purpose: 'storage' })).rejects.toThrow();
  } finally {
    config.close();
  }
});
