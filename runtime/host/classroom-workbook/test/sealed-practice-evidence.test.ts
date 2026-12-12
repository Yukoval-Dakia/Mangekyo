import { beforeEach, expect, it, vi } from 'vitest';
import { FactNotFoundError, factId, learnerId, type FactId, type ReadTransaction, type Revision, type Tick } from '@mangekyo/kernel';
import { openMountedWorkbookItems, readRev1Facts, workbookItemHistory } from '@mangekyo/module-activity/views/evidence-read';
import { loadWorkbookDetail } from '@mangekyo/module-activity/views/workbook-operations';
import {
  gradeWorkbook, workbookDraft, workbookGradingVersion, workbookQuestionsView,
} from '@mangekyo/module-activity/views/workbook-values';
import { sealedAssessment } from '../sealed-practice.ts';

type Row = { id: FactId; type: string; data: unknown; tick: string; retracted?: boolean; first?: unknown };
const rows: Row[] = [];
const reads = vi.hoisted(() => ({
  listFactIds: vi.fn(async (_tx, q) =>
    rows.filter(r => q.types.includes(r.type) && (q.includeRetracted || !r.retracted)).map(r => r.id).sort()),
  listFactsStatus: vi.fn(async (_tx, ids) => rows.filter(r => ids.includes(r.id)).reverse().map(r => ({
    id: r.id, type: r.type, currentRev: r.retracted ? 2 : 1, retractedRev: r.retracted ? 2 : null,
  }))),
  readCurrentFactValues: vi.fn(async (_tx, ids) => rows.filter(r => ids.includes(r.id)).map(r => ({ id: r.id, value: r.data }))),
  listRevisionProvenance: vi.fn(async (_tx, refs: { id: string; rev: number }[]) =>
    rows.filter(r => refs.some(ref => ref.id === r.id && ref.rev === 1))
      .map(r => ({ id: r.id, rev: 1, tick: r.tick, author: 'learner' }))),
  readFactCommandBirth: vi.fn(async (_tx, id) => {
    const row = rows.find(r => r.id === id);
    return row && { author: 'learner', data: row.first ?? row.data };
  }),
  readFactOrigin: vi.fn(async () => ({ tick: '3', author: 'learner' })),
  readSlotDerivations: vi.fn(async () => []),
  listLiveFactRows: vi.fn(async () => rows.filter(row => row.type === 'activity.workbookPresentation')),
  createCommandReadContext: vi.fn(() => ({})),
}));
vi.mock('@mangekyo/kernel', async original => ({ ...await original<object>(), ...reads }));
vi.mock('@mangekyo/kernel/host-api', async original => ({ ...await original<object>(), ...reads }));

const tx = { learner: learnerId('01KFS4AAA00000000000000000') } as ReadTransaction;
const paper = factId('01KFS4AAA00000000000000001');
const other = factId('01KFS4AAA00000000000000002');
const attempt = factId('01KFS4AAA00000000000000003');
const question = factId('01KFS4AAA00000000000000004');
const item = { id: 'q1', sourceQuestionRef: { id: question, rev: 1 } };
const target = { paper: { id: paper, rev: 1 as Revision }, itemId: 'q1' };
const submitted = { paperId: other, paper: { questions: [item] }, feedback: [{ questionId: 'q1', result: 'incorrect' }] };

beforeEach(() => {
  vi.clearAllMocks();
  reads.createCommandReadContext.mockReturnValue({});
  rows.length = 0;
  rows.push(
    { id: other, type: 'activity.workbookPaper', data: { questions: [item] }, tick: '2' },
    { id: paper, type: 'activity.workbookPaper', data: { questions: [item] }, tick: '1' },
    { id: attempt, type: 'activity.workbookAttempt', data: submitted, tick: '3' },
  );
});

