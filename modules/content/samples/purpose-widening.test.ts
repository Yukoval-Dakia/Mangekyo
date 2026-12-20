import { factId, learnerId, stableId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { expect, it, vi } from 'vitest';
import { checkSharedMaterialProvenance, checkTextbookBasis, isPurposeWidenedContinuation } from '../views/asset-contract.ts';
import { KnowledgeEdgeBasisError, readKnowledgeUse } from '../views/knowledge-edge.ts';

const learner = learnerId('01KFS4AAA00000000000000000');
const id = factId('01KFS4AAA00000000000000002');
const value = { kind: 'capture', title: 'material', blocks: [] };
type Store = { revs: { data: unknown; purpose: string[] }[]; epoch: number };
const read = (store: Store) => ({ fact: async (fid: typeof id, o: { mode: 'pinned' | 'following'; rev?: number }) => {
  if (fid !== id) throw new Error('unexpected');
  const rev = (o.mode === 'pinned' ? o.rev! : store.revs.length) as Revision;
  const row = store.revs[rev - 1];
  if (!row) throw new Error('missing rev');
  return { ref: { learner, id, rev }, type: 'content.asset', accessEpoch: String(store.epoch) as Tick,
    value: row.data, purpose: row.purpose } as FactSnapshot;
}});
const ctx = (store: Store) => ({ learner, read: read(store) });
const use = { id, rev: 1 as Revision, accessEpoch: '0' as Tick };
const basis = [{ id, rev: 1 as Revision, epoch: '0', type: 'content.asset' }];

const s = ['storage'], st = ['storage', 'teaching'], str = ['storage', 'teaching', 'research'];
const storeOf = (purposes: string[][], epoch: number, edits: Record<number, unknown> = {}): Store => ({
  revs: purposes.map((purpose, i) => ({ data: edits[i] ?? value, purpose })), epoch,
});
const widen = (rev: number, epoch: number): Store => storeOf([s, st].slice(0, rev), epoch);

it('accepts pure widening and rejects narrowing, epoch drift, or content edits', async () => {
  await expect(readKnowledgeUse(ctx(widen(2, 1)), use)).resolves.toMatchObject({ ref: { rev: 2 }, accessEpoch: '1' });
  await expect(checkTextbookBasis(read(widen(2, 1)), basis)).resolves.toBeUndefined();
  await expect(readKnowledgeUse(ctx(widen(1, 0)), use)).resolves.toMatchObject({ ref: { rev: 1 } });
  const shrunk = storeOf([s, st, s], 2);
  await expect(checkTextbookBasis(read(shrunk), basis)).rejects.toThrow('教材依据已变更');
  for (const bad of [
    shrunk, storeOf([s, str, st], 2), storeOf([s], 1), storeOf([s, st], 1, { 1: { ...value, title: 'edited' } }),
  ]) await expect(readKnowledgeUse(ctx(bad), use)).rejects.toBeInstanceOf(KnowledgeEdgeBasisError);
  await expect(readKnowledgeUse(ctx(storeOf([s, st, str], 2)), use))
    .resolves.toMatchObject({ ref: { rev: 3 }, accessEpoch: '2' });
  const pinned = await read(widen(2, 1)).fact(id, { mode: 'pinned', rev: 1 });
  await expect(isPurposeWidenedContinuation(read(widen(2, 2)), pinned, '0')).resolves.toBeUndefined();
  const chain = (hops: number) => read(storeOf(
    Array.from({ length: hops + 1 }, (_, i) => ['storage', ...Array.from({ length: i }, (_, j) => 'p' + j)]), hops,
  ));
  await expect(isPurposeWidenedContinuation(chain(16), pinned, '0')).resolves.toMatchObject({ ref: { rev: 17 } });
  await expect(isPurposeWidenedContinuation(chain(17), pinned, '0')).resolves.toBeUndefined();
});

it('checks shared material against both the live type and the original pinned revision', async () => {
  const store = widen(2, 1);
  const original = read(store);
  const fact = vi.spyOn(original, 'fact');
  await expect(checkSharedMaterialProvenance(original, basis)).resolves.toBeUndefined();
  expect(fact.mock.calls).toEqual([[id, { mode: 'following' }], [id, { mode: 'pinned', rev: 1 }]]);
  const changed = {
    async fact(...args: Parameters<typeof original.fact>) {
      const row = await original.fact(...args);
      return args[1].mode === 'following' ? { ...row, type: 'capture.source' } : row;
    },
  };
  await expect(checkSharedMaterialProvenance(changed, basis)).rejects.toThrow('共享材料来源已变更');
  store.revs[1]!.data = { ...value, title: '更新' };
  await expect(checkSharedMaterialProvenance(original, basis)).rejects.toThrow('教材依据已变更');
});

it('共享材料跨分支去重仍核对同一修订的每个授权代次和来源类型', async () => {
  const original = read(widen(2, 1));
  const fact = vi.spyOn(original, 'fact');
  await expect(checkSharedMaterialProvenance(original, [...basis, ...basis])).resolves.toBeUndefined();
  expect(fact).toHaveBeenCalledTimes(2);
  for (const change of [{ epoch: '9' }, { type: 'capture.source' }]) {
    const other = { ...basis[0]!, ...change };
    await expect(checkSharedMaterialProvenance(original, [other, ...basis])).rejects.toThrow('已变更');
    await expect(checkSharedMaterialProvenance(original, [...basis, other])).rejects.toThrow('已变更');
  }
});

it('共享材料按独立修订计限，同一修订的两份有效扩权见证可共存', async () => {
  const refs = Array.from({ length: 128 }, (_, i) => ({ ...basis[0]!, id: factId(stableId('basis', String(i))) }));
  const original = read(widen(2, 1));
  const reader = {
    async fact(source: typeof id, options: Parameters<typeof original.fact>[1]) {
      const row = await original.fact(id, options);
      return { ...row, ref: { ...row.ref, id: source } };
    },
  };
  const shared = [...refs, { ...refs[0]!, epoch: '1' }];
  await expect(checkSharedMaterialProvenance(reader, shared)).resolves.toBeUndefined();
  await expect(checkSharedMaterialProvenance(reader, shared.toReversed())).resolves.toBeUndefined();
  await expect(checkSharedMaterialProvenance(reader, [...refs, basis[0]!])).rejects.toThrow('超过上限');
});
