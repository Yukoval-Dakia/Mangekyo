import { expect, it, vi } from 'vitest';
import { factId, learnerId, type FactId, type Revision, type Tick } from '@mangekyo/kernel';
import { workbookAnswerDisplayCandidates } from '../views/evidence-read.ts';
import { workbookAttemptType, workbookPaperType } from '../views/workbook-values.ts';
import { workbookPresentationType } from '../views/workbook-presentation-values.ts';

const id = (n: number) => factId(`01KFS4AAA0000000000000000${n}`);
const tx = { learner: learnerId(id(0)), query: async () => { throw new Error('意外读取'); } };
const source = { id: id(1), rev: 2 as Revision };
const paper = { questions: [{ id: 'item', sourceQuestionRef: { id: source.id, rev: 1 } }] };
const attempt = { paperId: id(2), paper };
const display = {
  kind: 'solution', phase: 'displayed', items: ['item'], paper: { id: id(2), rev: 1 }, submission: { id: id(3), rev: 1 },
};
const rows = [
  { id: id(2), type: workbookPaperType, data: paper, createdTick: '1' },
  { id: id(3), type: workbookAttemptType, data: attempt, createdTick: '3' },
  ...[7, 6, 5, 4, 3].map(n => ({
    id: id(n === 3 ? 8 : n), type: workbookPresentationType, data: display, createdTick: String(n),
  })),
];
const live = vi.fn(async (_tx: unknown, query: { types: string[] }) =>
  rows.filter(row => query.types.includes(row.type)).map(row => ({ ...row, currentRev: 1 })));
const currentSource = vi.fn(async () => [{ id: source.id, value: '原题' }]);
vi.mock('@mangekyo/kernel', async original => ({
  ...await original<object>(),
  listFactsStatus: async () => [{ currentRev: 2, retractedRev: null }],
  readCurrentFactValues: () => currentSource(),
  listLiveFactRows: (...args: Parameters<typeof live>) => live(...args),
  readFactCommandBirth: async (_tx: unknown, key: FactId) => ({
    data: key === source.id ? '原题' : key === id(6) ? { ...display, items: [] } : rows.find(r => r.id === key)?.data,
  }),
}));

it('按用途只取截止时刻内的展示，排除被改写和交卷同刻的记录，限额只计核验通过的候选', async () => {
  const candidates = (limit: number) => workbookAnswerDisplayCandidates(tx, source, '6' as Tick, 'teaching', limit);
  const expected = (n: number) => ({ display_id: id(n), paper_id: id(2), attempt_id: id(3) });
  expect(await candidates(1)).toEqual([expected(5)]);
  expect(await candidates(3)).toEqual([expected(5), expected(4)]);
  expect(live.mock.calls[0]?.[1]).toMatchObject({ types: [workbookPresentationType], order: 'created_desc' });
  for (const [, query] of live.mock.calls) expect(query).toMatchObject({ purposes: ['teaching'] });
  currentSource.mockResolvedValueOnce([{ id: source.id, value: '改写后的题目' }]);
  expect(await candidates(3)).toEqual([]);
});
