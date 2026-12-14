import { describe, expect, it } from 'vitest';
import { factId, type Revision } from '@mangekyo/kernel';
import { assessmentRelease, assessmentResult, assessmentSubmission, readAssessmentScore } from './views/assessment-values.ts';
import { evaluateBankCriterion, validateBankItem } from './views/question-assessment.ts';
import { numericEquivalenceEvaluator, rangeConstraintEvaluator } from '../content/views/question-evaluators.ts';
import { boundedWorkbookReply, workbookEvaluation } from './views/workbook-assessment-values.ts';
import { workbookAssessmentResult } from './views/workbook-values.ts';

const ref = (suffix: number, rev = 1) => ({ id: factId(`01ARZ3NDEKTSV4RRFFQ69G5F${suffix}`), rev: rev as Revision });
const releaseRef = ref(10);
const submissionRef = ref(11);
const source = { kind: 'product-rubric' as const, ref: ref(12), path: '/rubric' };
const quantity = { slotId: 'reading', path: '/endpoint/volume' };
const trace = { slotId: 'process', path: '' };
const key = { itemId: 'titration', criterionId: 'volume' };
const draft = {
  releaseRef,
  items: [{
    itemId: key.itemId,
    slots: [
      { slotId: 'reading', schemaVersion: 'v1', fields: [{ path: quantity.path, kind: 'numeric' }] },
      { slotId: 'process', schemaVersion: 'v1', fields: [{ path: trace.path, kind: 'trace' }] },
    ],
    criteria: [{
      criterionId: key.criterionId,
      inputs: [quantity, trace],
      maximum: 2,
      evaluator: { id: 'simulation-check', version: 'v2' },
      source,
      missingEvidence: 'allow-qualitative', parameters: { requiredEvents: ['open', 'close'] },
    }],
  }],
};
const answers = [
  { itemId: key.itemId, ...quantity, schemaVersion: 'v1', value: { kind: 'numeric', value: 250, unit: 'mL' } },
  { itemId: key.itemId, ...trace, schemaVersion: 'v1', value: { kind: 'trace', ref: ref(15, 4) } },
];
const withOutcome = (outcome: object) => ({ releaseRef, submissionRef, outcomes: [{ ...key, ...outcome }] });

