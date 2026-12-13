import { expect, it, vi } from 'vitest';
import { factId, type ReadContext, type Revision, type Tick } from '@mangekyo/kernel';
import { evaluateBankCriterion, frozenWorkbookSubmission, validateBankItem } from '../views/question-assessment.ts';
import { verifyFrozenWorkbookClaims } from '../views/retention-history.ts';
import {
  assertWorkbookAssessmentConsent, AssessmentInputUnavailable, boundedWorkbookReply, legacyRubricInput,
  readWorkbookAssessmentInputs, workbookTextEvaluator,
} from '../views/workbook-assessment-values.ts';
import { gradeWorkbookCorrectionAnswer } from '../views/workbook-correction.ts';
import {
  gradeWorkbook, workbookAssessmentRequest, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
} from '../views/workbook-values.ts';
import { scoreReleaseItem } from '../views/validation.ts';
import { retentionFreezeRequest } from '../views/retention-posttest.ts';

const id = factId('01KFS4AAA00000000000000010');
const ref = { id, rev: 1 as Revision };
const provenance = vi.fn(async () => [{ tick: '1' }]);
vi.mock('@mangekyo/kernel', async original => ({
  ...await original<object>(), listRevisionProvenance: () => provenance(),
}));
const savedAt = '2026-11-19T00:00:00.000Z';
const paper = workbookPaper({
  title: '独立作答', savedAt, questions: [
    { id: 'a', prompt: '复述', kind: 'exact', answers: ['A B'] },
    { id: 'b', prompt: '自检', kind: 'exact', answers: ['B'], selfCheck: true },
    { id: 'c', prompt: '解释', kind: 'rubric', rubric: '依据', rubricVersion: 'rubric-v1' },
    { id: 'd', prompt: '计算', kind: 'numeric', answer: 0.3, tolerance: 0.1 },
  ],
});
const stored = {
  paperId: id, paper, requestId: 'request-1', submittedAt: savedAt, gradingVersion: 'workbook-v2',
  ...gradeWorkbook(paper, { a: 'Ａ   B', b: 'B', d: '1/5' }), assessmentConsent: ['a'],
};

it('MAN-292 未确认批改时提示先确认', () => {
  expect(() => workbookAssessmentRequest({ questionId: 'c', requestId: 'request-1' })).toThrow('请先确认后再开始批改。');
});

it('交卷、乱序归档与订正保持同一精确答案、容差边界、自检和未作答语义', () => {
  const attempt = workbookAttempt({ ...stored, feedback: [...stored.feedback].reverse() });
  expect(attempt.feedback.map(f => f.result)).toEqual(['correct', 'self-check', 'unanswered', 'correct']);
  const corrections = paper.questions.map((q, i) => gradeWorkbookCorrectionAnswer(attempt, q, i, attempt.answers[q.id]!));
  expect(corrections.map(c => c.verdict)).toEqual(['correct', 'self-check', 'pending', 'correct']);
  expect(corrections[3]?.correctedAnswer).toBe('1/5');
  for (const [index, error] of [[1, '自评题'], [2, '作答不匹配'], [3, '反馈结果无效']] as const) {
    const feedback = stored.feedback.map((f, i) => i === index ? { ...f, result: 'partial' } : f);
    expect(() => workbookAttempt({ ...stored, feedback })).toThrow(error);
  }
});

it('严格判分按题位和标准唯一配对，漏项、重复或越界须保持未知', () => {
  const criteria = [{ criterionId: 'n', maximum: 2 }, { criterionId: 'q', maximum: null }];
  const numeric = { itemId: 'a', criterionId: 'n', state: 'scored', earned: 1 };
  const qualitative = { itemId: 'a', criterionId: 'q', state: 'qualitative' };
  const outcomes = [qualitative, numeric, { ...numeric, itemId: 'b' }];
  expect(scoreReleaseItem(criteria, outcomes, 'a')).toEqual({ earned: 1, maximum: 2 });
  expect(scoreReleaseItem(criteria, [numeric], 'a')).toBeUndefined();
  expect(scoreReleaseItem(criteria, [numeric, ...outcomes], 'a')).toBeUndefined();
  expect(scoreReleaseItem(criteria, [qualitative, { ...numeric, earned: 3 }], 'a')).toBeUndefined();
  expect(scoreReleaseItem(criteria, [numeric], 'a', 'scored-only')).toEqual({ earned: 1, maximum: 2 });
  expect(scoreReleaseItem(criteria, outcomes, 'a', 'all-scored')).toBeUndefined();
});

