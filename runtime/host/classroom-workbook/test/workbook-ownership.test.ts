import { defaultStored, flatten } from '@mangekyo/executor-llm-transport/settings';
import { beforeEach, expect, it, vi } from 'vitest';
import {
  FactNotFoundError, FactReadDeniedError, factId, stableId,
  type Db, type DbTransaction, type FactId, type LoadedModule, type Revision,
} from '@mangekyo/kernel/host-api';
import { recordWorkbookCorrection, workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { recordWorkbookPresentationCommand, workbookPresentationType } from '@mangekyo/module-activity/views/workbook-presentation-values';
import {
  gradeWorkbook, saveWorkbookPaperCommand, submitWorkbookAttemptCommand,
  workbookAssessmentConsent, workbookAttemptType, workbookDraft, workbookGradingVersion, workbookPaper, workbookPaperType,
} from '@mangekyo/module-activity/views/workbook-values';
import { workbookAttachmentFileLimit } from '@mangekyo/module-activity/views/workbook-attachments';
import { prepareWorkbookRelease, workbookTextEvaluator } from '../workbook-assessment.ts';
import { openWorkbook, parseWorkbookAttachmentMultipart } from '../workbook.ts';

const { fact, watermark, handle, rows, lockedTx, recorded } = vi.hoisted(() => ({
  fact: vi.fn(), watermark: vi.fn(), handle: vi.fn(), rows: vi.fn(), recorded: vi.fn(),
  lockedTx: vi.fn(async run => run({ learner: '01KFS4AAA00000000000000000' })),
}));
vi.mock('@mangekyo/kernel', async original => ({
  ...await original<object>(), createCommandReadContext: () => ({ fact }), listLiveFactRows: rows,
  readFactCommandBirth: async () => ({ data: {} }), readFactOrigin: async () => ({ tick: '1' }),
  listFactsStatus: async (_tx: unknown, ids: FactId[]) => Promise.all(ids.map(async id => ({ id, type: (await fact(id)).type }))),
  readSlotDerivations: async () => [], readLearnerClock: async () => '1',
}));
vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<object>(), assertDeletionWatermark: watermark, assertUnburned: vi.fn(),
  readRecordedCommand: recorded, deletionWatermark: async () => '8',
}));
vi.mock('../../core/index.ts', async original => ({
  ...await original<object>(), storageRead: () => ({ fact }), openIntakeObjects: () => ({}),
  loadSettings: async () => flatten(defaultStored('http://127.0.0.1:3425/v1', 'paid')),
  studioHost: () => ({ lockedTx, snapshot: lockedTx, boundHandler: () => handle }),
}));

const paperId = factId('01KFS4AAA00000000000000001');
const attemptId = factId('01KFS4AAA00000000000000002');
const savedAt = '2026-12-04T00:00:00.000Z';
const paper = workbookPaper({
  title: '试卷', savedAt, questions: [{ id: 'q1', kind: 'numeric', prompt: '二加二', answer: 4, tolerance: 0 }],
});
const submitted = {
  paper, paperId, paperRev: 1, gradingVersion: workbookGradingVersion, submittedAt: savedAt,
  requestId: 'original-1', ...gradeWorkbook(paper, { q1: '3' }),
};
const open = () => openWorkbook({} as Db, {} as LoadedModule, { capture: {} as LoadedModule });
const saved = new Map<string, { type: string; value: unknown }>();
beforeEach(() => {
  vi.clearAllMocks();
  saved.clear();
  saved.set(paperId, { type: workbookPaperType, value: paper });
  saved.set(attemptId, { type: workbookAttemptType, value: submitted });
  fact.mockImplementation(async (id: string) => {
    const row = saved.get(id);
    if (!row) throw new FactNotFoundError();
    return { ...row, ref: { id, rev: 1, learner: '01KFS4AAA00000000000000000' }, purpose: ['storage'], accessEpoch: '3' };
  });
  rows.mockImplementation(async () => [...saved].flatMap(([id, row]) =>
    row.type === workbookCorrectionType ? [{ id, data: row.value, createdTick: '5' }] : []));
  handle.mockResolvedValue({ state: 'done' });
  recorded.mockResolvedValue(null);
});

