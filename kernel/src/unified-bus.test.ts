import { describe, expect, it } from 'vitest';
import { withLearnerDatabase } from '../test/learner-database.ts';
import { projectUnifiedActivity } from '../../modules/plan/unified-activity.ts';
import { buildMicroDrillStudyRecord } from '../../modules/plan/micro-drill-host.ts';
import {
  commandId, createBusScope, createCommandHandler, createPropagationHooks, defineCommand, defineFact,
  defineModule, deriveDeclarationSurface, factId, learnerId, rrfFuse, stableId,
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
      expect(projectUnifiedActivity({ ref: { learner, id: idA, rev: rev1 }, type: 'activity.workbookPaper', accessEpoch: '1' as FactSnapshot['accessEpoch'], purpose: ['teaching'], value: { title: '随堂小测', questions: [{ id: 'q1', kind: 'exact' }] } })).toMatchObject({ modality: 'workbook', items: [{ id: 'q1', kind: 'exact' }] });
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

  it('projects activity facts and finds text matches after the first 400 readable facts', async () => {
    const project = (type: string, value: JsonObject) => projectUnifiedActivity({ ref: { learner, id: idA, rev: rev1 }, type, value, accessEpoch: '1' as FactSnapshot['accessEpoch'], purpose: ['teaching'] });
    expect(project('activity.retentionPosttest', { itemId: 'frozen-item', paper: { id: idB, rev: 1 } })).toMatchObject({ modality: 'posttest', ref: { id: idA, rev: rev1 }, accessEpoch: '1', items: [{ id: 'frozen-item' }] });
    expect(project('activity.recallIssuance', { items: [{ itemId: idB, prompt: '回忆定义', answer: '答案' }] })).toMatchObject({ modality: 'recall', items: [{ id: idB, prompt: '回忆定义', kind: 'recall_card' }] });
    const record = buildMicroDrillStudyRecord({ kind: 'fault_microcard', taskId: 'drip:att1:kc-dom' }, { verdict: 'correct' }, '2026-11-29')!;
    expect(project('activity.studyRecord', { title: record.title, text: record.text })).toMatchObject({ modality: 'micro_drill', items: [{ id: record.record.taskId, kind: 'fault_microcard' }] });
    expect(project('activity.studyRecord', { title: '课堂随记', text: '普通学习记录' })).toBeUndefined();

    await withLearnerDatabase(learner, async db => {
      const items = Array.from({ length: 406 }, (_, i) => ({ id: factId(String(i + 1).padStart(26, '0')), title: i === 404 ? 'quartz' : 'ordinary' }));
      const seedItems = defineCommand({ type: 'bus.seedItems', requiredPurpose: 'teaching', destructive: false, schema: { parse: () => ({}) }, write: () => items.map(({ id, title }) => ({ kind: 'create' as const, id, factType: itemFact.type, purpose: ['teaching'], data: { title } })) });
      const handle = createCommandHandler(db, { modules: [{ ...busMod, commands: new Map([[seedItems.type, seedItems]]) }], hooks: createPropagationHooks([]) });
      expect(await handle({ learner, actor: 'learner', purpose: 'teaching', id: cmd('seed'), type: seedItems.type, input: {} })).toMatchObject({ state: 'done', wrote: { length: 406 } });
      const bus = createBusScope({ db, learner }, { actor: 'companion', purpose: 'teaching', defaultPreset: 'full', presets, maySend: () => true }, handle);
      expect((await bus.query({ types: [itemFact.type], textQuery: 'quartz', limit: 1 })).items.map(i => i.id)).toEqual([items[404]!.id]);
    }, { postgres: false });
  });
});
