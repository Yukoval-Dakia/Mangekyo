import { expect, it, vi } from 'vitest';
import { factId, learnerId, type ReadTransaction, type Revision } from '@mangekyo/kernel/host-api';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { assetType, type Block, type QuestionAsset } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { stableId } from '../../core/identity.ts';
import { loadExposedQuestionIds, projectQuestionBankStructure } from '../iqdb.ts';

const P = '01KFS4AAA00000000000000009', A = '01KFS4AAA00000000000000001', B = '01KFS4AAA00000000000000002', X = '01KFS4AAA00000000000000003';
const learner = learnerId('01KFS4AAA00000000000000000');

const question = (title: string, blocks: readonly Block[]): QuestionAsset =>
  ({ kind: 'question', title, promptBlockId: 'prompt', blocks });

const partOfEdge = (part: string, parent: string, order: number) => {
  const child = { id: part, rev: 1, accessEpoch: '0' };
  const stem = { id: parent, rev: 1, accessEpoch: '0' };
  return {
    id: factId(stableId('question-projection-edge', part, parent, String(order))), data: {
      kind: 'part_of', from: { kind: 'question', sourceUse: child }, to: { kind: 'question', sourceUse: stem },
      sourceUses: [child, stem], scope: `question-part:${order}`,
    },
  };
};

const sharedRef = (parent: string) => ({
  kind: 'sharedMaterial', source: { fact: { learner, id: factId(parent), rev: 1 as Revision }, type: assetType, anchor: { kind: 'block', blockId: 'prompt' } },
} as const);

function withQuestionBank(assets: ReadonlyMap<string, QuestionAsset>, edges: readonly ReturnType<typeof partOfEdge>[],
  run: (tx: ReadTransaction) => Promise<void>) {
  return withLearnerDatabase(learner, async db => {
    const purpose = ['storage', 'teaching'];
    const write = factWriter(db, { learner, purpose: 'storage' });
    await write([
      ...Array.from(assets, ([id, data]) => ({ kind: 'create' as const, id: factId(id), factType: assetType, data, purpose })),
      ...edges.map(edge => ({ kind: 'create' as const, ...edge, factType: knowledgeEdgeType, purpose })),
    ], 1);
    await db.snapshot({ learner }, run);
  }, { postgres: false });
}

it('projects one compound card for a parent stem with two parts and leaves loose questions flat', async () => {
  const assets=new Map<string,QuestionAsset>([[P,question('现代文阅读',[{id:'prompt',parentId:null,body:{kind:'text',text:'阅读下面的文字，完成 1～2 题。\n\n第一段。'}}])],[A,question('现代文阅读 (1)',[{id:'prompt',parentId:null,body:{kind:'text',text:'(1) 概括段意'}}])],[B,question('现代文阅读 (2)',[{id:'prompt',parentId:null,body:{kind:'text',text:'(2) 简析'}}])],[X,question('独立题',[{id:'prompt',parentId:null,body:{kind:'text',text:'求值'}}])],]);
  const entries = Array.from(assets, ([id, asset]) => ({ id, rev: 1 as Revision, title: asset.title, prompt: '', status: 'release_ready', teachingAuthorized: true }));
  await withQuestionBank(assets, [partOfEdge(B, P, 2), partOfEdge(A, P, 1)], async tx => {
    const query = vi.spyOn(tx, 'query');
    const result = await projectQuestionBankStructure(tx, entries);

    expect(query.mock.calls[0]?.[1]?.[1]).toEqual([knowledgeEdgeType]);
    for (const edge of [partOfEdge(B, P, 2), partOfEdge(A, P, 1)]) {
      const reads = query.mock.calls.filter(([, params]) => params?.[1] === edge.id);
      expect(reads.map(([, params]) => params?.[2])).toEqual([1]);
    }
    expect(result.rows.map(row => row.id)).toEqual([P, X]);
    expect(result.groupedIds.has(A)).toBe(true);
    expect(result.groupedIds.has(X)).toBe(false);
    const compound = result.rows[0];
    expect(compound?.compound).toEqual({ key: `${P}:1`, partCount: 2, practiceRefs: [{ id: A, rev: 1 }, { id: B, rev: 1 }], readyCount: 2 });
    expect(compound?.structure?.parts.map(part => [part.order, part.label, part.prompt])).toEqual([[1, '(1)', '(1) 概括段意'], [2, '(2)', '(2) 简析']]);
    expect(compound?.structure?.summary).toBe('阅读下面的文字，完成 1～2 题。 第一段。');
    expect(result.rows[1]?.compound).toBeNull();
    expect(result.rows[1]?.structure?.prompt).toBe('求值');
  });
});

