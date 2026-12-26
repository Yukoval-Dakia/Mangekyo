import { describe, expect, it } from 'vitest';
import { assessmentRef as ref, singleItemAssessment } from './test/fixtures/assessment.ts';
import {
  assessmentRelease, assessmentResult, assessmentSubmission, readAssessmentScore, type AssessmentCriterion,
} from './views/assessment-values.ts';
import { evaluateBankCriterion, validateBankItem } from './views/question-assessment.ts';
import { numericEquivalenceEvaluator, rangeConstraintEvaluator } from '../content/views/question-evaluators.ts';
import { boundedWorkbookReply, workbookEvaluation } from './views/workbook-assessment-values.ts';
import { workbookAssessmentResult } from './views/workbook-values.ts';

const releaseRef = ref(10);
const submissionRef = ref(11);
const source = { kind: 'product-rubric' as const, ref: ref(12), path: '/rubric' };
const quantity = { slotId: 'reading', path: '/endpoint/volume' };
const trace = { slotId: 'process', path: '' };
const key = { itemId: 'titration', criterionId: 'volume' };
const refs = { releaseRef, submissionRef };
const release = assessmentRelease({
  releaseRef, items: [{
    itemId: key.itemId,
    slots: [
      { slotId: quantity.slotId, schemaVersion: 'v1', fields: [{ path: quantity.path, kind: 'numeric' }] },
      { slotId: trace.slotId, schemaVersion: 'v1', fields: [{ path: trace.path, kind: 'trace' }] },
    ],
    criteria: [{
      criterionId: key.criterionId, inputs: [quantity, trace], maximum: 2, source,
      evaluator: { id: 'simulation-check', version: 'v2' },
      missingEvidence: 'allow-qualitative', parameters: { requiredEvents: ['open', 'close'] },
    }],
  }],
});
const answers = [
  { itemId: key.itemId, ...quantity, schemaVersion: 'v1', value: { kind: 'numeric', value: 250, unit: 'mL' } },
  { itemId: key.itemId, ...trace, schemaVersion: 'v1', value: { kind: 'trace', ref: ref(15, 4) } },
];
const withOutcome = (outcome: object) => ({ ...refs, outcomes: [{ ...key, ...outcome }] });

describe('frozen assessment values', () => {
  const subset = assessmentSubmission({ ...refs, answers: answers.slice(0, 1) }, release);
  const reason = '等待可核对的轨迹';
  it.each([
    ...['pending', 'insufficient-evidence', 'blocked', 'failed'].map(state => ({ state, reason })),
    { state: 'partial', reason, evidence: [quantity] },
    { state: 'qualitative', feedback: '单位正确', evidence: [quantity] },
  ])('keeps $state unscored and checks evidence against submitted inputs', row => {
    const parse = (extra: object) => assessmentResult(withOutcome({ ...row, ...extra }), release, subset);
    expect(parse({})).toEqual(withOutcome(row));
    expect(readAssessmentScore(withOutcome(row), release, subset)).toBeNull();
    expect(() => parse({ earned: 0 })).toThrow('字段无效');
    if ('evidence' in row) {
      expect(() => parse({ evidence: [] })).toThrow('作答证据');
      expect(() => parse({ evidence: [trace] })).toThrow('已提交的输入');
    }
  });

  it('distinguishes incomplete inputs from unsubmitted work', () => {
    const scored = withOutcome({ state: 'scored', earned: 0, evidence: [quantity] });
    expect(() => readAssessmentScore(scored, release, subset)).toThrow('完整标准输入');
    const absent = assessmentSubmission({ ...refs, answers: [] }, release);
    expect(readAssessmentScore(withOutcome({ state: 'unsubmitted', reason }), release, absent)).toBeNull();
  });

  it('enforces witnessed errorStage in formal assessment', () => {
    const submission = assessmentSubmission({ ...refs, answers }, release);
    const evaluate = (extra: object) => assessmentResult(
      withOutcome({ state: 'scored', earned: 1, evidence: [quantity, trace], ...extra }), release, submission,
    ).outcomes[0];
    expect(evaluate({ errorStage: 'execution' })).toMatchObject({ errorStage: 'execution' });
    expect(evaluate({})).not.toHaveProperty('errorStage');
    for (const bad of [{ errorStage: 'guessing' }, { earned: 2, errorStage: 'execution' }])
      expect(() => evaluate(bad)).toThrow('错步分类');
    const pending = withOutcome({ state: 'pending', reason: '待判', errorStage: 'reading' });
    expect(() => assessmentResult(pending, release, submission)).toThrow('字段无效');
  });

  it('requires a witnessed loss for rubric error stages', () => {
    const rubric = (extra: object) => workbookAssessmentResult({
      verdict: 'incorrect', feedback: '模型错', evidence: ['x=1'], trace: [], ...extra,
    });
    const partial = { verdict: 'partial', score: { earned: 1, maximum: 2 }, errorStage: 'modeling' };
    expect(rubric(partial)).toMatchObject(partial);
    expect(rubric({ evidence: [] })).not.toHaveProperty('errorStage');
    for (const bad of [
      { errorStage: 'bad' }, { verdict: 'correct', errorStage: 'execution' }, { errorStage: 'reading', evidence: [] },
    ]) expect(() => rubric(bad), bad.errorStage).toThrow('错步分类');
  });

  it('rejects unknown error stages and drops them for full credit', () => {
    const reply = { state: 'scored', reportedModel: 'm', feedback: '错', error_stage: 'execution' };
    expect(boundedWorkbookReply({ ...reply, quote: '45', earned: 1, error_stage: 'bad' })).toBeNull();
    const criterion = release.items[0]!.criteria[0]!;
    const run = (quote: string, earned: number) => workbookEvaluation(key, criterion, quote, 'r1', {
      kind: 'done', result: { providerEffectId: 'e1', denied: false, result: { ...reply, quote, earned } },
    }).outcome;
    expect(run('45', 1)).toMatchObject({ state: 'scored', earned: 1, errorStage: 'execution' });
    const full = run('50', 2);
    expect(full).toMatchObject({ state: 'scored', earned: 2 });
    expect(full).not.toHaveProperty('errorStage');
  });

  const range = { target: 10, tolerance: 2, partialMargin: 4 };
  it.each([
    [numericEquivalenceEvaluator, { expected: '-1.5', tolerance: 0 }, '-6/4', { state: 'scored', earned: 2 }],
    [rangeConstraintEvaluator, range, '12', { state: 'scored', earned: 2 }],
    [rangeConstraintEvaluator, range, '15', { state: 'pending', escalation: { reason: 'fast-pass-miss' } }],
  ] as const)('evaluates %j on %j with answer %s', (evaluator, parameters, value, expected) => {
    const input = { slotId: 'reading', path: '' };
    const criterion: AssessmentCriterion = {
      criterionId: 'num', inputs: [input], maximum: 2, evaluator, source, parameters,
      missingEvidence: 'insufficient-evidence',
    };
    const { item, submitText } = singleItemAssessment('bank', [criterion], refs);
    validateBankItem(item, releaseRef);
    expect(evaluateBankCriterion(item, criterion, submitText(value))).toMatchObject(expected);
  });
});
