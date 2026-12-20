import { expect, it, vi } from 'vitest';
import { factId, type ReadContext, type Revision, type Tick } from '@mangekyo/kernel';
import { verifyFrozenWorkbookClaims } from '../views/retention-history.ts';
import {
  assertWorkbookAssessmentConsent, AssessmentInputUnavailable, boundedWorkbookReply, readWorkbookAssessmentInputs,
  workbookTextEvaluator,
} from '../views/workbook-assessment-values.ts';
import { formalItemOutcome, workbookAttemptView } from '../views/workbook.ts';
import { workbookStepVerdicts } from '../views/workbook-derivation.ts';
import { gradeWorkbookCorrectionAnswer } from '../views/workbook-correction.ts';
import {
  gradeWorkbook, workbookAssessmentConsent, workbookAttempt, workbookAttemptRequest, workbookAttemptType,
  workbookPaper, workbookPaperType, type WorkbookPaper,
} from '../views/workbook-values.ts';
import { scoreReleaseItem } from '../views/validation.ts';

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

it('MAN-475 选题不能带出未选题位，归档仍逐题完整且绑定卷版', () => {
  const request = {
    paperId: id, requestId: 'redo-request', paperRev: 1, submittedAt: savedAt, answers: { d: '0.3' },
    focusIds: ['d'],
  };
  const timing = { questionId: 'a', skipped: false, returned: false, effectiveDurationMs: 100 };
  const outside = { questionAttachments: { a: [{ originalId: id, rev: 1 }] } };
  for (const change of [
    { focusIds: [] }, { focusIds: ['d', 'd'] }, { paperRev: undefined }, { answers: { d: '0.3', a: null } },
    outside, { effectiveDurationMs: 100, pacing: { version: 1, items: [timing] } }, { assessmentConsent: ['a'] },
  ]) expect(() => workbookAttemptRequest({ ...request, ...change })).toThrow();
  const consent = workbookAttemptRequest({ ...request, assessmentConsent: workbookAssessmentConsent });
  expect(consent.assessmentConsent).toEqual(['d']);
  const archive = { ...stored, ...consent, ...gradeWorkbook(paper, request.answers) };
  expect(workbookAttempt(archive).answers).toEqual({ a: null, b: null, c: null, d: 0.3 });
  for (const change of [
    outside, { assessmentConsent: ['a'] }, { answers: { d: 0.3 } }, { feedback: archive.feedback.slice(1) },
    { focusIds: ['absent', 'd'] }, { ...gradeWorkbook(paper, { ...request.answers, a: 'A B' }) },
  ]) expect(() => workbookAttempt({ ...archive, ...change })).toThrow();
});

it('MAN-475 整卷和局部重做仅将有非沙箱满分的题库漏答计入分母，缺判分仍未知', () => {
  for (const [evaluator, maximum, total] of [
    ['frozen-value-match', 1, 2], [workbookTextEvaluator.id, null, 1], ['code-test-suite', 1, 1],
  ] as const) {
    const frozen: WorkbookPaper = {
      ...paper,
      questions: [paper.questions[0]!, paper.questions[1]!, {
        id: 'bank', kind: 'bank', sourceQuestionRef: ref, sourceAccessEpoch: '0', prompt: 'B', explanation: null,
        sourceBasis: [], sharedMaterials: [], verification: {},
      }],
      assessmentRelease: { releaseRef: ref, items: [{
        itemId: 'bank', slots: [{ slotId: 's', schemaVersion: '1', fields: [{ kind: 'text', path: '' }] }],
        criteria: [{
          criterionId: 'answer', evaluator: { id: evaluator, version: '1' }, maximum,
          inputs: [{ slotId: 's', path: '' }], parameters: {},
          missingEvidence: 'insufficient-evidence', source: { kind: 'product-rubric', ref },
        }],
      }] },
    };
    const attempt = { ...stored, paper: frozen, ...gradeWorkbook(frozen, { a: 'A B' }) };
    expect(workbookAttemptView(id, attempt, []).total).toBe(total);
    expect(workbookAttemptView(id, { ...attempt, paperRev: ref.rev, focusIds: ['a', 'bank'] }, []).total).toBe(total);
    const result = { releaseRef: ref, submissionRef: ref, outcomes: [] };
    expect(formalItemOutcome(frozen, 'bank', { state: 'incomplete', releaseRef: ref, result })?.result).toBe('unknown');
  }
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

it('MAN-620 推导首错仅依有效判据与绑定，缺证据不猜且保 MAN-273 优先', () => {
  const criteria = ['step-1', 'step-2', 'step-3'].map(criterionId => ({
    criterionId, evaluator: workbookTextEvaluator, maximum: 1, inputs: [{ slotId: 's', path: '' }],
    parameters: {}, missingEvidence: 'insufficient-evidence' as const, source: { kind: 'product-rubric' as const, ref },
  }));
  const frozen = workbookPaper({ ...paper, assessmentRelease: { releaseRef: ref, items: [
    { itemId: 'c', slots: [{ slotId: 's', schemaVersion: '1', fields: [{ kind: 'text', path: '' }] }], criteria },
  ] } });
  const att = { ...stored, paper: frozen, ...gradeWorkbook(frozen, { c: 'x+4=6\nx=3\n2x=6' }) };
  const g = (feedback: string, checks?: unknown[]) => [{
    id: 'g', questionId: 'c', verdict: 'partial' as const, feedback, evidence: [], assessedAt: savedAt,
    ...(checks ? { checks } : {}),
  }] as unknown as Parameters<typeof workbookStepVerdicts>[2];
  const cf = [{ criterion: '第1步与第2步', status: 'unmet', stepRef: 'step-2', stepIndex: 0, evidence: 'x=3' }];
  const s3 = { criterion: '第3步', status: 'unmet', stepRef: 'step-3', evidence: '2x=6' };
  const amb = [
    [...cf, s3],
    [{ criterion: '核对', status: 'unmet', stepRef: '第1步与第2步', evidence: 'x=3' }, s3],
    [{ criterion: '第1步与第2步', status: 'unmet', evidence: 'x=3' }, s3],
    [{ criterion: '核对', status: 'unmet', quote: 'x', evidence: 'x' }, s3],
  ];
  expect([g('第 2 步并没有错'), g('上次第 1 步写错了'), g('第1步和第2步有误'), g('冲突', cf),
    ...amb.map(checks => g('歧义', checks))]
    .flatMap(grades => workbookStepVerdicts(att, 'c', grades))).toEqual([]);
  expect(workbookStepVerdicts(att, 'c', g('第3步', [s3]))[2]).toMatchObject({
    stepIndex: 2, status: 'first_divergence', tentative: false,
  });
  const out = (criterionId: string, earned: number, feedback?: string) =>
    ({ itemId: 'c', criterionId, state: 'scored' as const, earned, evidence: [], ...(feedback ? { feedback } : {}) });
  const formal = { releaseRef: ref, submissionRef: ref,
    outcomes: [out('step-1', 1, '第 1 步有错'), out('step-2', 0, '第 2 步并没有错'), out('step-3', 1)] };
  expect(workbookStepVerdicts(att, 'c', g('第 1 步错了'), formal)).toMatchObject([
    { stepIndex: 0, status: 'valid' }, { stepIndex: 1, status: 'first_divergence', tentative: false },
    { stepIndex: 2, status: 'carried_forward_valid', affectedByStep: 1 },
  ]);
});
