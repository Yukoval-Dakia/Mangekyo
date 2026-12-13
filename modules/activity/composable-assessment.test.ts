import { expect, it } from 'vitest';
import { factId, type Json, type Revision } from '@mangekyo/kernel';
import { assessmentRelease, assessmentResult, readAssessmentScore, type AssessmentAnswerValue } from './views/assessment-values.ts';
import { evaluateBankCriterion, frozenWorkbookSubmission, validateBankItem, workbookCriterionReview } from './views/question-assessment.ts';
import { formalItemOutcome } from './views/workbook.ts';
import type { WorkbookPaper } from './views/workbook-values.ts';

const releaseRef = { id: factId('01ARZ3NDEKTSV4RRFFQ69G5F01'), rev: 1 as Revision };
const submissionRef = { ...releaseRef, rev: 2 as Revision };
const itemId = 'q1';
const a = { slotId: 'answer', path: '' };
const b = { slotId: 'other', path: '/first' };
const c = { slotId: 'third', path: '/second' };
const value = (text: string) => ({ kind: 'text' as const, value: text });

function criterion(criterionId: string, evaluator: string, parameters: Json, inputs = [a]) {
  return {
    criterionId, inputs, maximum: 3, evaluator: { id: evaluator, version: '1' }, parameters,
    missingEvidence: 'insufficient-evidence', source: { kind: 'product-rubric', ref: releaseRef },
  };
}

function fixture(criteria: ReturnType<typeof criterion>[], addresses = [a], kind: AssessmentAnswerValue['kind'] = 'text') {
  const slots = [...Map.groupBy(addresses, address => address.slotId)].map(([slotId, fields]) => ({
    slotId, schemaVersion: '1', fields: fields.map(({ path }) => ({ path, kind })),
  }));
  const release = assessmentRelease({ releaseRef, items: [{ itemId, slots, criteria }] });
  return { release, item: release.items[0]! };
}

it('matches a private diagnostic only on a score loss and rejects excess rules', () => {
  const rule = { ruleId: 'sign', when: { answers: [value('-2')] }, errorStage: 'execution', misconceptionTag: 'sign', feedback: '检查符号。' };
  const make = (rules: Json) => fixture([criterion('value', 'frozen-value-match', { value: '2', diagnosticRules: rules })]);
  const { item, release } = make([rule]);
  validateBankItem(item, releaseRef);
  const submission = frozenWorkbookSubmission(release, submissionRef, { q1: '-2' });
  const result = evaluateBankCriterion(item, item.criteria[0]!, submission);
  expect(result).toMatchObject({ state: 'scored', earned: 0, errorStage: 'execution', misconceptionTag: 'sign', feedback: '检查符号。' });
  expect(assessmentResult({ releaseRef, submissionRef, outcomes: [result] }, release, submission).outcomes).toEqual([result]);
  const correct = frozenWorkbookSubmission(release, submissionRef, { q1: '2' });
  expect(evaluateBankCriterion(item, item.criteria[0]!, correct)).not.toHaveProperty('misconceptionTag');
  const huge = make(Array.from({ length: 9 }, (_, i) => ({ ...rule, ruleId: `rule${i}` })));
  expect(() => validateBankItem(huge.item, releaseRef)).toThrow('8 条');
  expect(evaluateBankCriterion(huge.item, huge.item.criteria[0]!, submission)).toMatchObject({ state: 'ungradable' });
});

it('limits UTF-8 bytes per slot and per item, including multiple paths of one slot', () => {
  const rule = criterion('value', 'frozen-value-match', { value: '2' });
  const { item, release } = fixture([rule]);
  const overSlot = frozenWorkbookSubmission(release, submissionRef, { q1: '甲'.repeat(2800) });
  expect(evaluateBankCriterion(item, item.criteria[0]!, overSlot)).toMatchObject({ state: 'ungradable' });
  const boundary = (size: number) => value('a'.repeat(size - JSON.stringify(value('')).length)).value;
  expect(frozenWorkbookSubmission(release, submissionRef, { q1: boundary(8192) })).not.toHaveProperty('overBudgetItems');
  expect(frozenWorkbookSubmission(release, submissionRef, { q1: boundary(8193) })).toHaveProperty('overBudgetItems', [itemId]);
  for (const addresses of [[a, b, c], [a, { ...b, slotId: a.slotId }]]) {
    const combined = fixture([rule], addresses);
    const raw = JSON.stringify(addresses.map(address => ({ ...address, value: value('甲'.repeat(2000)) })));
    const submission = frozenWorkbookSubmission(combined.release, submissionRef, { q1: raw });
    expect(evaluateBankCriterion(combined.item, combined.item.criteria[0]!, submission)).toMatchObject({ state: 'ungradable' });
  }
});

