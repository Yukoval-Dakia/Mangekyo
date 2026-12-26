import { expect, it } from 'vitest';
import type { Json } from '@mangekyo/kernel';
import { assessmentResult, readAssessmentScore, type AssessmentAnswerValue } from './views/assessment-values.ts';
import {
  evaluateBankCriterion, frozenWorkbookSubmission, validateBankItem, workbookCriterionReview,
} from './views/question-assessment.ts';
import { assessmentRef, singleItemAssessment } from './test/fixtures/assessment.ts';
import { formalItemOutcome } from './views/workbook.ts';
import type { WorkbookPaper } from './views/workbook-values.ts';

const releaseRef = assessmentRef(10);
const submissionRef = assessmentRef(10, 2);
const itemId = 'q1';
const a = { slotId: 'answer', path: '' };
const b = { slotId: 'other', path: '/first' };
const c = { slotId: 'third', path: '/second' };
const value = (text: string) => ({ kind: 'text' as const, value: text });

function criterion(criterionId: string, evaluator: string, parameters: Json, inputs = [a]) {
  return {
    criterionId, inputs, maximum: 3, evaluator: { id: evaluator, version: '1' }, parameters,
    missingEvidence: 'insufficient-evidence', source: { kind: 'product-rubric', ref: releaseRef },
  } as const;
}

function fixture(
  criteria: ReturnType<typeof criterion>[], addresses = [a], kind: AssessmentAnswerValue['kind'] = 'text',
) {
  const { release, item, refs } = singleItemAssessment(itemId, criteria, {
    releaseRef, submissionRef, schemaVersion: '1', addresses, kind,
  });
  const rule = item.criteria[0]!;
  const submit = (q1: string) => frozenWorkbookSubmission(release, submissionRef, { q1 });
  const grade = (q1: string) => evaluateBankCriterion(item, rule, submit(q1));
  const save = (q1: string) => {
    const submission = submit(q1);
    const outcome = evaluateBankCriterion(item, rule, submission);
    const saved = assessmentResult({ ...refs, outcomes: [outcome] }, release, submission);
    expect(saved.outcomes).toEqual([outcome]);
    const review = workbookCriterionReview(rule, saved.outcomes[0]);
    return { outcome, review, score: readAssessmentScore(saved, release, submission) };
  };
  return { release, item, grade, save, submit, validate: () => validateBankItem(item, releaseRef) };
}

const diagnostic = { errorStage: 'execution', misconceptionTag: 'sign', feedback: '检查符号。' };
const frozen = (id = 'value') => criterion(id, 'frozen-value-match', { value: '2' });

it('matches a private diagnostic only on a score loss and rejects excess rules', () => {
  const rule = { ruleId: 'sign', when: { answers: [value('-2')] }, ...diagnostic };
  const make = (diagnosticRules: Json) =>
    fixture([criterion('value', 'frozen-value-match', { value: '2', diagnosticRules })]);
  const valid = make([rule]);
  valid.validate();
  expect(valid.save('-2').outcome).toMatchObject({ state: 'scored', earned: 0, ...diagnostic });
  expect(valid.grade('2')).not.toHaveProperty('misconceptionTag');
  const huge = make(Array.from({ length: 9 }, (_, i) => ({ ...rule, ruleId: `rule${i}` })));
  expect(huge.validate).toThrow('8 条');
  expect(huge.grade('-2')).toMatchObject({ state: 'ungradable' });
});

it('limits UTF-8 bytes per slot and per item, including multiple paths of one slot', () => {
  const { grade, submit } = fixture([frozen()]);
  expect(grade('甲'.repeat(2800))).toMatchObject({ state: 'ungradable' });
  const boundary = (size: number) => submit('a'.repeat(size - JSON.stringify(value('')).length));
  expect(boundary(8192)).not.toHaveProperty('overBudgetItems');
  expect(boundary(8193)).toHaveProperty('overBudgetItems', [itemId]);
  for (const addresses of [[a, b, c], [a, { ...b, slotId: a.slotId }]]) {
    const raw = JSON.stringify(addresses.map(address => ({ ...address, value: value('甲'.repeat(2000)) })));
    expect(fixture([frozen()], addresses).grade(raw), addresses.map(a => a.slotId).join()).toMatchObject({
      state: 'ungradable',
    });
  }
});