describe('frozen assessment values', () => {
  it('preserves partial, qualitative and unresolved states without inventing points', () => {
    const release = assessmentRelease(draft);
    const subset = assessmentSubmission(
      { releaseRef, submissionRef, answers: answers.filter(answer => answer.slotId !== trace.slotId) },
      release,
    );
    const reason = '等待可核对的轨迹';
    expect(() => readAssessmentScore(withOutcome({ state: 'scored', earned: 0, evidence: [quantity] }), release, subset)).toThrow('完整标准输入');
    for (const state of ['pending', 'insufficient-evidence', 'blocked', 'failed', 'partial', 'qualitative']) {
      const fields = state === 'partial' ? { reason, evidence: [quantity] }
        : state === 'qualitative' ? { feedback: '单位正确', evidence: [quantity] } : { reason };
      const candidate = withOutcome({ state, ...fields });
      expect(assessmentResult(candidate, release, subset)).toEqual(candidate);
      expect(readAssessmentScore(candidate, release, subset)).toBeNull();
      expect(() => assessmentResult(withOutcome({ state, ...fields, earned: 0 }), release, subset)).toThrow('字段无效');
      if (state === 'partial' || state === 'qualitative') {
        expect(() => assessmentResult(withOutcome({ state, ...fields, evidence: [] }), release, subset)).toThrow('作答证据');
        expect(() => assessmentResult(withOutcome({ state, ...fields, evidence: [trace] }), release, subset)).toThrow('已提交的输入');
      }
    }
    const absent = assessmentSubmission({ releaseRef, submissionRef, answers: [] }, release);
    expect(readAssessmentScore(withOutcome({ state: 'unsubmitted', reason: '该题未交' }), release, absent)).toBeNull();
  });

  it('enforces witnessed 5-value errorStage across formal and rubric assessment contracts', () => {
    const release = assessmentRelease(draft);
    const submission = assessmentSubmission({ releaseRef, submissionRef, answers }, release);
    const evaluate = (extra: object) => assessmentResult(
      withOutcome({ state: 'scored', earned: 1, evidence: [quantity, trace], ...extra }), release, submission,
    ).outcomes[0];
    expect(evaluate({ errorStage: 'execution' })).toMatchObject({ errorStage: 'execution' });
    expect(evaluate({})).not.toHaveProperty('errorStage');
    for (const bad of [{ errorStage: 'guessing' }, { earned: 2, errorStage: 'execution' }])
      expect(() => evaluate(bad)).toThrow('错步分类');
    const pending = withOutcome({ state: 'pending', reason: '待判', errorStage: 'reading' });
    expect(() => assessmentResult(pending, release, submission)).toThrow();
    expect(
      workbookAssessmentResult({
        verdict: 'partial',
        score: { earned: 1, maximum: 2 },
        errorStage: 'modeling',
        feedback: '模型错',
        evidence: ['x=1'],
        trace: [],
      }).errorStage,
    ).toBe('modeling');
    expect(workbookAssessmentResult({ verdict: 'incorrect', feedback: '旧记录', evidence: [], trace: [] })).not.toHaveProperty('errorStage');
    for (const bad of [
      { verdict: 'incorrect', errorStage: 'bad', feedback: 'f', evidence: ['a'], trace: [] },
      { verdict: 'correct', errorStage: 'execution', feedback: 'f', evidence: ['a'], trace: [] },
      { verdict: 'incorrect', errorStage: 'reading', feedback: 'f', evidence: [], trace: [] },
    ])
      expect(() => workbookAssessmentResult(bad)).toThrow('错步分类');
    expect(
      boundedWorkbookReply({ state: 'scored', reportedModel: 'm', feedback: '错', quote: '45', earned: 1, error_stage: 'bad' }),
    ).toBeNull();
    const run = (a: string, e: number) =>
      workbookEvaluation(key, release.items[0]!.criteria[0]!, a, 'r1', {
        kind: 'done',
        result: {
          providerEffectId: 'e1',
          denied: false,
          result: { state: 'scored', reportedModel: 'm', feedback: 'f', quote: a, earned: e, error_stage: 'execution' },
        },
      }).outcome;
    expect(run('45', 1)).toMatchObject({ errorStage: 'execution' });
    expect(run('50', 2)).not.toHaveProperty('errorStage');
  });

  it('scores extended numeric-equivalence and range-constraint bank criteria end to end', () => {
    const input = { slotId: 'reading', path: '' },
      item: Parameters<typeof validateBankItem>[0] = {
        itemId: 'bank',
        slots: [{ slotId: 'reading', schemaVersion: 'v1', fields: [{ path: '', kind: 'text' }] }],
        criteria: [
          {
            criterionId: 'num',
            inputs: [input],
            maximum: 2,
            evaluator: numericEquivalenceEvaluator,
            source,
            missingEvidence: 'insufficient-evidence',
            parameters: { expected: '-1.5', tolerance: 0 },
          },
        ],
      };
    expect(() => validateBankItem(item, releaseRef)).not.toThrow();
    const submission = assessmentSubmission(
      {
        releaseRef,
        submissionRef,
        answers: [{ itemId: 'bank', ...input, schemaVersion: 'v1', value: { kind: 'text', value: '-6/4' } }],
      },
      { releaseRef, items: [item] },
    );
    expect(evaluateBankCriterion(item, item.criteria[0]!, submission)).toMatchObject({ state: 'scored', earned: 2 });
    const ranged = {
      ...item,
      criteria: [
        { ...item.criteria[0]!, evaluator: rangeConstraintEvaluator, parameters: { target: 10, tolerance: 2, partialMargin: 4 } },
      ],
    };
    const rangedSubmission = (value: string) => assessmentSubmission({ releaseRef, submissionRef, answers: [
      { itemId: 'bank', ...input, schemaVersion: 'v1', value: { kind: 'text', value } },
    ] }, { releaseRef, items: [ranged] });
    expect(evaluateBankCriterion(ranged, ranged.criteria[0]!, rangedSubmission('12')))
      .toMatchObject({ state: 'scored', earned: 2 });
    expect(evaluateBankCriterion(ranged, ranged.criteria[0]!, rangedSubmission('15')))
      .toMatchObject({ state: 'pending', escalation: { reason: 'fast-pass-miss' } });
  });
});