it('逐题复验授权，代次变化先于作答解码被拒，读取故障原样抛出', async () => {
  const snapshot = { ref, type: workbookAttemptType, accessEpoch: '1', value: stored };
  const fact = vi.fn().mockResolvedValue(snapshot);
  const read = { fact } as Pick<ReadContext, 'fact'>;
  const scope = { releaseRef: ref, submissionRef: ref, releaseEpoch: '1', submissionEpoch: '1' };
  await expect(assertWorkbookAssessmentConsent(read, scope, 'a')).resolves.toBeUndefined();
  await expect(assertWorkbookAssessmentConsent(read, scope, 'b')).rejects.toThrow(AssessmentInputUnavailable);
  fact.mockResolvedValueOnce({ ...snapshot, accessEpoch: '2', value: null });
  await expect(assertWorkbookAssessmentConsent(read, scope, 'a')).rejects.toThrow(AssessmentInputUnavailable);
  fact.mockRejectedValueOnce(new Error('读取故障'));
  await expect(assertWorkbookAssessmentConsent(read, scope, 'a')).rejects.toThrow('读取故障');
});

it('有界评阅回执只保留声明字段，定性结论不得带入得分，错步枚举非法时拒收', () => {
  const reply = { reportedModel: 'm', feedback: '说明', quote: '引文', error_stage: 'execution', materialEvidence: [] };
  const qualitative = { ...reply, state: 'qualitative' };
  expect(boundedWorkbookReply({ ...qualitative, earned: 1, extra: true })).toEqual(qualitative);
  expect(boundedWorkbookReply({ ...reply, state: 'scored' })).toBeNull();
  expect(boundedWorkbookReply({ ...qualitative, error_stage: 'bad' })).toBeNull();
  expect(boundedWorkbookReply({ ...reply, state: 'insufficient-evidence' })).toEqual({
    state: 'insufficient-evidence', reportedModel: 'm',
  });
});

it('后测冻结区分省略、类型错误、标识错误与重复', () => {
  const input = { requestId: 'request-1', itemId: 'a', through: savedAt };
  expect(retentionFreezeRequest(input)).toMatchObject({ condition: 'same-item', priorAttemptIds: [] });
  const parse = (...priorAttemptIds: unknown[]) => retentionFreezeRequest({ ...input, priorAttemptIds });
  expect(() => parse(1)).toThrow('需要记录标识');
  expect(() => parse('bad')).toThrow();
  expect(() => parse(id, id)).toThrow('保持预测请求格式无效');
});

it('冻结复验只复用同一修订出处，第二次读取授权代次变化仍拒绝', async () => {
  type Args = Parameters<typeof verifyFrozenWorkbookClaims>;
  const tick = '2' as Tick;
  const forecast: Args[1]['forecast'] = {
    method: { id: 'forecast', version: '1' },
    input: {
      target: { paper: ref, itemId: 'a', condition: 'same-item', gradingVersion: 'workbook-v2' },
      observations: [{ submission: ref, admittedAt: tick, submittedAt: savedAt, result: 'correct', exposure: { kind: 'independent' } }],
      observedThrough: tick, window: { requestedAt: savedAt, through: savedAt },
    },
  };
  const row = { forecast } as Args[1];
  const witness = { ...ref, kind: 'fact', mode: 'following', accessEpoch: '1' as Tick } as const;
  const fact = vi.fn().mockResolvedValue({ ref, accessEpoch: '1' });
  const open: Args[4] = async read => {
    await read.fact(id, { mode: 'following' });
    await read.fact(id, { mode: 'following' });
    throw new Error('两次复验通过');
  };
  const verify = () => verifyFrozenWorkbookClaims({} as Args[0], row, { fact } as unknown as ReadContext, [witness], open, () => false);
  await expect(verify()).rejects.toThrow('两次复验通过');
  expect(provenance).toHaveBeenCalledTimes(1);
  fact.mockResolvedValueOnce({ ref, accessEpoch: '1' }).mockResolvedValueOnce({ ref, accessEpoch: '2' });
  await expect(verify()).resolves.toBe(false);
  expect(fact).toHaveBeenCalledTimes(4);
  expect(provenance).toHaveBeenCalledTimes(2);
});