it('falls back to sharedMaterial parent when part_of edges are missing and ignores broken edges', async () => {
  const assets=new Map<string,QuestionAsset>([[P,question('古诗文阅读',[{id:'prompt',parentId:null,body:{kind:'text',text:'明月几时有。'}}])],[A,question('古诗文阅读 (1)',[{id:'shared-stem',parentId:null,body:sharedRef(P)},{id:'prompt',parentId:null,body:{kind:'text',text:'(1) 赏析'}}])],]);
  const tx = {
    learner,
    async query() { return { rows: [{ id: 'broken', data: { kind: 'part_of' } }] }; },
  } as unknown as Parameters<typeof projectQuestionBankStructure>[0];
  const entries = [P, A].map(id => ({ id, rev: 1 as Revision, title: '', prompt: '', status: 'release_ready', teachingAuthorized: true }));
  const result = await projectQuestionBankStructure(tx, entries, { readAsset: async id => assets.get(id) ?? null });
  expect(result.rows.map(row => row.id)).toEqual([P]);
  expect(result.rows[0]!.compound?.partCount).toBe(1);
});

it('degrades to flat rows when the parent asset cannot be read', async () => {
  const assets=new Map<string,QuestionAsset>([[A,question('小问',[{id:'shared-stem',parentId:null,body:sharedRef(P)},{id:'prompt',parentId:null,body:{kind:'text',text:'(1) 赏析'}}])],]);
  const tx = { learner, async query() { return { rows: [] }; } } as unknown as Parameters<typeof projectQuestionBankStructure>[0];
  const entries = [{ id: A, rev: 1 as Revision, title: '小问', prompt: '(1) 赏析', status: 'release_ready', teachingAuthorized: true }];
  const result = await projectQuestionBankStructure(tx, entries, { readAsset: async id => assets.get(String(id)) ?? null });
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]!.compound).toBeNull();
  expect(result.rows[0]!.structure?.prompt).toBe('(1) 赏析');
});

it('keeps parts flat when the parent stem is not teaching-authorized', async () => {
  const assets=new Map<string,QuestionAsset>([[P,question('现代文阅读',[{id:'prompt',parentId:null,body:{kind:'text',text:'阅读下面的文字。'}}])],[A,question('现代文阅读 (1)',[{id:'prompt',parentId:null,body:{kind:'text',text:'(1) 概括段意'}}])],]);
  const tx = {
    learner,
    async query() { return { rows: [partOfEdge(A, P, 1)] }; },
  } as unknown as Parameters<typeof projectQuestionBankStructure>[0];
  const entries=[{id:P,rev:1 as Revision,title:'',prompt:'',status:'release_ready',teachingAuthorized:false},{id:A,rev:1 as Revision,title:'',prompt:'',status:'release_ready',teachingAuthorized:true},];
  const result = await projectQuestionBankStructure(tx, entries, { readAsset: async id => assets.get(id) ?? null });
  expect(result.rows.map(row => row.id)).toEqual([P, A]);
  expect(result.rows.every(row => row.compound === null)).toBe(true);
});

it('only exposes release-ready authorized children as practice refs in part order', async () => {
  const assets=new Map<string,QuestionAsset>([[P,question('现代文阅读',[{id:'prompt',parentId:null,body:{kind:'text',text:'阅读下面的文字。'}}])],[A,question('(1)',[{id:'prompt',parentId:null,body:{kind:'text',text:'(1) 概括'}}])],[B,question('(2)',[{id:'prompt',parentId:null,body:{kind:'text',text:'(2) 简析'}}])],]);
  const entries=[{id:P,rev:1 as Revision,title:'',prompt:'',status:'draft',teachingAuthorized:true},{id:A,rev:1 as Revision,title:'',prompt:'',status:'release_ready',teachingAuthorized:true},{id:B,rev:1 as Revision,title:'',prompt:'',status:'needs_verification',teachingAuthorized:true},];
  await withQuestionBank(assets, [partOfEdge(A, P, 1), partOfEdge(B, P, 2)], async tx => {
    const result = await projectQuestionBankStructure(tx, entries);
    expect(result.rows.map(r => r.id)).toEqual([P]);
    expect(result.rows[0]?.compound).toEqual({ key: P + ':1', partCount: 2, practiceRefs: [{ id: A, rev: 1 }], readyCount: 1 });
  });
});

it('does not enrich or fold unauthorized rows and never reads their assets', async () => {
  const assets=new Map<string,QuestionAsset>([[P,question('现代文阅读',[{id:'prompt',parentId:null,body:{kind:'text',text:'阅读下面的文字。'}}])],[A,question('(1)',[{id:'prompt',parentId:null,body:{kind:'text',text:'(1) 概括'}}])],]);
  const reads: string[] = [];
  const tx = { learner, async query(_sql: string, params: unknown[]) { reads.push('edges:' + JSON.stringify(params[1])); return { rows: [partOfEdge(A, P, 1)] }; } } as unknown as Parameters<typeof projectQuestionBankStructure>[0];
  const entries=[{id:P,rev:1 as Revision,title:'原题名',prompt:'原公开题面',status:'draft',teachingAuthorized:false},{id:A,rev:1 as Revision,title:'',prompt:'(1) 概括',status:'release_ready',teachingAuthorized:true},];
  const result = await projectQuestionBankStructure(tx, entries, { readAsset: async id => { reads.push('asset:' + id); return assets.get(id) ?? null; } });
  expect(result.rows.map(r => r.id)).toEqual([P, A]);
  expect(result.rows[0]).toMatchObject({ title: '原题名', prompt: '原公开题面', structure: null, compound: null, teachingAuthorized: false });
  expect(result.rows[1]!.compound).toBeNull();
  expect(reads).toEqual(['edges:["' + knowledgeEdgeType + '"]', 'asset:' + A]);
});

