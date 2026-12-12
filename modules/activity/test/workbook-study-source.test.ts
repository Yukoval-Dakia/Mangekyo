import { expect, it, vi } from 'vitest';
import { factId, type FactId, type ReadContext, type ReadTransaction } from '@mangekyo/kernel';
import { readFrozenQuestionText, readSubmittedFeedback, workbookStudyReaders } from '../views/workbook-study-source.ts';
import { workbookAttemptType, workbookPaperType } from '../views/workbook-values.ts';

const ref = (n: number) => ({ id: factId(`01ARZ3NDEKTSV4RRFFQ69G5F${n}`), rev: 1 });
const paperId = ref(10).id;
const attemptId = ref(11).id;
const tx = {} as ReadTransaction;
const savedAt = '2026-12-05T00:00:00.000Z';
const questions = Array.from({ length: 10 }, (_, i) => ({
  id: `q${i}`, kind: 'bank', prompt: `题面${i}`, sourceQuestionRef: ref(20 + i),
  sourceAccessEpoch: '1', sharedMaterials: [], sourceBasis: [], verification: {},
}));
const items = questions.map(({ id, sourceQuestionRef }) => ({
  itemId: id, promptRef: sourceQuestionRef,
  slots: [{ slotId: 'essay', schemaVersion: 'v1', fields: [{ path: '', kind: 'text' }] }],
  criteria: [{
    criterionId: 'open', inputs: [{ slotId: 'essay', path: '' }], maximum: null,
    evaluator: { id: 'evidence-review', version: 'v1' }, missingEvidence: 'insufficient-evidence',
    source: { kind: 'product-rubric', ref: sourceQuestionRef, path: '/rubric' }, parameters: { rubric: '描述原因' },
  }],
}));
const paper = { title: '试卷', savedAt, questions, assessmentRelease: { releaseRef: ref(10), items } };
const attempt = {
  paper, paperId, submittedAt: savedAt, requestId: 'request1', gradingVersion: 'workbook-v1',
  answers: Object.fromEntries(questions.map(q => [q.id, q.id])),
  feedback: questions.map(({ id }) => ({ questionId: id, answer: id, result: 'pending', expected: null })),
};
const asset = {
  kind: 'question', title: '题目', basis: [], promptBlockId: 'stem',
  blocks: [{ id: 'stem', parentId: null, body: { kind: 'text', text: '题干' } }],
};
const context = (fact: unknown) => ({ fact }) as ReadContext;

it('同一快照下的十题标记只读取一次作答，并按教学用途核验十个题源', async () => {
  const storage = vi.fn(async () => ({ type: workbookAttemptType, value: attempt }));
  const teaching = vi.fn(async () => ({ type: 'content.asset', accessEpoch: '1', purpose: ['teaching'], value: asset }));
  const readers = workbookStudyReaders(tx, context(storage), context(teaching));
  for (const q of questions) {
    expect(await readers.question.questionSource(paperId, 1, q.id, attemptId)).toEqual({ title: paper.title, text: q.prompt });
    expect(await readers.answer(attemptId, q.id)).toEqual({ state: 'pending', text: q.id });
    expect(teaching).toHaveBeenCalledWith(q.sourceQuestionRef.id, { mode: 'pinned', rev: 1, requirePurpose: 'teaching' });
  }
  expect(storage).toHaveBeenCalledWith(attemptId, { mode: 'following' });
  expect([storage.mock.calls.length, teaching.mock.calls.length]).toEqual([1, 10]);
});

vi.mock('@mangekyo/kernel', async original => ({ ...await original<object>(), listFactIds: async () => [] }));