const symbolic = (options: object = {}) => {
  const bank = fixture([criterion('expression', 'symbolic-equivalence', { expected: 'x+1', ...options })]);
  bank.validate();
  return bank.save;
};

it('scores literal symbolic hits and preserves the independent grader audit', () => {
  const literal = symbolic()(' x+1 ');
  expect(literal.outcome).toMatchObject({ state: 'scored', earned: 3 });
  expect(literal.outcome).not.toHaveProperty('grader_audit');
  expect(literal.score).toEqual({ earned: 3, maximum: 3 });
  const hit = symbolic(audited)('x+1');
  expect(hit.outcome).toMatchObject({ state: 'scored', earned: 3, grader_audit: { matched: false, earned: 0 } });
  expect(hit.review).toBeUndefined();
});

const audited = {
  formalExpected: '1+x', variables: { x: { min: -2, max: 2 } },
  probeCount: 16, tolerance: 1e-9, relativeTolerance: 1e-8,
  diagnosticRules: [{ ruleId: 'constant-term', when: { answers: [value('1-x')] }, ...diagnostic }],
};

it.each([
  'x+1' + '+0'.repeat(127), 'x+1' + '+0'.repeat(1100), 'u+1', String.raw`\frac{x^2-1}{x-1}`, 'x+1 米',
  '1-x',
])('keeps symbolic miss %# pending without inventing a score', answer => {
  const tagged = answer === '1-x';
  const { outcome, review, score } = symbolic(tagged ? audited : {})(answer);
  const reason = 'fast-pass-miss';
  expect(outcome).toMatchObject({ state: 'pending', escalation: { reason } });
  expect(outcome).not.toHaveProperty('earned');
  expect(review).toEqual({ kind: 'fast-pass', escalation: { reason, ...(tagged && { diagnostic }) } });
  expect(score).toBeNull();
});

it('excludes formative snapshot points from the evidence projection', () => {
  const { release } = fixture([
    criterion('snapshot', 'state-predicate', { mode: 'sim-snapshot', masteryWeightMode: 'formative-only' }),
    frozen('answer'),
  ]);
  const outcomes = [
    { itemId, criterionId: 'snapshot', state: 'scored', earned: 3, evidence: [a] },
    { itemId, criterionId: 'answer', state: 'scored', earned: 0, evidence: [a] },
  ] as const;
  const paper: WorkbookPaper = {
    title: '形成性练习', savedAt: '2026-12-13T00:00:00.000Z', materialId: null,
    questions: [], assessmentRelease: release,
  };
  const result = { releaseRef, submissionRef, outcomes };
  expect(formalItemOutcome(paper, itemId, { state: 'complete', releaseRef, result }))
    .toMatchObject({ result: 'incorrect', scoreNorm: 0 });
});

it('returns ungradable for diagrams over the topology object budget', () => {
  const segment = { from: [0, 0], to: [1, 0], style: 'solid' };
  const { grade } = fixture([criterion('topology', 'topology-equivalence', {
    expected: { kind: 'diagram', segments: [segment] },
  })], [a], 'structured');
  const diagram = { kind: 'diagram', segments: Array.from({ length: 129 }, () => segment) };
  const raw = JSON.stringify([{ ...a, value: { kind: 'structured', value: diagram } }]);
  expect(grade(raw)).toMatchObject({ state: 'ungradable' });
});

it('limits frozen bank questions to sixteen independently validated criteria', () => {
  const rules = Array.from({ length: 17 }, (_, i) => frozen(`c${i}`));
  expect(fixture(rules.slice(0, 16)).validate).not.toThrow();
  expect(fixture(rules).validate).toThrow('1–16');
});