it('ignores stale-rev, dangling and self-referencing edges instead of hiding rows', async () => {
  const assets=new Map<string,QuestionAsset>([[P,question('现代文阅读',[{id:'prompt',parentId:null,body:{kind:'text',text:'阅读下面的文字。'}}])],[A,question('(1)',[{id:'prompt',parentId:null,body:{kind:'text',text:'(1) 概括'}}])],[B,question('(2)',[{id:'prompt',parentId:null,body:{kind:'text',text:'(2) 简析'}}])],]);
  const current = partOfEdge(A, P, 1);
  const staleParent = { ...current.data.to.sourceUse, rev: 7 };
  const stale = { ...current, data: { ...current.data, to: { kind: 'question', sourceUse: staleParent }, sourceUses: [current.data.from.sourceUse, staleParent] } };
  const self = partOfEdge(B, B, 1);
  const tx = { learner, async query() { return { rows: [stale, self, partOfEdge(A, '01KFS4AAA00000000000000008', 2)] }; } } as unknown as Parameters<typeof projectQuestionBankStructure>[0];
  const entries = [P, A, B].map(id => ({ id, rev: 1 as Revision, title: '', prompt: '', status: 'release_ready', teachingAuthorized: true }));
  const result = await projectQuestionBankStructure(tx, entries, { readAsset: async id => assets.get(id) ?? null });
  expect(result.rows.map(r => r.id)).toEqual([P, A, B]);
  expect(result.rows.every(r => r.compound === null && r.partOf === null)).toBe(true);
});

it('keeps a child flat when its asset or parent asset cannot be read, without throwing', async () => {
  const assets=new Map<string,QuestionAsset>([[A,question('(1)',[{id:'shared-stem',parentId:null,body:sharedRef(P)},{id:'prompt',parentId:null,body:{kind:'text',text:'(1) 赏析'}}])],]);
  const tx = { learner, async query() { return { rows: [] }; } } as unknown as Parameters<typeof projectQuestionBankStructure>[0];
  const entries = [{ id: A, rev: 1 as Revision, title: '小问', prompt: '(1) 赏析', status: 'release_ready', teachingAuthorized: true }];
  const result = await projectQuestionBankStructure(tx, entries, { readAsset: async () => { throw new Error('denied'); } });
  expect(result.rows).toEqual([expect.objectContaining({ id: A, prompt: '(1) 赏析', structure: null, compound: null })]);
});

it('keeps stale edges, missing assets and revoked children out of the parent card', async () => {
  const tx = { learner, async query() { return { rows: [partOfEdge(A, P, 1), partOfEdge(B, P, 2), partOfEdge(X, P, 3)] }; } } as unknown as Parameters<typeof projectQuestionBankStructure>[0];
  const entries = [A, B, X, P].map(id => ({ id, rev: (id === A ? 2 : 1) as Revision, title: '', prompt: '', status: 'draft', teachingAuthorized: id !== X }));
  const read: string[] = [];
  const projection = await projectQuestionBankStructure(tx, entries, { readAsset: async id => {
    read.push(id);
    return id === B ? null : question('题', [{ id: 'prompt', parentId: null, body: { kind: 'text', text: '题面' } }]);
  } });
  expect(read).not.toContain(X);
  expect(projection.rows.map(row => row.id)).toEqual([A, B, X, P]);
  expect(projection.rows.every(row => !row.compound && !row.partOf)).toBe(true);
});

it('counts only presented historical items while their paper still permits teaching', async () => {
  await withLearnerDatabase(learner, async db => {
    const write = factWriter(db, { learner, purpose: 'storage' });
    const purpose = ['storage', 'teaching'];
    const paper = (...ids: string[]) => ({ questions: ids.map(id => ({ id, sourceQuestionRef: { id } })) });
    await write([
      { kind: 'create', id: factId(P), factType: 'activity.workbookPaper', data: paper(A, B), purpose },
      { kind: 'create', id: factId(B), factType: 'activity.workbookPresentation', purpose,
        data: { kind: 'question', paper: { id: P, rev: 1 }, items: [A] } },
    ], 1);
    await write([{ kind: 'correct', id: factId(P), expectedRev: 1 as Revision, data: paper(X) }], 2);
    expect(await db.snapshot({ learner }, loadExposedQuestionIds)).toEqual(new Set([X, A]));
    await write([{ kind: 'set_purpose', id: factId(P), expectedRev: 2 as Revision, purpose: ['storage'] }], 3);
    expect(await db.snapshot({ learner }, loadExposedQuestionIds)).toEqual(new Set());
  }, { postgres: false });
});