it('任一题源撤权或授权代次变化会使新快照的整卷不可读，其他异常向上传递', async () => {
  const storage = context(async () => ({ type: workbookAttemptType, value: attempt }));
  const snapshot = async (purpose: string[], accessEpoch: string) => {
    const teaching = context(async (id: FactId) => ({
      type: 'content.asset', value: asset,
      ...(id === ref(29).id ? { purpose, accessEpoch } : { purpose: ['teaching'], accessEpoch: '1' }),
    }));
    const readers = workbookStudyReaders(tx, storage, teaching);
    const question = await readers.question.questionSource(paperId, 1, 'q0', attemptId);
    expect(await readers.answer(attemptId, 'q1')).toBeUndefined();
    expect(await readers.answer(attemptId, 'q0')).toEqual(question ? await readSubmittedFeedback(storage, attemptId, 'q0') : undefined);
    return question;
  };
  expect(await snapshot(['teaching'], '1')).toEqual({ title: paper.title, text: '题面0' });
  expect(await snapshot(['storage'], '1')).toBeUndefined();
  expect(await snapshot(['teaching'], '2')).toBeUndefined();
  const failed = context(async () => { throw new Error('题源读取失败'); });
  const readers = workbookStudyReaders(tx, storage, failed);
  await expect(readers.question.questionSource(paperId, 1, 'q0', attemptId)).rejects.toThrow('题源读取失败');
});

it('按作答和卷号隔离，题号不存在或作答不属于该卷时不读题源', async () => {
  const storage = context(async (id: FactId) => ({
    type: workbookAttemptType, value: id === attemptId ? attempt : { ...attempt, paper: { ...paper, title: '另一次' } },
  }));
  const teaching = vi.fn(async () => ({ type: 'content.asset', accessEpoch: '1', purpose: ['teaching'], value: asset }));
  const { questionSource } = workbookStudyReaders(tx, storage, context(teaching)).question;
  expect(await questionSource(paperId, 1, 'missing', attemptId)).toBeUndefined();
  expect(await questionSource(ref(12).id, 1, 'q0', attemptId)).toBeUndefined();
  expect(teaching).not.toHaveBeenCalled();
  expect(await questionSource(paperId, 1, 'q0', attemptId)).toMatchObject({ title: paper.title });
  expect(await questionSource(paperId, 1, 'q0', ref(13).id)).toMatchObject({ title: '另一次' });
});

it('无作答时按修订读卷，材料按卷核验，独立题源不能借用另一题的授权', async () => {
  const materialId = ref(14).id;
  const inline = questions.slice(0, 2).map(q => ({ ...q, kind: 'exact', answers: ['正确'] }));
  const storage = vi.fn(async (_id: FactId, { rev }: { rev: number }) => ({
    type: workbookPaperType, value: { title: `版本${rev}`, savedAt, materialId, questions: inline },
  }));
  const teaching = vi.fn(async (id: FactId) => ({ type: id === ref(20).id ? 'content.asset' : 'activity.textMaterial' }));
  const { questionSource } = workbookStudyReaders(tx, context(storage), context(teaching)).question;
  const first = await questionSource(paperId, 1, 'q0', undefined);
  expect(first).toEqual({ title: '版本1', text: '题面0' });
  expect(await questionSource(paperId, 1, 'q1', undefined)).toBeUndefined();
  expect(await questionSource(paperId, 1, 'q0', undefined)).toEqual(first);
  expect(teaching.mock.calls.map(([id]) => id)).toEqual([materialId, ref(20).id, ref(21).id]);
  expect(teaching).toHaveBeenCalledWith(materialId, { mode: 'following', requirePurpose: 'teaching' });
  expect(teaching).toHaveBeenCalledWith(ref(21).id, { mode: 'pinned', rev: 1, requirePurpose: 'teaching' });
  expect(await questionSource(paperId, 2, 'q0', undefined)).toMatchObject({ title: '版本2' });
  expect(storage).toHaveBeenCalledWith(paperId, { mode: 'pinned', rev: 2 });
  expect(await readFrozenQuestionText(tx, context(storage), context(teaching), paperId, 1, 'q0', undefined)).toEqual(first);
});