it('手动评阅将自动登记与题型、作答无效分开，保留可评阅的原文', () => {
  const attempt = workbookAttempt(stored);
  expect(legacyRubricInput(attempt, 'a')).toMatchObject({ state: 'unavailable', kind: 'invalid' });
  expect(legacyRubricInput(attempt, 'c')).toMatchObject({ state: 'unavailable', kind: 'invalid' });
  attempt.answers.c = '  原答  ';
  expect(legacyRubricInput(attempt, 'c')).toMatchObject({ state: 'ready', answer: '  原答  ' });
  attempt.paper.assessmentRelease = { releaseRef: ref, items: [{ itemId: 'c', slots: [], criteria: [] }] };
  expect(legacyRubricInput(attempt, 'c')).toEqual({
    state: 'unavailable', kind: 'automatic', reason: '此题已经随交卷登记自动评估，请刷新作答查看状态。',
  });
});

it('评阅输入只含冻结作答、评分依据和本次授权，卷面授权代次变更后拒绝复用', async () => {
  const submissionRef = { id: factId('01KFS4AAA00000000000000011'), rev: ref.rev };
  const scope = { releaseRef: ref, submissionRef, releaseEpoch: '1', submissionEpoch: '2' };
  const assessmentRelease = {
    releaseRef: ref, items: [{
      itemId: 'c', promptRef: ref, slots: [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }],
      criteria: [{
        criterionId: 'explain', parameters: { routeId: 'local' }, inputs: [{ slotId: 'answer', path: '' }],
        evaluator: workbookTextEvaluator, maximum: 1,
        missingEvidence: 'insufficient-evidence', source: { kind: 'product-rubric', ref, path: '/questions/2/rubric' },
      }],
    }],
  };
  const frozen = workbookPaper({ ...paper, assessmentRelease });
  const reply = { ...stored, paper: frozen, ...gradeWorkbook(frozen, { c: '原答' }), assessmentConsent: ['c', 'a', 'c'] };
  const submission = { type: workbookAttemptType, ref: submissionRef, accessEpoch: '2', value: reply };
  const release = { type: workbookPaperType, ref, accessEpoch: '1', value: frozen };
  const fact = vi.fn().mockResolvedValueOnce(submission).mockResolvedValueOnce(release);
  const input = await readWorkbookAssessmentInputs({ fact }, scope);
  expect(fact.mock.calls).toEqual([[submissionRef.id, { mode: 'following' }], [id, { mode: 'pinned', rev: 1 }]]);
  expect(input).toMatchObject({
    consent: ['a', 'c'], independent: true, questions: { c: { prompt: '解释', rubric: '依据' } },
    submission: { submissionRef, answers: [{ itemId: 'c', value: { kind: 'text', value: '原答' } }] },
  });
  expect(input).not.toHaveProperty('effects');
  fact.mockResolvedValueOnce(submission).mockResolvedValueOnce({ ...release, accessEpoch: '3' });
  await expect(readWorkbookAssessmentInputs({ fact }, scope)).rejects.toThrow(AssessmentInputUnavailable);
});

it('固定答案选单套命中最多的方案，按有理数比对并拒绝重复方案', () => {
  const inputs = ['x', 'y'].map(slotId => ({ slotId, path: '' }));
  const slots = inputs.map(({ slotId }) => ({ slotId, schemaVersion: '1', fields: [{ path: '', kind: 'numeric' as const }] }));
  const number = (value: string, unit = '米') => ({ kind: 'numeric' as const, value, unit });
  const first = [number('0.5'), number('2')];
  const criterion = {
    criterionId: 'pair', inputs, evaluator: { id: 'frozen-value-match', version: '1' }, maximum: 4,
    missingEvidence: 'insufficient-evidence' as const, source: { kind: 'product-rubric' as const, ref },
    parameters: { alternatives: [first, [number('1'), number('3')]] },
  };
  const item = { itemId: 'q', slots, criteria: [criterion] };
  const score = (...values: ReturnType<typeof number>[]) => {
    const raw = JSON.stringify(values.map((value, i) => ({ ...inputs[i], value })));
    const submission = frozenWorkbookSubmission({ releaseRef: ref, items: [item] }, ref, { q: raw });
    return evaluateBankCriterion(item, criterion, submission);
  };
  expect(score(number('1/2'), number('2'))).toMatchObject({ state: 'scored', earned: 4 });
  expect(score(number('1/2'), number('3'))).toMatchObject({ state: 'scored', earned: 2 });
  expect(score(number('0.5', '厘米'), number('2'))).toMatchObject({ state: 'scored', earned: 2 });
  expect(score(number('0.5'))).toMatchObject({ state: 'partial' });
  const duplicate = { ...criterion, parameters: { alternatives: [first, first] } };
  expect(() => validateBankItem({ ...item, criteria: [duplicate] }, ref)).toThrow('作答方案不能重复');
});