it('scores only literal symbolic hits and preserves every miss for the master grader', () => {
  const { item, release } = fixture([criterion('expression', 'symbolic-equivalence', { expected: 'x+1' })]);
  validateBankItem(item, releaseRef);
  const expression = item.criteria[0]!;
  const hit = frozenWorkbookSubmission(release, submissionRef, { q1: ' x+1 ' });
  const scored = evaluateBankCriterion(item, expression, hit);
  expect(scored).toMatchObject({ state: 'scored', earned: expression.maximum });
  expect(scored).not.toHaveProperty('grader_audit');
  expect(readAssessmentScore({ releaseRef, submissionRef, outcomes: [scored] }, release, hit)).toEqual({ earned: 3, maximum: 3 });

  for (const q1 of ['x+1' + '+0'.repeat(127), 'x+1' + '+0'.repeat(1100), 'u+1', String.raw`\frac{x^2-1}{x-1}`, 'x+1 米']) {
    const submission = frozenWorkbookSubmission(release, submissionRef, { q1 });
    const outcome = evaluateBankCriterion(item, expression, submission);
    expect(outcome).toMatchObject({ state: 'pending', escalation: { reason: 'fast-pass-miss' } });
    expect(outcome).not.toHaveProperty('earned');
    const saved = assessmentResult({ releaseRef, submissionRef, outcomes: [outcome] }, release, submission);
    expect(workbookCriterionReview(expression, saved.outcomes[0])).toEqual({
      kind: 'fast-pass', escalation: { reason: 'fast-pass-miss' },
    });
  }
});

it('keeps Fast-Pass diagnostics in the saved review signal without creating a score', () => {
  const { item, release } = fixture([criterion('expression', 'symbolic-equivalence', {
    expected: 'x+1', formalExpected: '1+x', variables: { x: { min: -2, max: 2 } },
    probeCount: 16, tolerance: 1e-9, relativeTolerance: 1e-8,
    diagnosticRules: [{
      ruleId: 'constant-term', when: { answers: [value('1-x')] },
      errorStage: 'execution', misconceptionTag: 'sign', feedback: '检查符号。',
    }],
  })]);
  validateBankItem(item, releaseRef);
  const [expression] = item.criteria;
  const submission = frozenWorkbookSubmission(release, submissionRef, { q1: '1-x' });
  const outcome = evaluateBankCriterion(item, expression!, submission);
  const parsed = assessmentResult({ releaseRef, submissionRef, outcomes: [outcome] }, release, submission);
  expect(parsed.outcomes).toEqual([outcome]);
  expect(outcome).toMatchObject({ state: 'pending', escalation: { reason: 'fast-pass-miss' } });
  expect(outcome).not.toHaveProperty('earned');
  expect(workbookCriterionReview(expression!, parsed.outcomes[0])).toEqual({
    kind: 'fast-pass', escalation: {
      reason: 'fast-pass-miss', diagnostic: { errorStage: 'execution', misconceptionTag: 'sign', feedback: '检查符号。' },
    },
  });
  expect(readAssessmentScore(parsed, release, submission)).toBeNull();
  const hit = frozenWorkbookSubmission(release, submissionRef, { q1: 'x+1' });
  const scored = evaluateBankCriterion(item, expression!, hit);
  expect(scored).toMatchObject({ state: 'scored', earned: 3, grader_audit: { matched: false, earned: 0 } });
  expect(workbookCriterionReview(expression!, scored)).toBeUndefined();

  expect(assessmentResult({ releaseRef, submissionRef, outcomes: [scored] }, release, hit).outcomes).toEqual([scored]);
});

it('excludes formative snapshot points from the evidence projection', () => {
  const { item, release } = fixture([
    criterion('snapshot', 'state-predicate', { mode: 'sim-snapshot', masteryWeightMode: 'formative-only' }),
    criterion('answer', 'frozen-value-match', { value: '2' }),
  ]);
  const outcomes = [
    { itemId, criterionId: 'snapshot', state: 'scored', earned: 3, evidence: [a] },
    { itemId, criterionId: 'answer', state: 'scored', earned: 0, evidence: [a] },
  ] as const;
  const paper: WorkbookPaper = {
    title: '形成性练习', savedAt: '2026-12-13T00:00:00.000Z', materialId: null,
    questions: [], assessmentRelease: { ...release, items: [item] },
  };
  expect(formalItemOutcome(paper, itemId, { state: 'complete', releaseRef, result: { releaseRef, submissionRef, outcomes } }))
    .toMatchObject({ result: 'incorrect', scoreNorm: 0 });
});

it('returns ungradable for diagrams over the topology object budget', () => {
  const segment = { from: [0, 0], to: [1, 0], style: 'solid' };
  const { item, release } = fixture([criterion('topology', 'topology-equivalence', {
    expected: { kind: 'diagram', segments: [segment] },
  })], [a], 'structured');
  const submission = frozenWorkbookSubmission(release, submissionRef, { q1: JSON.stringify([{
    ...a, value: { kind: 'structured', value: { kind: 'diagram', segments: Array.from({ length: 129 }, () => segment) } },
  }]) });
  expect(evaluateBankCriterion(item, item.criteria[0]!, submission)).toMatchObject({ state: 'ungradable' });
});

it('limits frozen bank questions to sixteen independently validated criteria', () => {
  const rules = Array.from({ length: 17 }, (_, i) => criterion(`c${i}`, 'frozen-value-match', { value: '2' }));
  const limited = fixture(rules.slice(0, 16));
  expect(() => validateBankItem(limited.item, releaseRef)).not.toThrow();
  expect(() => validateBankItem(fixture(rules).item, releaseRef)).toThrow('1–16');
});
