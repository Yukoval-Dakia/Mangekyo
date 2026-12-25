import { beforeEach, expect, it, vi } from 'vitest';
import { factId, learnerId, type ReadTransaction, type Revision, type Tick } from '@mangekyo/kernel';
import { openMountedWorkbookItems } from '../views/evidence-read.ts';
import { workbookPresentationType } from '../views/workbook-presentation-values.ts';

const id = (n: number) => factId(`01KFS4AAA0000000000000000${n}`);
const tx = { learner: learnerId(id(0)) } as ReadTransaction;
const paper = { id: id(1), rev: 3 as Revision };
const submission = { learner: tx.learner, id: id(2), rev: 1 as Revision };
const grantsOnly = vi.fn(async (_tx: ReadTransaction, _id: string, _from: Revision, _to: Revision) => true);
const permit = vi.fn(async (key: string) => ({ purpose: key === id(4) ? ['storage'] : [] }));
const displays = (rev: unknown) => [['a', 'c'], ['b']].map((items, i) => ({
  id: id(3 + 2 * i), type: workbookPresentationType, currentRev: 1, retractedRev: null,
  data: { kind: 'question', phase: 'displayed', paper: { id: paper.id, rev }, items, permit: id(4 + 2 * i) },
}));
let rows = displays(2);

vi.mock('@mangekyo/kernel', async original => ({
  ...await original<object>(),
  listFactIds: async (_tx: unknown, query: { types: string[] }) =>
    query.types.includes(workbookPresentationType) ? rows.map(row => row.id) : [],
  listFactsStatus: async (_tx: unknown, ids: string[]) => rows.filter(row => ids.includes(row.id)),
  readCurrentFactValues: async () => rows.map(({ id, data }) => ({ id, value: data })),
  listRevisionProvenance: async () => rows.map(({ id }) => ({ id, author: 'learner', tick: '4', rev: 1 })),
  listLiveFactRows: async () => rows,
  readFactCommandBirth: async () => ({ author: 'learner' }),
  snapshotFactReaders: () => (purpose: string) => {
    expect(purpose).toBe('storage');
    return { fact: permit };
  },
  revisionsOnlyChangeGrants: (...args: Parameters<typeof grantsOnly>) => grantsOnly(...args),
}));

beforeEach(() => {
  vi.clearAllMocks();
  rows = displays(2);
});

function openItems() {
  const read = openMountedWorkbookItems(tx, { fact: async () => { throw new Error('意外读取帮助'); } });
  return async (item: string) => (await read(submission, paper, item, '5' as Tick)).process.helpLevel;
}

it('同卷多题共用一次授权链验证，展示许可仍须可读', async () => {
  const item = openItems();
  expect(await item('a')).toBe('independent');
  expect(await item('b')).toBe('unknown');
  expect(await item('c')).toBe('independent');
  expect(permit.mock.calls.map(([key]) => key)).toEqual([id(4), id(6)]);
  expect(grantsOnly).toHaveBeenCalledExactlyOnceWith(tx, paper.id, 2, 3);
});

it('授权链不连续时拒绝旧展示，新快照须重新验证', async () => {
  grantsOnly.mockResolvedValueOnce(false);
  const item = openItems();
  expect([await item('a'), await item('b'), permit.mock.calls.length, await openItems()('a')])
    .toEqual(['unknown', 'unknown', 0, 'independent']);
  expect(grantsOnly).toHaveBeenCalledTimes(2);
});

it.each([undefined, '2', 0, -1, 1.5, 4])('拒绝无效或未来的展示版本 %s', async rev => {
  rows = displays(rev);
  expect([await openItems()('a'), grantsOnly.mock.calls.length, permit.mock.calls.length]).toEqual(['unknown', 0, 0]);
});

it('同版展示无需查询授权链', async () => {
  rows = displays(3);
  expect([await openItems()('a'), grantsOnly.mock.calls.length]).toEqual(['independent', 0]);
});
