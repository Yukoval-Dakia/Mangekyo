import { beforeEach, expect, it, vi } from 'vitest';
import {
  commandId, factId, learnerId, type FactId, type FactSnapshot, type Json, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { parseTextbookRevision } from '@mangekyo/module-content/views/textbook-edits';
import { openTextbook, readTextbookLinkedConcepts, TextbookConflictError } from '../textbook.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const id = (n: number) => factId('01KFS4AAA0000000000000000' + n);
const page = id(1), concept = id(2), merged = id(3), denied = id(4);
const tx = { learner } as ReadTransaction;
const edges = [id(8), id(6), id(5), id(7)];
const facts = new Map<FactId, FactSnapshot>();
const snapshot = (id: FactId, type: string, value: Json, rev = 1): FactSnapshot => ({
  ref: { learner, id, rev: rev as Revision }, accessEpoch: '0' as Tick, purpose: ['teaching', 'storage'], type, value,
});
const proposal = {
  id: id(9), state: 'pending', input: {
    id: page, expectedRev: 1, clientEditSeq: 4,
    edits: ['a', 'b'].map(blockId => ({ kind: 'rewrite', blockId, body: { kind: 'text', text: '改写' } })),
  },
};
const openFact = vi.fn(async (id: FactId, opts: { mode: string; rev?: number }, purpose: string) => {
  if (id === page) {
    const rev = opts.rev ?? 2;
    return snapshot(page, textbookPageType, {
      title: '教材', blocks: ['a', 'b'].map(id => ({
        id, parentId: null, body: { kind: 'text', text: id === 'a' && rev === 2 ? '已改' : '原文' },
      })),
    }, rev);
  }
  if (purpose !== 'teaching') throw new Error('用途不符');
  return facts.get(id)!;
});
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<typeof import('@mangekyo/kernel/host-api')>(),
  listLiveFactRows: async (_tx: unknown, query: { purpose: string; order: string }) => {
    expect(query).toMatchObject({ purpose: 'teaching', order: 'changed_desc', types: [knowledgeEdgeType] });
    return edges.map(id => ({ id, data: facts.get(id)!.value, currentRev: facts.get(id)!.ref.rev }));
  },
  snapshotFactReaders: () => (purpose: string) => ({
    fact: (id: FactId, opts: { mode: string }) => openFact(id, opts, purpose), preloadFollowing: async () => {},
  }),
  createCommandReadContext: (_tx: unknown, purpose: string) => ({
    fact: (id: FactId, opts: { mode: string }) => openFact(id, opts, purpose),
  }),
  readCommandProposals: async () => [proposal],
  readRecordedCommand: async () => undefined,
}));
vi.mock('../../core/read-support.ts', async original => ({
  ...await original<typeof import('../../core/read-support.ts')>(),
  busFactReader: (_tx: unknown, purpose: string) => ({
    fact: (id: FactId, opts: { mode: string; rev?: number }) => openFact(id, opts, purpose),
  }),
}));
vi.mock('../../core/external-source-host.ts', async original => ({
  ...await original<typeof import('../../core/external-source-host.ts')>(),
  checkStudioExternalFact: async () => {},
  confirmExternalSourceRead: async (_db: unknown, _learner: unknown, run: (tx: ReadTransaction, check: () => Promise<void>) => unknown) =>
    run(tx, async () => {}),
}));
beforeEach(() => {
  openFact.mockClear();
  const chapter = { kind: 'chapter', sourceUse: { id: page } };
  const target = (id: FactId) => ({ kind: 'concept', sourceUse: { id } });
  facts.set(id(8), snapshot(id(8), knowledgeEdgeType, { kind: 'maps_to_chapter', from: target(merged), to: chapter }, 3));
  facts.set(id(6), snapshot(id(6), knowledgeEdgeType, { kind: 'explains', from: chapter, to: target(concept) }));
  facts.set(id(5), snapshot(id(5), knowledgeEdgeType, { kind: 'explains', from: { ...chapter, blockId: 'a' }, to: target(concept) }));
  facts.set(id(7), snapshot(id(7), knowledgeEdgeType, { kind: 'explains', from: chapter, to: target(denied) }));
  facts.set(merged, snapshot(merged, assetType, { kind: 'concept', merged_into: concept }));
  facts.set(concept, snapshot(concept, assetType, { kind: 'concept', canonicalName: ' 代入 ', summary: '方法  一' }));
  facts.set(denied, snapshot(denied, assetType, { kind: 'concept', title: '已撤权' }));
});

