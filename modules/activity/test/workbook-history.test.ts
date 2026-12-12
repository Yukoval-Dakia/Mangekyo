import { expect, it, vi } from 'vitest';
import { factId, learnerId, type FactId, type ReadTransaction, type Revision, type Tick } from '@mangekyo/kernel';
import { readControlledWorkbookHelp } from '../views/evidence-read.ts';
import { posttestIssuanceType, posttestSubmissionType, retentionPaperType } from '../views/retention-posttest.ts';
import { helpExposureType } from '../views/help-exposure-values.ts';

const id = (n: number) => factId(`01KFS4AAA0000000000000000${n}`);
const tx = { learner: learnerId(id(0)) } as ReadTransaction;
const rev = 1 as Revision;
const paper = { id: id(1), rev };
const issuance = { id: id(2), rev };
const rows = [
  { id: paper.id, type: retentionPaperType, data: { questions: [{ id: 'i1' }] }, tick: '1' },
  { id: issuance.id, type: posttestIssuanceType, data: { paper }, tick: '2' },
  { id: id(3), type: posttestSubmissionType, data: { paperId: issuance.id }, tick: '4' },
];
const list = vi.fn(async (_tx, q: { types: string[] }) => rows.filter(r => q.types.includes(r.type)).map(r => r.id));
vi.mock('@mangekyo/kernel', async original => ({
  ...await original<object>(),
  listFactIds: (...args: Parameters<typeof list>) => list(...args),
  listFactsStatus: async (_tx: unknown, ids: FactId[]) =>
    rows.filter(r => ids.includes(r.id)).map(r => ({ ...r, currentRev: 1, retractedRev: null })),
  readCurrentFactValues: async () => rows.map(r => ({ id: r.id, value: r.data })),
  listRevisionProvenance: async () => rows.map(r => ({ ...r, author: 'learner', rev })),
}));

it('后测只枚举一次发放、帮助和交卷历史，逐次复验发放权限，严格排除截止时刻的竞争交卷', async () => {
  const read = { fact: async () => { throw new Error('意外读取'); } };
  const lookup = vi.fn(async (_id: FactId): Promise<typeof issuance | undefined> => issuance);
  const project = (cutoff: string) => readControlledWorkbookHelp(tx, read, {
    target: { paper, itemId: 'i1' }, submission: { learner: tx.learner, id: id(4), rev },
    issuanceId: issuance.id, started: '2' as Tick, cutoff: cutoff as Tick,
  }, lookup, async () => true);
  expect((await project('4')).helpLevel).toBe('independent');
  for (const type of [posttestIssuanceType, posttestSubmissionType, helpExposureType]) {
    expect(list.mock.calls.filter(([, query]) => query.types.includes(type))).toHaveLength(1);
  }
  expect((await project('5')).helpLevel).toBe('unknown');
  lookup.mockResolvedValueOnce(undefined);
  expect((await project('4')).helpLevel).toBe('unknown');
  expect(lookup).toHaveBeenCalledTimes(3);
  lookup.mockRejectedValueOnce(new Error('发放读取失败'));
  await expect(project('4')).rejects.toThrow('发放读取失败');
});
