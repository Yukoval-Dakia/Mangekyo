import { beforeEach, expect, it, vi } from 'vitest';
import { factId, learnerId, type ReadTransaction, type Revision, type Tick } from '@mangekyo/kernel';
import { openMountedWorkbookItems } from '../views/evidence-read.ts';
import { workbookPresentationType } from '../views/workbook-presentation-values.ts';

const id = (n: number) => factId(`01KFS4AAA0000000000000000${n}`);
const tx = { learner: learnerId(id(0)) } as ReadTransaction;
const paper = { id: id(1), rev: 3 as Revision };
const submission = { learner: tx.learner, id: id(2), rev: 1 as Revision };
const grantsOnly = vi.fn(async (_tx: ReadTransaction, _id: string, _from: Revision, _to: Revision) => true);
const permit = vi.fn(async () => ({ purpose: ['storage'] }));
const display = (rev: unknown) => ({
  id: id(3), type: workbookPresentationType, currentRev: 1, retractedRev: null,
  data: { kind: 'question', phase: 'displayed', paper: { id: paper.id, rev }, items: ['a', 'b'], permit: id(4) },
});
let row = display(2);

vi.mock('@mangekyo/kernel', async original => ({
  ...await original<object>(),
  listFactIds: async (_tx: unknown, query: { types: string[] }) => query.types.includes(row.type) ? [row.id] : [],
  listFactsStatus: async (_tx: unknown, ids: string[]) => ids.includes(row.id) ? [row] : [],
  readCurrentFactValues: async () => [{ id: row.id, value: row.data }],
  listRevisionProvenance: async () => [{ id: row.id, author: 'learner', tick: '4', rev: 1 }],
  listLiveFactRows: async () => [row],
  readFactCommandBirth: async () => ({ author: 'learner' }),
  createCommandReadContext: () => ({ fact: permit }),
  revisionsOnlyChangeGrants: (...args: Parameters<typeof grantsOnly>) => grantsOnly(...args),
}));

beforeEach(() => {
  vi.clearAllMocks();
  row = display(2);
});

function openItems() {
  const read = openMountedWorkbookItems(tx, { fact: async () => { throw new Error('意外读取帮助'); } });
  return async (item: string) => (await read(submission, paper, item, '5' as Tick)).process.helpLevel;
}

it('同卷多题共用一次授权链验证，展示许可仍须可读', async () => {
  const item = openItems();
  expect(await item('a')).toBe('independent');
  permit.mockResolvedValueOnce({ purpose: [] });
  expect(await item('b')).toBe('unknown');
  expect(grantsOnly).toHaveBeenCalledExactlyOnceWith(tx, paper.id, 2, 3);
});

it('授权链不连续时拒绝旧展示，新快照须重新验证', async () => {
  grantsOnly.mockResolvedValueOnce(false);
  const item = openItems();
  expect(await item('a')).toBe('unknown');
  expect(await item('b')).toBe('unknown');
  expect(permit).not.toHaveBeenCalled();
  expect(await openItems()('a')).toBe('independent');
  expect(grantsOnly).toHaveBeenCalledTimes(2);
});

it.each([undefined, '2', 0, -1, 1.5, 4])('拒绝无效或未来的展示版本 %s', async rev => {
  row = display(rev);
  expect(await openItems()('a')).toBe('unknown');
  expect(grantsOnly).not.toHaveBeenCalled();
  expect(permit).not.toHaveBeenCalled();
});

it('同版展示无需查询授权链', async () => {
  row = display(3);
  expect(await openItems()('a')).toBe('independent');
  expect(grantsOnly).not.toHaveBeenCalled();
});