it('keeps the newest link per resolved concept and block, worst mastery and external checks', async () => {
  const check = vi.fn(async (fact: FactSnapshot) => {
    if (fact.ref.id === denied) throw Object.assign(new Error('撤权'), { name: 'FactReadDeniedError' });
  });
  const linked = await readTextbookLinkedConcepts(tx, check, { id: page, purpose: 'teaching' }, {
    blocks: [{ blockId: 'a', concepts: [{ conceptId: concept, state: 'fragile' }, { conceptId: concept, state: 'steady' }] }],
  });
  const shared = { id: concept, title: '代入', summary: '方法 一', masteryState: 'fragile' };
  expect(linked).toEqual([{ ...shared, edgeId: id(8), edgeRev: 3 }, { ...shared, edgeId: id(5), edgeRev: 1, blockId: 'a' }]);
  expect(openFact.mock.calls.some(([id]) => edges.includes(id))).toBe(false);
  expect(check.mock.calls.map(([fact]) => fact.ref.id)).toContain(denied);
  await expect(readTextbookLinkedConcepts(tx, async () => { throw new Error('远端失败'); }, {
    id: page, purpose: 'teaching',
  })).rejects.toThrow('远端失败');
});

it('compares pending edits against the teaching base and current storage page without leaking the base page', async () => {
  const textbook = openTextbook({} as never, {} as never, {} as never);
  const view = await textbook.proposal({ learner, id: page }, proposal.id);
  expect(view).toMatchObject({
    status: 'proposed', base: { learner, id: page, rev: 1 },
    items: [{ state: 'invalid', reason: '教材差异的目标已变更：a' }, { state: 'ready' }],
  });
  expect(view).not.toHaveProperty('basePage');
  expect(openFact).toHaveBeenCalledTimes(2);
  expect(openFact).toHaveBeenCalledWith(page, { mode: 'pinned', rev: 1 }, 'teaching');
  expect(openFact).toHaveBeenCalledWith(page, { mode: 'following' }, 'storage');
});

it.each([
  ['Fact does not exist: missing', 404, '找不到要编辑的教材或引用。'],
  ['Fact revision conflict: 2', 409, '教材或提议已变更，请刷新。'],
  ['教材差异的位置已变更：a', 409, '教材差异的位置已变更：a'],
  ['教材依据已变更。', 403, '教材来源已变更。'],
  ['找不到可撤回的教材变更。', 404, '找不到可撤回的教材变更。'],
  ['插入位置无效。', 400, '插入位置无效。'],
] as const)('教材提议保留写入错误映射 %s', async (cause, status, message) => {
  openFact.mockRejectedValueOnce(new Error(cause));
  const textbook = openTextbook({} as never, {} as never, {} as never);
  await expect(textbook.proposal({ learner, id: page }, proposal.id)).rejects.toMatchObject({ status, message });
});

it('教材冲突序列化保留原编辑和当前页，仅在有回执时附上回执', () => {
  const current = {
    kind: 'textbook', id: page, rev: 2, learner, accessEpoch: '0', title: '教材', purpose: ['storage'], blocks: [], references: [],
  } as const;
  const originalEdit = parseTextbookRevision(proposal.input);
  const code = 'CLIENT_EDIT_SEQ_CONFLICT';
  const requestId = 'textbook-edit-1';
  const args = [code, current, originalEdit, requestId] as const;
  const expected = { error: '教材已在别处更新，原编辑已保留，请核对当前版本。', code, current, originalEdit, requestId };
  expect(new TextbookConflictError(...args).toJSON()).toStrictEqual(expected);
  const previousReceipt = { state: 'done', wrote: [], proposals: [], commandId: commandId(proposal.id) } as const;
  expect(new TextbookConflictError(...args, previousReceipt).toJSON()).toStrictEqual({ ...expected, previousReceipt });
});
