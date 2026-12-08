import { describe, expect, it } from 'vitest';
import { withLearnerDatabase } from '../test/learner-database.ts';
import {
  commandId, cosineSimilarity, createBusScope, createCommandHandler, createPropagationHooks, defineCommand, defineFact,
  defineModule, deriveDeclarationSurface, factId, learnerId, listPendingProposals, rrfFuse, stableId,
  type FactSnapshot, type JsonObject, type Revision,
} from './index.ts';
import type { LoadedModule } from './loader.ts';

const learner = learnerId(stableId('bus-test', 'learner')), rev1 = 1 as Revision;
const [idA, idB, idC, idEdge1, idEdge2] = ['a', 'b', 'c', 'edge-1', 'edge-2'].map(k => factId(stableId('bus-test', k))) as [ReturnType<typeof factId>, ReturnType<typeof factId>, ReturnType<typeof factId>, ReturnType<typeof factId>, ReturnType<typeof factId>];
const itemFact = defineFact({ type: 'bus.item', schema: { parse: (v: unknown) => v as JsonObject } });
const edgeFact = defineFact({ type: 'bus.edge', schema: { parse: (v: unknown) => v as JsonObject } });
const knowledgeEdgeFact = defineFact({ type: 'content.knowledgeEdge', schema: edgeFact.schema });
const saveItem = defineCommand({ type: 'bus.saveItem', requiredPurpose: 'teaching', destructive: false, schema: { parse: (v: unknown) => v as { id: string; data: JsonObject; expectedRev?: Revision } }, write: (_c, i) => [i.expectedRev ? { kind: 'revise', id: factId(i.id), expectedRev: i.expectedRev, data: i.data } : { kind: 'create', id: factId(i.id), factType: itemFact.type, purpose: ['teaching'], data: i.data }] });
const saveEdge = defineCommand({ type: 'bus.saveEdge', requiredPurpose: 'teaching', destructive: false, schema: { parse: (v: unknown) => v as JsonObject & { id: string } }, write: (_c, { id, ...data }) => [{ kind: 'create', id: factId(id), factType: 'sourceUses' in data ? knowledgeEdgeFact.type : edgeFact.type, purpose: ['teaching'], data }] });
const retractItem = defineCommand({ type: 'bus.retractItem', requiredPurpose: 'teaching', destructive: true, schema: { parse: (v: unknown) => v as { id: string; expectedRev: Revision } }, write: (_c, i) => [{ kind: 'retract', id: factId(i.id), expectedRev: i.expectedRev }] });
const setPurpose = defineCommand({ type: 'bus.setPurpose', requiredPurpose: 'teaching', destructive: true, schema: { parse: (v: unknown) => v as { id: string; expectedRev: Revision; purpose: string[] } }, write: (_c, { id, ...i }) => [{ kind: 'set_purpose', id: factId(id), ...i }] });
const busMod: LoadedModule = {
  definition: defineModule({ name: 'bus-test' }),
  facts: new Map([[itemFact.type, itemFact], [edgeFact.type, edgeFact], [knowledgeEdgeFact.type, knowledgeEdgeFact]]),
  commands: new Map<string, Record<string, unknown>>([[saveItem.type, saveItem], [saveEdge.type, saveEdge], [retractItem.type, retractItem], [setPurpose.type, setPurpose]]),
  slots: new Map(), derivers: new Map(),
};
const cmd = (name: string) => commandId(stableId('bus-test-command', name));
const presets = new Map([['full' as const, (fact: FactSnapshot) => ({ id: fact.ref.id, data: fact.value })]]);