it('同源未答卷封闭已答卷的题面，撤回记录不算已答，空目标不读库', async () => {
  expect(await sealedAssessment(tx, [])).toBe(false);
  expect(reads.listFactIds).not.toHaveBeenCalled();
  expect(await sealedAssessment(tx, [attempt])).toBe(true);
  expect(reads.listFactsStatus).toHaveBeenCalledTimes(1);
  expect(reads.readCurrentFactValues).toHaveBeenCalledTimes(1);
  expect(reads.listFactsStatus.mock.calls[0]?.[1]).toEqual([paper, other, attempt]);
  rows.push({ id: question, type: 'activity.workbookAttempt', data: { paperId: paper }, tick: '4' });
  expect(await sealedAssessment(tx, [attempt])).toBe(false);
  rows.at(-1)!.retracted = true;
  expect(await sealedAssessment(tx, [attempt])).toBe(true);
});

it('只有显式允许非 ULID 时才展开非标准目标的卷面关联', async () => {
  rows.push({ id: 'legacy' as FactId, type: 'other', data: { paperId: paper }, tick: '4' });
  expect(await sealedAssessment(tx, ['legacy'])).toBe(false);
  expect(await sealedAssessment(tx, ['legacy'], { filterUlids: false })).toBe(true);
});

it('按后测 ID 和卷 ID 识别交卷，撤回后重新封闭，缺正文仍按卷 ID 封闭', async () => {
  rows.length = 0;
  rows.push(
    { id: paper, type: 'activity.retentionPaper', data: undefined, tick: '1' },
    { id: other, type: 'activity.retentionPosttest', data: { paper: { id: paper } }, tick: '2' },
    { id: attempt, type: 'activity.retentionPosttestSubmission', data: { paperId: other }, tick: '3' },
  );
  expect(await sealedAssessment(tx, [paper])).toBe(false);
  rows[2]!.data = { paperId: paper };
  expect(await sealedAssessment(tx, [other])).toBe(false);
  rows[2]!.retracted = true;
  expect(await sealedAssessment(tx, [paper])).toBe(true);
  rows[1]!.retracted = true;
  expect(await sealedAssessment(tx, [paper])).toBe(true);
});

it('历史保留撤回前的作答、顺序和当前值，跨卷反馈受截止刻度与窗口约束', async () => {
  rows[2] = { ...rows[2]!, retracted: true, data: null, first: submitted };
  const history = await readRev1Facts(tx, ['activity.workbookPaper', 'activity.workbookAttempt']);
  expect(history.map(row => row.id)).toEqual([paper, other, attempt]);
  expect(history[2]).toMatchObject({ data: submitted, currentData: null, currentRev: 2, tick: '3' });
  expect(await workbookItemHistory(tx, target, '3' as Tick)).toEqual({ seen: false, cross_help: false });
  expect(await workbookItemHistory(tx, target, '4' as Tick)).toEqual({ seen: true, cross_help: true });
  expect(await workbookItemHistory(tx, target, '5' as Tick, undefined, '4' as Tick)).toEqual({ seen: true, cross_help: false });
});

it('没有展示许可见证时保留未知，拒绝将跨卷反馈计为独立作答', async () => {
  const read = { fact: async () => { throw new Error('不应访问其他事实'); } };
  const readItem = openMountedWorkbookItems(tx, read);
  const submission = { learner: tx.learner, id: attempt, rev: 1 as Revision };
  const result = await readItem(submission, target.paper, target.itemId, '4' as Tick);
  expect(result.process.helpLevel).toBe('unknown');
  expect(result.relevant).toEqual([]);
  const later = await readItem(submission, target.paper, 'q2', '5' as Tick);
  expect(later.process.helpLevel).toBe('unknown');
  expect(reads.listLiveFactRows).toHaveBeenCalledTimes(1);
  expect(reads.listFactIds.mock.calls.some(([, query]) => query.types.includes('activity.workbookPaper'))).toBe(false);
  expect(reads.listFactIds.mock.calls.filter(([, query]) => query.types.includes('activity.workbookAttempt'))).toHaveLength(1);
  expect(reads.listFactIds.mock.calls.filter(([, query]) => query.types.includes('activity.helpExposure'))).toHaveLength(1);
  await openMountedWorkbookItems(tx, read)(submission, target.paper, target.itemId, '4' as Tick);
  expect(reads.listLiveFactRows).toHaveBeenCalledTimes(2);
});