it('宿主在同一锁内先核水位再订正，同一作答、代次和规范化答案重放不重复写入', async () => {
  const workbook = open();
  const correct = (answer: string | number) => workbook.correct(paperId, attemptId, { attemptRev: 1, itemId: 'q1', answer }, '9');
  const id = factId(stableId('workbook-correction', attemptId, '1', '3', 'q1'));
  const first = await correct('4');
  expect(first).toEqual({ id, verdict: 'correct', correctedAnswer: 4 });
  expect(watermark).toHaveBeenCalledWith({ learner: '01KFS4AAA00000000000000000' }, '9');
  expect(watermark.mock.invocationCallOrder[0]).toBeLessThan(handle.mock.invocationCallOrder[0]!);
  expect(handle).toHaveBeenCalledWith(expect.objectContaining({ type: recordWorkbookCorrection, id, deletionWatermark: '9' }));
  saved.set(id, { type: workbookCorrectionType, value: {
    ...first, paperId, attempt: { id: attemptId, rev: 1 }, itemId: 'q1', accessEpoch: '3', correctedAt: savedAt,
  } });
  expect(await correct(4)).toEqual(first);
  expect(handle).toHaveBeenCalledTimes(1);
  handle.mockResolvedValueOnce({ state: 'undone' });
  await expect(correct(5)).rejects.toMatchObject({ status: 409 });
  expect(handle.mock.calls[1]?.[0].id).toBe(stableId('workbook-correction', attemptId, '1', '3', 'q1', '[5,null]'));
  watermark.mockRejectedValueOnce(new Error('水位过期'));
  await expect(correct(5)).rejects.toThrow('水位过期');
  expect(handle).toHaveBeenCalledTimes(2);
});

it('解答呈现重放仍须重开许可和反馈，撤权或范围不符不得再调用命令', async () => {
  const workbook = open();
  const scope = { kind: 'solution', paper: { id: paperId, rev: 1 }, items: ['q1'], submission: { id: attemptId, rev: 1 } };
  const permitData = { ...scope, phase: 'permit' };
  const permit = stableId(recordWorkbookPresentationCommand, JSON.stringify(permitData));
  expect(await workbook.recordPresentation(paperId, permitData)).toEqual({ permit });
  saved.set(permit, { type: workbookPresentationType, value: permitData });
  const display = { ...scope, phase: 'displayed', permit };
  expect(await workbook.recordPresentation(paperId, display)).toEqual({
    recorded: true, displayId: stableId(recordWorkbookPresentationCommand, JSON.stringify(display)),
  });
  fact.mockRejectedValueOnce(new FactReadDeniedError('purpose', '用途已撤回'));
  await expect(workbook.recordPresentation(paperId, display)).rejects.toMatchObject({ status: 403 });
  await expect(workbook.recordPresentation(paperId, { ...display, items: ['q2'] })).rejects.toMatchObject({ status: 400 });
  saved.delete(permit);
  await expect(workbook.recordPresentation(paperId, display)).rejects.toMatchObject({ status: 404 });
  expect(handle).toHaveBeenCalledTimes(2);
});

it('帮助挂载拒绝重复卷版，非评分标准题在发出批改请求前返回 400', async () => {
  const workbook = open();
  const query = new URLSearchParams('paperRev=1&paperRev=1');
  expect(() => workbook.readingLabels(paperId, query, new AbortController().signal)).toThrow('帮助版本无效');
  await expect(workbook.assess(paperId, attemptId, {
    requestId: 'rubric-assess', questionId: 'q1', consent: workbookAssessmentConsent, providerBaseUrl: 'fixture',
  })).rejects.toMatchObject({ status: 400, message: '这道题没有可用的参考要点。' });
  expect(handle).not.toHaveBeenCalled();
});

it('同地址改用带密钥模型后拒绝旧的本机零费请求', async () => {
  const draft = workbookDraft({ title: '生物', questions: [{ id: 'q1', kind: 'rubric', prompt: '说明理由', rubric: '检查结果。' }] });
  const frozen = workbookPaper({ ...draft, savedAt });
  saved.set(paperId, { type: workbookPaperType, value: frozen });
  saved.set(attemptId, { type: workbookAttemptType, value: { ...submitted, paper: frozen, ...gradeWorkbook(frozen, { q1: '理由' }) } });
  await expect(open().assess(paperId, attemptId, {
    requestId: 'local-only', questionId: 'q1', consent: workbookAssessmentConsent,
    providerBaseUrl: 'http://127.0.0.1:3425/v1', localOnly: true,
  })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('重新确认') });
  expect(handle).not.toHaveBeenCalled();
});

it('已登记自动评估的题目拒绝重复手动批改，返回 409', async () => {
  const ref = { id: paperId, rev: 1 };
  const draft = workbookDraft({ title: '按题授权', questions: [{ id: 'q1', kind: 'rubric', prompt: '说明理由', rubric: '检查结果。' }] });
  const assessmentRelease = prepareWorkbookRelease({
    items: [{
      itemId: 'q1', promptRef: ref, slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
      criteria: [{
        criterionId: 'result', inputs: [{ slotId: 'answer', path: '' }], evaluator: workbookTextEvaluator, maximum: 1,
        missingEvidence: 'insufficient-evidence', parameters: { routeId: 'q1' },
        source: { kind: 'product-rubric', ref, path: '/questions/0/rubric' },
      }],
    }],
  }, paperId, draft);
  const frozen = workbookPaper({ ...draft, savedAt, assessmentRelease });
  saved.set(paperId, { type: workbookPaperType, value: frozen });
  saved.set(attemptId, { type: workbookAttemptType, value: { ...submitted, paper: frozen, ...gradeWorkbook(frozen, { q1: '理由' }) } });
  await expect(open().assess(paperId, attemptId, {
    requestId: 'automatic-1', questionId: 'q1', consent: workbookAssessmentConsent, providerBaseUrl: 'fixture',
  })).rejects.toMatchObject({ status: 409, message: '交卷后会自动批改这道题，请刷新查看进度。' });
  expect(handle).not.toHaveBeenCalled();
});

