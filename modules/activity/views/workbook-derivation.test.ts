import { expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import { buildStepRepairRevisionInput, submittedSteps } from './derivation-ecf.ts';
import { workbookStepVerdicts } from './workbook-derivation.ts';
import { workbookAssessmentResult, type WorkbookAttempt, type WorkbookRubricAssessmentView } from './workbook-values.ts';

const lines = ['感应电动势 E=BLv', '电流 I=ER', '能量守恒 W=Q'];
const answer = lines.join('\n');
const question = { kind: 'rubric' as const, id: 'q', prompt: '推导感应电流', rubric: '总分 9 分', rubricVersion: '1', explanation: null };
const attempt: WorkbookAttempt = {
  requestId: 'original', submittedAt: '2026-12-10T02:00:00Z', gradingVersion: '1', paperId: 'paper',
  paper: { title: '电磁感应', materialId: null, savedAt: '2026-12-10T01:00:00Z', questions: [question] },
  answers: { q: answer }, feedback: [{ questionId: 'q', result: 'pending', answer, expected: null, explanation: null }],
};

function grade(fields: Partial<WorkbookRubricAssessmentView>): WorkbookRubricAssessmentView {
  return {
    id: 'grade', attemptId: 'attempt', paperId: attempt.paperId, questionId: 'q', requestId: 'grading',
    assessedAt: attempt.submittedAt, assessmentVersion: '1', providerBaseUrl: 'local', rubric: question.rubric, rubricVersion: '1',
    verdict: 'partial', feedback: '请检查列式', evidence: [], trace: [], ...fields,
  };
}

function expectSecond(chain: ReturnType<typeof workbookStepVerdicts>) {
  expect(chain.filter(v => v.status === 'first_divergence')).toMatchObject([{ stepIndex: 1, tentative: false }]);
  expect(chain[2]?.status).not.toBe('first_divergence');
}

it.each([
  ['(1) 满足 3/3', '(2) 未满足 0/3', '(3) 满足 3/3'],
  ['（1）3/3，（2）0/3，（3）3/3'],
  ['第 1 步满足', '第 2 步部分满足', '第 3 步满足'],
  ['(1) met 3/3, (2) unmet 0/3, (3) met 3/3'],
].map(evidence => ({ evidence })))('MAN-273 按分项依据定位，满分步不标红 $evidence', ({ evidence }) => {
  const chain = workbookStepVerdicts(attempt, 'q', [grade({ evidence, feedback: '第 1 步有误' })]);
  expectSecond(chain);
  expect(chain.map(v => v.status)).toEqual(['valid', 'first_divergence', 'valid']);
});

it('保留核查项与原文依据的配对，按零起始步号、状态或得分定位', () => {
  const result = workbookAssessmentResult({
    verdict: 'partial', score: { earned: 6, maximum: 9 }, feedback: '第 3 步有误', trace: [], evidence: lines,
    checks: [
      { stepIndex: 2, status: 'met', earned: 3, maximum: 3 },
      { criterion: '电流', evidence: 'I=ER', status: 'unmet', earned: 0, maximum: 3 },
      { stepIndex: 0, earned: 3, maximum: 3 },
    ],
  });
  const chain = workbookStepVerdicts(attempt, 'q', [grade(result)]);
  expectSecond(chain);
  expect(chain.map(v => v.status)).toEqual(['valid', 'first_divergence', 'valid']);
});

it('多个结构化失分项按最早步号定位，忽略重复引文和越界步号', () => {
  const result = workbookAssessmentResult({
    verdict: 'partial', feedback: '第 1 步有误', trace: [], evidence: lines,
    checks: [
      { stepIndex: 2, state: 'unmet' }, { criterion: '(2)', earned: 1, maximum: 3 },
      { evidence: '=', status: 'unmet' }, { stepIndex: 7, state: 'partial' },
    ],
  });
  expectSecond(workbookStepVerdicts(attempt, 'q', [grade(result)]));
});

it('兼容已保存的逐项评语，倒序多个错步取最早一个', () => {
  const feedback = '(3) 能量（未满足 0/3）· 核对单位\n(2) 电流（部分满足 1/3）· 核对电阻\n(1) 电动势（满足 3/3）· 正确';
  const chain = workbookStepVerdicts(attempt, 'q', [grade({ feedback, evidence: lines })]);
  expectSecond(chain);
  expect(chain[0]?.status).toBe('valid');
});

it('核查原文只匹配唯一行，核查排列顺序与作答顺序无关', () => {
  const critique = { ungradableDimensions: [], verifiableChecks: [
    { checkId: 'power', label: '(3) 能量', state: 'met' as const, observation: '正确' },
    { checkId: 'current', label: '电流', state: 'gap' as const, anchor: { quote: 'I=ER' }, observation: '核对' },
  ] };
  expectSecond(workbookStepVerdicts(attempt, 'q', [grade({ critique })]));
});

it('只有通过项时不把已通过步骤或其他未知步骤猜成错误', () => {
  expect(workbookStepVerdicts(attempt, 'q', [grade({ evidence: ['(3) 满足 3/3'], feedback: '第 3 步有误' })])).toEqual([]);
  const ambiguous = grade({ checks: [{ criterion: '符号', evidence: '=', status: 'unmet' }] });
  expect(workbookStepVerdicts(attempt, 'q', [ambiguous])).toEqual([]);
});

it('正式评估按本题冻结满分和步号判定，忽略其他题和结果顺序', () => {
  const ref = { id: factId('01KFS4AAA00000000000000020'), rev: 1 as Revision };
  const evidence = [{ slotId: 'answer', path: '' }];
  const criteria = ['step-1', 'step-2', 'step-3'].map(criterionId => ({
    criterionId, inputs: evidence, maximum: 3, missingEvidence: 'insufficient-evidence' as const, parameters: {},
    evaluator: { id: 'workbook-text-rubric', version: '1' }, source: { kind: 'product-rubric' as const, ref },
  }));
  const assessmentRelease = { releaseRef: ref, items: [{ itemId: 'q', criteria, slots: [] }] };
  const scored = (criterionId: string, earned: number, itemId = 'q') => ({
    itemId, criterionId, earned, state: 'scored' as const, evidence,
  });
  const result = {
    releaseRef: ref, submissionRef: ref,
    outcomes: [scored('step-1', 0, 'other'), scored('step-3', 3), scored('step-2', 1), scored('step-1', 3)],
  };
  const frozen = { ...attempt, paper: { ...attempt.paper, assessmentRelease } };
  expectSecond(workbookStepVerdicts(frozen, 'q', [], result));
  const partial = { itemId: 'q', criterionId: 'step-2', state: 'partial' as const, evidence, reason: '待核对' };
  expectSecond(workbookStepVerdicts(frozen, 'q', [], { ...result, outcomes: [scored('step-3', 0), partial] }));
});

it('无分项时保留否定句、倒序错步与待确认回退，单步修补刷新后按原答重算', () => {
  const feedback = '第 1 步没有错误，第 3 步有误，第 2 步公式错了';
  const grades = [grade({ feedback })];
  const initial = workbookStepVerdicts(attempt, 'q', grades);
  expect(initial[1]?.status).toBe('first_divergence');
  expect(initial[1]?.tentative).toBeUndefined();
  expect(workbookStepVerdicts(attempt, 'q', [grade({})])[2]?.tentative).toBe(true);
  const repair = buildStepRepairRevisionInput({
    parentSubmissionId: '01KFS4AAA00000000000000020', repairedStepIndex: 1, originalSteps: submittedSteps(answer), revisedStepText: 'I=E/R',
  });
  expect(repair).toMatchObject({ evidenceTrack: 'assisted_weak', independentStrongEvidence: false });
  const saved = { repairedStepIndex: repair.repairedStepIndex, correctedAnswer: repair.revisionText, verdict: 'correct' };
  const chain = workbookStepVerdicts(attempt, 'q', grades, undefined, saved);
  expect(chain[1]).toEqual({ stepIndex: 1, stepText: 'I=E/R', status: 'valid' });
  expect(workbookStepVerdicts(attempt, 'q', grades, undefined, structuredClone(saved))).toEqual(chain);
  expect(attempt.answers.q).toBe(answer);
});