it('同一快照跨卷只枚举一次，是否已有反馈仍按各次作答的截止时刻判断', async () => {
  const display = factId('01KFS4AAA00000000000000005');
  const permit = factId('01KFS4AAA00000000000000006');
  rows.push({
    id: display, type: 'activity.workbookPresentation', tick: '2',
    data: { paper: target.paper, kind: 'question', phase: 'displayed', items: ['q1'], permit },
  });
  const fact = vi.fn(async () => ({ purpose: ['storage'] }));
  reads.createCommandReadContext.mockReturnValue({ fact });
  const read = { fact: async () => { throw new Error('不应访问其他事实'); } };
  const submission = { learner: tx.learner, id: attempt, rev: 1 as Revision };
  const open = openMountedWorkbookItems(tx, read);
  const project = async (cutoff: string) => (await open(submission, target.paper, 'q1', cutoff as Tick)).process.helpLevel;
  expect(await project('3')).toBe('independent');
  expect(await project('4')).toBe('unknown');
  expect(fact).toHaveBeenCalledTimes(2);
  expect(reads.listFactIds.mock.calls.filter(([, query]) => query.types.includes('activity.workbookPaper'))).toHaveLength(1);
});

it('详情按冻结试卷展示错误和可订正题，失去原卷后隐藏带卷版作答，并保留旧版无卷版作答', async () => {
  const draft = workbookDraft({ title: '试卷', questions: [{ kind: 'exact', prompt: '二加二', answers: ['4'] }] });
  const frozen = { ...draft, savedAt: '2026-11-19T00:00:00.000Z' };
  const record = {
    paperId: paper, paper: frozen, requestId: 'submit-01', submittedAt: '2026-11-19T00:01:00.000Z',
    gradingVersion: workbookGradingVersion, ...gradeWorkbook(frozen, { q1: '3' }),
  };
  const rev = 1 as Revision;
  let readable = true;
  let versioned = true;
  const second = factId('01KFS4AAA00000000000000005');
  const fact = vi.fn(async (id: FactId) => {
    const ref = { learner: tx.learner, id, rev };
    if (id === paper && readable) return { ref, type: 'activity.workbookPaper', value: frozen, accessEpoch: '1' };
    if (id !== attempt && id !== second) throw new FactNotFoundError();
    const value = versioned ? { ...record, paperRev: rev } : record;
    return { ref, type: 'activity.workbookAttempt', value, accessEpoch: '1' };
  });
  reads.createCommandReadContext.mockReturnValue({ fact });
  const open = () => loadWorkbookDetail(
    tx, paper, { paper: frozen, revision: rev, epoch: '1' }, async p => workbookQuestionsView(p), async () => undefined,
  );
  expect((await open()).attempts).toMatchObject([{
    id: attempt, paperRev: rev, correctionItemIds: ['q1'], feedback: [{ result: 'incorrect' }], questions: [{ id: 'q1' }],
  }]);
  rows.push({ id: second, type: 'activity.workbookAttempt', data: record, tick: '5' });
  fact.mockClear();
  expect((await open()).attempts.map(entry => entry.id)).toEqual([attempt, second]);
  expect(fact.mock.calls.filter(([id]) => id === paper)).toHaveLength(1);
  rows.pop();
  readable = false;
  expect((await open()).attempts).toEqual([]);
  versioned = false;
  expect((await open()).attempts).toMatchObject([{ id: attempt, questions: [] }]);
});

it('目标只展开一层，不把候选中的所有卷面关联作为请求目标', async () => {
  rows.push({ id: question, type: 'other', data: { paperId: other }, tick: '5' });
  const indirect = factId('01KFS4AAA00000000000000007');
  rows.push({ id: indirect, type: 'other', data: { materialId: other }, tick: '6' });
  expect(await sealedAssessment(tx, [indirect])).toBe(false);
});

it('缺少当前修订值的未作答试卷仍保留封闭状态', async () => {
  reads.readCurrentFactValues.mockResolvedValueOnce([]);
  expect(await sealedAssessment(tx, [paper])).toBe(true);
});

it('非授权错误继续上抛', async () => {
  const failure = new Error('读取中断');
  reads.listFactsStatus.mockRejectedValueOnce(failure);
  await expect(sealedAssessment(tx, [attempt])).rejects.toBe(failure);
});