it('附件表单仅允许单值，表内删除水位优先，图片校验失败保留原状态码', async () => {
  const form = new FormData();
  form.set('file', new Blob(['image'], { type: 'image/png' }), 'q.png');
  const parse = async () => {
    const body = new Response(form);
    return parseWorkbookAttachmentMultipart(new Uint8Array(await body.arrayBuffer()), body.headers.get('content-type')!, '7');
  };
  const parsed = await parse();
  expect(parsed).toMatchObject({ deletionWatermark: '7', filename: 'q.png', declaredType: 'image/png' });
  expect(parsed).not.toHaveProperty('itemId');
  form.set('deletionWatermark', '9');
  expect(await parse()).toMatchObject({ deletionWatermark: '9' });
  form.append('deletionWatermark', '10');
  await expect(parse()).rejects.toMatchObject({ status: 400 });
  await expect(parseWorkbookAttachmentMultipart(new Uint8Array(), 'text/plain')).rejects.toMatchObject({ status: 415 });
  const workbook = open();
  expect(() => workbook.uploadAttachment(paperId, { bytes: Buffer.from('fake') })).toThrow(expect.objectContaining({ status: 415 }));
  const oversized = Buffer.alloc(workbookAttachmentFileLimit + 1);
  expect(() => workbook.uploadAttachment(paperId, { bytes: oversized })).toThrow(expect.objectContaining({ status: 413 }));
  expect(lockedTx).not.toHaveBeenCalled();
});

it('同伴重放订正后换数练习时保留原题边、保存时刻和调用者身份', async () => {
  const requestId = 'rewrite-1';
  const id = factId(stableId('workbook-paper', requestId));
  const sourceQuestionRef = { id: paperId, rev: 1 as Revision };
  const partEdges = { q1: 'pinned-edge' };
  recorded.mockResolvedValueOnce({ input: { input: { bankDraft: { partEdges }, savedAt } } });
  saved.set(id, { type: workbookPaperType, value: paper });
  handle.mockResolvedValueOnce({ state: 'done', wrote: [{ id }] });
  const workbook = open();
  await expect(workbook.issueCorrectionPractice({} as DbTransaction, requestId, sourceQuestionRef)).resolves.toEqual({ id });
  expect(handle).toHaveBeenCalledWith(expect.objectContaining({
    actor: 'companion', type: saveWorkbookPaperCommand, deletionWatermark: '8',
    input: { id, savedAt, bankDraft: { title: '订正后换数练习', materialId: null, questions: [{ sourceQuestionRef }], partEdges } },
  }));
});

it.each([undefined, 1])('卷版 %s 的同一提交标识不能用新授权重放', async paperRev => {
  const workbook = open();
  const requestId = submitted.requestId;
  const id = factId(stableId('workbook-attempt', paperId, requestId));
  saved.set(id, { type: workbookAttemptType, value: { ...submitted, paperRev, assessmentConsent: ['q1'] } });
  if (paperRev) recorded.mockResolvedValue({
    type: submitWorkbookAttemptCommand, state: 'done',
    input: { actor: 'learner', purpose: 'storage', input: {
      id, data: { requestId, paperId, paperRev, submittedAt: savedAt, answers: { q1: '3' }, assessmentConsent: ['q1'] },
    } },
  });
  const input = { requestId, paperRev, answers: { q1: '3' } };
  const changed = workbook.submit(paperId, { ...input, assessmentConsent: [] });
  await expect(changed).rejects.toMatchObject({ status: 409, message: '同一个提交标识已经用于不同的作答。' });
  if (paperRev) {
    expect(recorded).toHaveBeenCalledWith(expect.anything(), stableId('submit-versioned-workbook-attempt', requestId));
    const read = fact.getMockImplementation()!;
    fact.mockImplementation((key, mode) => {
      if (key === paperId && mode?.mode === 'pinned') throw new FactReadDeniedError('purpose', '用途已撤回');
      return read(key, mode);
    });
    await expect(workbook.submit(paperId, { ...input, assessmentConsent: ['q1'] })).rejects.toMatchObject({ status: 403 });
  } else {
    expect(recorded).not.toHaveBeenCalled();
  }
  expect(handle).not.toHaveBeenCalled();
});
