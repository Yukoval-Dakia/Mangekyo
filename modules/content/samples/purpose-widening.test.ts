import { factId, stableId, type Revision, type Tick } from '@mangekyo/kernel';
import { expect, it, vi } from 'vitest';
import {
  checkSharedMaterialProvenance, checkTextbookBasis, isPurposeWidenedContinuation,
} from '../views/asset-contract.ts';
import { KnowledgeEdgeBasisError, readKnowledgeUse } from '../views/knowledge-edge.ts';
import { assetHistory, learner } from './fixtures/history.ts';

const id = factId('01KFS4AAA00000000000000002');
const value = { kind: 'capture', title: 'material', blocks: [] };
const use = { id, rev: 1 as Revision, accessEpoch: '0' as Tick };
const basis = [{ id, rev: 1 as Revision, epoch: '0', type: 'content.asset' }];

const s = ['storage'], st = ['storage', 'teaching'], str = ['storage', 'teaching', 'research'];
function history(purposes = [s, st], epoch = purposes.length - 1) {
  const revs = purposes.map(purpose => ({ type: 'content.asset', value, purpose }));
  return { learner, revs, read: assetHistory({ [id]: revs }, epoch) };
}

it('accepts pure widening and rejects narrowing, epoch drift, or content edits', async () => {
  for (const [purposes, rev, accessEpoch] of [[[s], 1, '0'], [[s, st], 2, '1'], [[s, st, str], 3, '2']] as const) {
    await expect(readKnowledgeUse(history([...purposes]), use)).resolves.toMatchObject({ ref: { rev }, accessEpoch });
  }
  await expect(checkTextbookBasis(history().read, basis)).resolves.toBeUndefined();
  const shrunk = history([s, st, s]), edited = history();
  edited.revs[1]!.value = { ...value, title: 'edited' };
  await expect(checkTextbookBasis(shrunk.read, basis)).rejects.toThrow('教材依据已变更');
  for (const bad of [shrunk, history([s, str, st]), history([s], 1), edited])
    await expect(readKnowledgeUse(bad, use)).rejects.toBeInstanceOf(KnowledgeEdgeBasisError);
  const pinned = await history().read.fact(id, { mode: 'pinned', rev: use.rev });
  await expect(isPurposeWidenedContinuation(history([s, st], 2).read, pinned, '0')).resolves.toBeUndefined();
  const chain = (hops: number) => history(Array.from({ length: hops + 1 }, (_, i) =>
    ['storage', ...Array.from({ length: i }, (_, j) => 'p' + j)])).read;
  await expect(isPurposeWidenedContinuation(chain(16), pinned, '0')).resolves.toMatchObject({ ref: { rev: 17 } });
  await expect(isPurposeWidenedContinuation(chain(17), pinned, '0')).resolves.toBeUndefined();
});

it('checks shared material against both the live type and the original pinned revision', async () => {
  const { read: original, revs } = history();
  const fact = vi.spyOn(original, 'fact');
  await expect(checkSharedMaterialProvenance(original, basis)).resolves.toBeUndefined();
  expect(fact.mock.calls).toEqual([[id, { mode: 'following' }], [id, { mode: 'pinned', rev: 1 }]]);
  revs[1]!.type = 'capture.source';
  await expect(checkSharedMaterialProvenance(original, basis)).rejects.toThrow('共享材料来源已变更');
  revs[1] = { ...revs[1]!, type: 'content.asset', value: { ...value, title: '更新' } };
  await expect(checkSharedMaterialProvenance(original, basis)).rejects.toThrow('教材依据已变更');
});

it('共享材料跨分支去重仍核对同一修订的每个授权代次和来源类型', async () => {
  const { read: original } = history();
  const fact = vi.spyOn(original, 'fact');
  await expect(checkSharedMaterialProvenance(original, [...basis, ...basis])).resolves.toBeUndefined();
  expect(fact).toHaveBeenCalledTimes(2);
  for (const change of [{ epoch: '9' }, { type: 'capture.source' }]) {
    const other = { ...basis[0]!, ...change };
    for (const pair of [[other, ...basis], [...basis, other]])
      await expect(checkSharedMaterialProvenance(original, pair)).rejects.toThrow('已变更');
  }
});

it('共享材料按独立修订计限，同一修订的两份有效扩权见证可共存', async () => {
  const refs = Array.from({ length: 128 }, (_, i) => ({ ...basis[0]!, id: factId(stableId('basis', String(i))) }));
  const { revs } = history();
  const reader = assetHistory(Object.fromEntries([...refs, ...basis].map(ref => [ref.id, revs])), 1);
  const shared = [...refs, { ...refs[0]!, epoch: '1' }];
  await expect(checkSharedMaterialProvenance(reader, shared)).resolves.toBeUndefined();
  await expect(checkSharedMaterialProvenance(reader, shared.toReversed())).resolves.toBeUndefined();
  await expect(checkSharedMaterialProvenance(reader, [...refs, basis[0]!])).rejects.toThrow('超过上限');
});