describe('Wave G1 unified kernel bus and declaration surface', () => {
  it('ranks authorized results, expands two hops, opens a handle and reports mutation outcomes', async () => {
    await withLearnerDatabase(learner, async db => {
      const handle = createCommandHandler(db, { modules: [busMod], hooks: createPropagationHooks([]) });
      const bus = createBusScope({ db, learner }, { actor: 'companion', purpose: 'teaching', defaultPreset: 'full', presets, maySend: () => true }, handle);
      const write = (name: string, type: string, input: JsonObject) => handle({ learner, actor: 'learner', purpose: 'teaching', id: cmd(name), type, input });
      await write('a', saveItem.type, { id: idA, data: { title: '二次函数顶点公式', embedding: [1, 0], stickyOverrides: { draft: 'learner-sticky' } } });
      await write('b', saveItem.type, { id: idB, data: { title: '配方法推导', embedding: [0.8, 0.2], solution: 'secret-answer' } });
      await write('c', saveItem.type, { id: idC, data: { title: '大体积材料', body: 'x'.repeat(2600), embedding: [0, 1] } });
      await write('edge-1', saveEdge.type, { id: idEdge1, from_ref: idA, to_ref: idB, kind: 'prerequisite' });
      await write('edge-2', saveEdge.type, { id: idEdge2, from_ref: idB, to_ref: idC, kind: 'tests' });

      const fused = rrfFuse([[idA, idB], [idB, idC]]);
      expect(fused.get(idB)).toBeGreaterThan(fused.get(idC)!);
      const queried = await bus.query({ types: [itemFact.type], textQuery: '二次函数', vector: [0.9, 0.1], edgeHop: { fromIds: [idA], edgeType: edgeFact.type, maxHops: 2 }, spoilerFilter: f => f.ref.id !== idB });
      expect([queried.items.map(i => i.id), queried.expandedWitnesses]).toEqual([[idA, idC], undefined]);

      const resolved = await bus.resolve([{ id: idA, mode: 'following' }, { id: idC, mode: 'following' }], 'full', { expandEdges: { edgeType: edgeFact.type, hops: 2 }, overlay: () => ({ draft: 'ai-draft' }), materializeThresholdBytes: 2048 });
      expect(resolved.items).toMatchObject([{ id: idA, overlay: { draft: 'learner-sticky' } }]);
      expect(resolved.expandedWitnesses?.map(w => w.id)).toEqual(expect.arrayContaining([idB, idEdge1, idEdge2]));
      const handles = Object.values(resolved.handles ?? {});
      expect(handles).toHaveLength(1);
      expect(await bus.openHandle!(handles[0]!.handle)).toMatchObject({ id: idC, type: itemFact.type });

      expect(await bus.mutateSafe!({ id: cmd('red'), type: retractItem.type, autonomyTier: 3, input: { id: idB, expectedRev: 1 } })).toMatchObject({ ok: true, autonomy: 'red', confirmationRequired: true });
      expect(await bus.mutateSafe!({ id: cmd('yellow'), type: retractItem.type, input: { id: idB, expectedRev: 1 } })).toMatchObject({ ok: true, autonomy: 'yellow', receipt: { state: 'proposed' } });
      expect(await bus.mutateSafe!({ id: cmd('conflict'), type: saveItem.type, targetId: idA, expectedRev: 2 as Revision, input: { id: idA, expectedRev: 2, data: { title: 'overwrite' } } })).toMatchObject({ ok: false, code: 'version_conflict' });
      const missing = factId(stableId('bus-test', 'missing'));
      expect(await bus.mutateSafe!({ id: cmd('missing'), type: saveItem.type, targetId: missing, expectedRev: rev1, input: {} })).toMatchObject({ ok: false, code: 'not_found', next: { tool: 'open_learning', args: { refs: [missing] } }, candidates: [] });

      await write('retract-c', retractItem.type, { id: idC, expectedRev: rev1 });
      expect(await bus.openHandle!(handles[0]!.handle)).toBeUndefined();
      const surface = deriveDeclarationSurface([busMod]);
      expect(surface.catalog().commands.map(c => c.type)).toContain(saveItem.type);
      expect(surface.toToolCatalog().some(t => t.commandType === saveItem.type)).toBe(true);
    }, { postgres: false });
  });

  it.each([
    { shape: 'sourceUses', changed: 'support', edgeType: knowledgeEdgeFact.type },
    { shape: 'basis', changed: 'support', edgeType: edgeFact.type },
    { shape: 'basis', changed: 'endpoint', edgeType: edgeFact.type },
  ])('rechecks $shape when $changed access changes', async ({ shape, changed, edgeType }) => {
    await withLearnerDatabase(learner, async db => {
      const handle = createCommandHandler(db, { modules: [busMod], hooks: createPropagationHooks([]) });
      const bus = createBusScope({ db, learner }, { actor: 'companion', purpose: 'teaching', defaultPreset: 'full', presets, maySend: () => true }, handle);
      const write = async (name: string, type: string, input: JsonObject) => expect(await handle({ learner, actor: 'learner', purpose: 'teaching', id: cmd(name), type, input })).toMatchObject({ state: 'done' });
      const sourceUse = (id: string) => ({ id, rev: rev1, accessEpoch: '0' });
      for (const [name, id] of [['from', idA], ['to', idB], ['support', idC]] as const) await write(name, saveItem.type, { id, data: { title: name } });
      const from = { kind: 'concept', sourceUse: sourceUse(idA) }, to = { kind: 'concept', sourceUse: sourceUse(idB) };
      const support = { ...sourceUse(idC), learner, type: itemFact.type, mode: 'pinned' };
      await write('edge', saveEdge.type, { id: idEdge1, kind: 'prerequisite', ...(shape === 'sourceUses' ? { from, to, scope: '', sourceUses: [from.sourceUse, to.sourceUse, sourceUse(idC)] } : { from_ref: from, to_ref: to, basis: [support] }) });
      const query = () => bus.query({ types: [itemFact.type], edgeHop: { fromIds: [idA], edgeType } });
      const resolve = () => bus.resolve([{ id: idA, mode: 'following' }], 'full', { expandEdges: { edgeType } });
      const queried = await query();
      expect(queried.items.map(i => i.id)).toEqual([idB]);
      expect(queried.expandedWitnesses).toContainEqual(support);
      expect((await resolve()).expandedWitnesses).toContainEqual(support);
      expect(await bus.query({ types: [itemFact.type], edgeHop: { fromIds: [idA], edgeType }, spoilerFilter: f => f.ref.id !== idC })).toEqual({ items: [], witnesses: [] });

      await write('change-access', setPurpose.type, { id: changed === 'support' ? idC : idB, expectedRev: rev1, purpose: changed === 'support' ? ['storage'] : ['storage', 'teaching'] });
      expect((await bus.resolve([idA, idB].map(id => ({ id, mode: 'following' as const })), 'full')).items.map(i => i.id)).toEqual([idA, idB]);
      expect([await query(), (await resolve()).expandedWitnesses]).toEqual([{ items: [], witnesses: [] }, []]);
      if (changed === 'support') {
        await write('restore-support', setPurpose.type, { id: idC, expectedRev: 2, purpose: ['teaching'] });
        expect((await bus.resolve([{ id: idC, mode: 'following' }], 'full')).witnesses[0]?.accessEpoch).toBe('2');
        expect([await query(), (await resolve()).expandedWitnesses]).toEqual([{ items: [], witnesses: [] }, []]);
      }
    }, { postgres: false });
  });

  it('finds text matches after the first 400 readable facts', async () => {
    await withLearnerDatabase(learner, async db => {
      const items = Array.from({ length: 406 }, (_, i) => ({ id: factId(String(i + 1).padStart(26, '0')), title: i === 404 ? 'quartz' : 'ordinary' }));
      const seedItems = defineCommand({ type: 'bus.seedItems', requiredPurpose: 'teaching', destructive: false, schema: { parse: () => ({}) }, write: () => items.map(({ id, title }) => ({ kind: 'create' as const, id, factType: itemFact.type, purpose: ['teaching'], data: { title } })) });
      const handle = createCommandHandler(db, { modules: [{ ...busMod, commands: new Map([[seedItems.type, seedItems]]) }], hooks: createPropagationHooks([]) });
      expect(await handle({ learner, actor: 'learner', purpose: 'teaching', id: cmd('seed'), type: seedItems.type, input: {} })).toMatchObject({ state: 'done', wrote: { length: 406 } });
      const bus = createBusScope({ db, learner }, { actor: 'companion', purpose: 'teaching', defaultPreset: 'full', presets, maySend: () => true }, handle);
      expect((await bus.query({ types: [itemFact.type], textQuery: 'quartz', limit: 1 })).items.map(i => i.id)).toEqual([items[404]!.id]);
    }, { postgres: false });
  });

  it('uses retrieval_index for indexed types (CJK, prefix, mid-word) while still finding unindexed facts and exports cosineSimilarity', async () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([1, Number.NaN], [1, 0])).toBe(0);
    const assetFact = defineFact({ type: 'content.asset', schema: { parse: (v: unknown) => v as JsonObject } });
    const saveAsset = defineCommand({
      type: 'bus.saveAsset', requiredPurpose: 'teaching', destructive: false,
      schema: { parse: (v: unknown) => v as { id: string; data: JsonObject } },
      write: (_c, i) => [{ kind: 'create', id: factId(i.id), factType: assetFact.type, purpose: ['teaching'], data: i.data }],
    });
    const mod: LoadedModule = { ...busMod, facts: new Map([[assetFact.type, assetFact]]), commands: new Map([[saveAsset.type, saveAsset]]) };
    await withLearnerDatabase(learner, async db => {
      const handle = createCommandHandler(db, { modules: [mod], hooks: createPropagationHooks([]) });
      const bus = createBusScope({ db, learner }, { actor: 'companion', purpose: 'teaching', defaultPreset: 'full', presets, maySend: () => true }, handle);
      const conceptId = factId(stableId('bus-idx', 'concept'));
      const materialId = factId(stableId('bus-idx', 'material'));
      await handle({ learner, actor: 'learner', purpose: 'teaching', id: cmd('idx-c'), type: saveAsset.type, input: { id: conceptId, data: { kind: 'concept', title: '分部积分 Quadratic Formula', aliases: ['IBP'] } } });
      await handle({ learner, actor: 'learner', purpose: 'teaching', id: cmd('idx-m'), type: saveAsset.type, input: { id: materialId, data: { kind: 'material', title: '分部积分练习册' } } });
      const indexed = (await db.query<{ fact_id: string }>('SELECT fact_id FROM retrieval_index WHERE learner_id=$1', [learner])).rows.map(r => r.fact_id);
      expect(indexed).toEqual([conceptId]);
      expect((await bus.query({ types: [assetFact.type], textQuery: '分部积分' })).items.map(i => i.id)).toEqual(expect.arrayContaining([conceptId, materialId]));
      expect((await bus.query({ types: [assetFact.type], textQuery: 'quad' })).items[0]?.id).toBe(conceptId);
      expect((await bus.query({ types: [assetFact.type], textQuery: 'uadr' })).items[0]?.id).toBe(conceptId);
    }, { postgres: false });
  });

  it('MAN-50: red-light mutateSafe persists proposals and retrieval_embeddings powers vector query', async () => {
    const assetFact = defineFact({ type: 'content.asset', schema: { parse: (v: unknown) => v as JsonObject } });
    const saveAsset = defineCommand({
      type: 'bus.saveAssetVec', requiredPurpose: 'teaching', destructive: false,
      schema: { parse: (v: unknown) => v as { id: string; data: JsonObject } },
      write: (_c, i) => [{ kind: 'create', id: factId(i.id), factType: assetFact.type, purpose: ['teaching'], data: i.data }],
    });
    const mod: LoadedModule = {
      ...busMod,
      facts: new Map([...busMod.facts, [assetFact.type, assetFact]]),
      commands: new Map<string, Record<string, unknown>>([...busMod.commands, [saveAsset.type, saveAsset]]),
    };
    await withLearnerDatabase(learner, async db => {
      const handle = createCommandHandler(db, { modules: [mod], hooks: createPropagationHooks([]) });
      const bus = createBusScope(
        { db, learner },
        { actor: 'companion', purpose: 'teaching', defaultPreset: 'full', presets, maySend: () => true },
        handle,
      );
      const redTarget = factId(stableId('bus-red', 'item'));
      const redCmdId = cmd('red-persist-1');
      // Non-destructive command with autonomyTier=3 STILL persists proposal and does NOT execute unconfirmed.
      const redRes = await bus.mutateSafe!({
        id: redCmdId, type: saveItem.type, autonomyTier: 3, input: { id: redTarget, data: { title: '高影响重写' } },
      });
      expect(redRes).toMatchObject({
        ok: true, autonomy: 'red', confirmationRequired: true, proposalId: redCmdId,
        receipt: { commandId: redCmdId, state: 'proposed', wrote: [], proposals: [redCmdId] },
      });
      expect((await bus.query({ types: [itemFact.type] })).items).toEqual([]);
      const pending = await db.snapshot({ learner }, tx => listPendingProposals(tx));
      expect(pending.rows.map(r => r.id)).toContain(redCmdId);
      // Idempotent replay returns same receipt without duplicating proposal.
      const replay = await bus.mutateSafe!({
        id: redCmdId, type: saveItem.type, autonomyTier: 3, input: { id: redTarget, data: { title: '高影响重写' } },
      });
      expect(replay).toMatchObject({ ok: true, autonomy: 'red', confirmationRequired: true, proposalId: redCmdId });
      // Destructive red-light proposal persists and can be confirmed end-to-end via handle.decideProposal.
      await handle({
        learner, actor: 'learner', purpose: 'teaching',
        id: cmd('seed-red-del'), type: saveItem.type, input: { id: redTarget, data: { title: '待删目标' } },
      });
      const redDelId = cmd('red-retract-1');
      const redDel = await bus.mutateSafe!({
        id: redDelId, type: retractItem.type, autonomyTier: 3, input: { id: redTarget, expectedRev: rev1 },
      });
      expect(redDel).toMatchObject({ ok: true, autonomy: 'red', confirmationRequired: true, proposalId: redDelId });
      const decided = await handle.decideProposal(
        { learner, purpose: 'teaching', id: cmd('decide-red-1'), type: retractItem.type, proposalId: redDelId, selection: 'confirm' },
        async (_tx, proposed) => proposed,
      );
      expect(decided.state).toBe('done');
      expect((await bus.query({ types: [itemFact.type] })).items).toEqual([]);

      // Vector search via retrieval_embeddings (no inline JSONB embedding on fact!)
      const c1 = factId(stableId('bus-vec', 'c1'));
      const c2 = factId(stableId('bus-vec', 'c2'));
      await handle({
        learner, actor: 'learner', purpose: 'teaching',
        id: cmd('vec-c1'), type: saveAsset.type, input: { id: c1, data: { kind: 'concept', title: '电磁感应' } },
      });
      await handle({
        learner, actor: 'learner', purpose: 'teaching',
        id: cmd('vec-c2'), type: saveAsset.type, input: { id: c2, data: { kind: 'concept', title: '化学平衡' } },
      });
      await db.tx({ learner }, async tx => {
        await tx.insert('retrieval_embeddings', {
          learner_id: learner, fact_id: c1, rev: 1, model: 'test-m', dim: 3, vec: [0.98, 0.1, 0.0],
        });
        await tx.insert('retrieval_embeddings', {
          learner_id: learner, fact_id: c2, rev: 1, model: 'test-m', dim: 3, vec: [0.05, 0.99, 0.0],
        });
      });
      const vecHit = await bus.query({ types: [assetFact.type], vector: [1, 0, 0], limit: 2 });
      expect(vecHit.items.map(i => i.id)).toEqual([c1, c2]);
    }, { postgres: false });
  });
});
