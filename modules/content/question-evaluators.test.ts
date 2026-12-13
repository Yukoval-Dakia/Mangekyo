import { expect, it } from 'vitest';
import { factId, type Json, type JsonObject, type Revision } from '@mangekyo/kernel';
import type { AssessmentCriterion } from './views/assessment.ts';
import {
  evaluateExtendedQuestionCriterion, evaluateNumericEquivalence, numericEquivalenceEvaluator,
  topologyEquivalenceEvaluator, validateExtendedQuestionCriterion,
} from './views/question-evaluators.ts';

const criterion = (evaluator: AssessmentCriterion['evaluator'], parameters: Json): AssessmentCriterion => ({
  criterionId: 'result', inputs: [{ slotId: 'result', path: '' }], maximum: 4,
  source: { kind: 'product-rubric', ref: { id: factId('01ARZ3NDEKTSV4RRFFQ69G5F10'), rev: 1 as Revision }, path: '' },
  missingEvidence: 'insufficient-evidence', evaluator, parameters,
});

it.each(['2.40×10^-2', '2.40 * 10^{-2}', '2.40·10^-2', '2.40E-2'])('scores %s at full numeric and audit credit', value => {
  const rule = criterion(numericEquivalenceEvaluator, { expected: '0.024', tolerance: 0, significantFigures: 3 });
  expect(evaluateNumericEquivalence(rule, [{ kind: 'text', value }])).toMatchObject({
    earned: 4, grader_audit: { earned: 4, precisionMismatches: [] },
  });
});

it.each([
  [{ kind: 'numeric', value: '2.40×10^-2', unit: null }, 4],
  [{ kind: 'numeric', value: 0.024, unit: null }, 0],
] as const)('audits numeric answer %o by the spelling the learner wrote', (answer, auditEarned) => {
  const rule = criterion(numericEquivalenceEvaluator, { expected: '0.024', tolerance: 0, significantFigures: 3 });
  expect(evaluateNumericEquivalence(rule, [answer])).toMatchObject({ earned: 4, grader_audit: { earned: auditEarned } });
});

const topology = (expected: Json, tolerance?: number) => criterion(topologyEquivalenceEvaluator,
  { expected, ...(tolerance === undefined ? {} : { tolerance }) });
const score = (rule: AssessmentCriterion, value: JsonObject) => evaluateExtendedQuestionCriterion(rule, [{ kind: 'structured', value }]);

it('matches the complete styled segment set under coordinate tolerance and endpoint reversal', () => {
  const rule = topology({ kind: 'diagram', segments: [
    { from: [0, 0], to: [4, 0], style: 'solid' }, { from: [0, 1], to: [4, 1], style: 'dashed' },
  ] }, 0.05);
  validateExtendedQuestionCriterion(rule, [{ slotId: 'result', schemaVersion: '1', fields: [{ path: '', kind: 'structured' }] }]);
  const dashed = { from: [4, 1.02], to: [0.02, 1], style: 'dashed' };
  const solid = { from: [0, 0], to: [4.04, 0], style: 'solid' };
  expect(score(rule, { kind: 'diagram', segments: [dashed, solid] })).toMatchObject({ state: 'scored', proportion: 1 });
  expect(score(rule, { kind: 'diagram', segments: [{ ...dashed, style: 'solid' }, solid] })).toMatchObject({ state: 'scored', proportion: 0 });
});

it('matches pins by connectivity across component renaming and redundant net wires', () => {
  const circuit = (names: string[]) => ({
    kind: 'circuit', components: names.map(id => ({ id, type: 'device', pins: ['a', 'b'] })),
    wires: [{ from: [names[0]!, 'a'], to: [names[1]!, 'b'] }, { from: [names[1]!, 'b'], to: [names[2]!, 'b'] }],
  });
  const rule = topology(circuit(['one', 'two', 'three']));
  const submitted = circuit(['x', 'y', 'z']);
  expect(score(rule, { ...submitted, wires: [...submitted.wires, { from: ['x', 'a'], to: ['z', 'b'] }] })).toMatchObject({ state: 'scored', proportion: 1 });
  expect(score(rule, { ...submitted, wires: [{ from: ['x', 'a'], to: ['y', 'b'] }, { from: ['y', 'b'], to: ['z', 'a'] }] })).toMatchObject({ state: 'scored', proportion: 0 });
});

it('preserves circuit equivalence after reversing the component order in a symmetric ring', () => {
  const components = Array.from({ length: 14 }, (_, i) => ({ id: `c${i}`, type: 'device', pins: ['a', 'b'] }));
  const wires = components.map(({ id }, i) => ({ from: [id, 'b'], to: [`c${(i + 1) % components.length}`, 'a'] }));
  const ring = { kind: 'circuit', components, wires };
  expect(score(topology(ring), { ...ring, components: [...components].reverse() })).toMatchObject({ state: 'scored', proportion: 1 });
  const disconnected = wires.filter((_, i) => i !== 6 && i !== 13);
  disconnected.push({ from: ['c6', 'b'], to: ['c0', 'a'] }, { from: ['c13', 'b'], to: ['c7', 'a'] });
  expect(score(topology(ring), { ...ring, wires: disconnected })).toMatchObject({ state: 'scored', proportion: 0 });
});
