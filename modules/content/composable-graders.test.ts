import { expect, it } from 'vitest';
import { factId, type Json, type Revision } from '@mangekyo/kernel';
import type { AssessmentAnswerValue, AssessmentCriterion } from './views/assessment.ts';
import { evaluateGeometryVectorConstraint, geometryVectorConstraintEvaluator } from './views/geometry-vector-constraint.ts';
import { evaluateSetOrderRelation, setOrderRelationEvaluator } from './views/set-order-relation.ts';
import { evaluateStatePredicate, statePredicateEvaluator } from './views/state-predicate.ts';
import {
  evaluateSymbolicEquivalence, symbolicEquivalenceEvaluator, validateSymbolicEquivalence,
} from './views/symbolic-equivalence.ts';

function criterion(evaluator: AssessmentCriterion['evaluator'], parameters: Json, inputs = 1): AssessmentCriterion {
  return {
    evaluator, parameters, maximum: 4, missingEvidence: 'insufficient-evidence', criterionId: 'c1',
    inputs: Array.from({ length: inputs }, (_, i) => ({ slotId: `slot${i}`, path: '' })),
    source: { kind: 'product-rubric', ref: { id: factId('01ARZ3NDEKTSV4RRFFQ69G5F01'), rev: 1 as Revision } },
  };
}

it('grades selections, orders, pairs and groups against independent scoring policies', () => {
  const score = (kind: string, expected: Json, scoring: string, relation: Json) =>
    evaluateSetOrderRelation(criterion(setOrderRelationEvaluator, { kind, expected, scoring }), [{
      kind: 'structured', value: { kind, [kind === 'selection' || kind === 'order' ? 'ids' : kind]: relation },
    }]);
  expect(score('selection', ['a', 'b'], 'exact', ['b', 'a'])).toEqual({ state: 'scored', proportion: 1 });
  expect(score('selection', ['a', 'b'], 'omissions-half', ['a'])).toMatchObject({ proportion: 0.5 });
  expect(score('selection', ['a', 'b'], 'omissions-half', ['a', 'c'])).toMatchObject({ proportion: 0 });
  expect(score('selection', ['a', 'b'], 'jaccard', ['a', 'c'])).toMatchObject({ proportion: 1 / 3 });
  expect(score('order', ['a', 'b', 'c'], 'exact', ['b', 'a', 'c'])).toMatchObject({ proportion: 0 });
  expect(score('order', ['a', 'b', 'c'], 'lcs', ['b', 'a', 'c'])).toMatchObject({ proportion: 2 / 3 });
  expect(score('order', ['a', 'b', 'c'], 'inversion', ['a', 'c'])).toMatchObject({ proportion: 1 / 3 });
  expect(score('pairs', [['a', 'x'], ['b', 'y']], 'proportional', [['a', 'x'], ['b', 'x']])).toMatchObject({ proportion: 0.5 });
  expect(score('groups', { x: ['a', 'b'], y: ['c'] }, 'exact', { y: ['c'], x: ['b', 'a'] })).toMatchObject({ proportion: 1 });
  expect(score('groups', { x: ['a'] }, 'exact', { x: ['a'], y: ['a'] })).toMatchObject({ state: 'ungradable' });
});

it('accepts literal references without a math parser and ignores retired probe settings in snapshots', () => {
  const slots = [{ slotId: 'slot0', schemaVersion: '1', fields: [{ path: '', kind: 'text' }] }] as const;
  const expected = String.raw`\sqrt{α}+t`;
  const legacy = { variables: { x: { min: 0, max: 2 } }, probeCount: 16, tolerance: 1e-9, relativeTolerance: 1e-8 };
  for (const params of [{ expected }, { expected, ...legacy }, { expected, ...legacy, probeCount: 17, formalExpected: expected }]) {
    const rule = criterion(symbolicEquivalenceEvaluator, params);
    validateSymbolicEquivalence(rule, slots);
    expect(evaluateSymbolicEquivalence(rule, [{ kind: 'text', value: ` ${expected} ` }]))
      .toEqual({ state: 'scored', proportion: 1, formalMatch: true });
  }
  for (const params of [{}, { expected: ' ' }, { expected: 1 }, { expected, formalExpected: '' }, { expected, unknown: 1 }]) {
    expect(() => validateSymbolicEquivalence(criterion(symbolicEquivalenceEvaluator, params), slots)).toThrow();
  }
});

it('escalates every symbolic miss within the text slot budget, even beyond the math parser limits', () => {
  const rule = criterion(symbolicEquivalenceEvaluator, {
    expected: 'x+1', formalExpected: 'x+1',
  });
  const grade = (value: string) => evaluateSymbolicEquivalence(rule, [{ kind: 'text', value }]);
  expect(grade(' x+1 ')).toEqual({ state: 'scored', proportion: 1, formalMatch: true });
  for (const value of [
    'x + 1', '1+x', 'u+1', 'u=x; u+1', String.raw`\frac{x^2-1}{x-1}`, 'x+1 米',
    'x+1' + '+0'.repeat(127), 'x+1' + '+0'.repeat(1100),
  ]) {
    expect(grade(value)).toEqual({ state: 'escalate' });
  }
  expect(grade('  ')).toMatchObject({ state: 'ungradable' });
  expect(grade('x'.repeat(8192))).toMatchObject({ state: 'ungradable' });
  expect(evaluateSymbolicEquivalence(rule, [{ kind: 'numeric', value: 1, unit: null }])).toMatchObject({ state: 'ungradable' });
});

it('combines geometric checks with tolerances, directed rays and bounded objects', () => {
  const rule = criterion(geometryVectorConstraintEvaluator, { constraints: [
    { kind: 'point-distance', index: 0, target: [0, 0], tolerance: 0.15 },
    { kind: 'on-line', index: 0, line: { from: [0, 0], to: [1, 0] }, tolerance: 0.1 },
    { kind: 'in-polygon', index: 0, vertices: [[0, 0], [1, 0], [0, 1]] },
    { kind: 'vector', index: 0, target: { from: [0, 1], to: [1, 0] }, angleToleranceDeg: 1,
      lengthRatio: { min: 0.99, max: 1.01 } },
    { kind: 'vector', index: 1, target: { from: [1, 0], to: [2, -1] }, relation: 'perpendicular', angleToleranceDeg: 1 },
    { kind: 'reflection', incoming: 0, outgoing: 1, surface: { from: [0, 0], to: [2, 0] }, angleToleranceDeg: 1 },
  ] }, 2);
  const vectors = (sign = 1): AssessmentAnswerValue => ({ kind: 'structured', value: {
    kind: 'vectors', vectors: [{ from: [0, 1], to: [1, 0] }, { from: [1, 0], to: [2, sign] }],
  } });
  const points = { kind: 'structured', value: { kind: 'point', x: 0.08, y: 0.08 } } as const;
  expect(evaluateGeometryVectorConstraint(rule, [points, vectors()])).toMatchObject({ proportion: 1 });
  expect(evaluateGeometryVectorConstraint(rule, [points, vectors(-1)])).toEqual({ state: 'escalate' });
  const oversized = { kind: 'structured', value: { kind: 'points', points: Array.from({ length: 129 }, () => [0, 0]) } } as const;
  expect(evaluateGeometryVectorConstraint(rule, [oversized, vectors()])).toMatchObject({ state: 'ungradable' });
});

it('escalates unmet state assertions and validates snapshot types, bounds and recomputed invariants', () => {
  const control = criterion(statePredicateEvaluator, {
    mode: 'inputs-only', variables: ['x', 'y'], assertions: [
      { expression: 'x+y==5', weight: 3 }, { expression: 'x<y' },
    ],
  }, 2);
  const controlValue = (value: number) => ({ kind: 'numeric', value, unit: null } as const);
  expect(evaluateStatePredicate(control, [controlValue(3), controlValue(2)])).toEqual({ state: 'escalate' });
  expect(evaluateStatePredicate(control, [controlValue(2), controlValue(3)])).toMatchObject({ proportion: 1 });
  const snapshot = criterion(statePredicateEvaluator, {
    mode: 'sim-snapshot', masteryWeightMode: 'formative-only', inputBounds: { velocity: { min: 0, max: 5 } },
    stateFields: { final: { kind: 'number-array', length: 2 }, settled: 'boolean' },
    assertions: [{ expression: 'settled && elapsedSec>0' }, { expression: 'final_0>3' }],
    invariants: [{ expression: 'abs(final_0^2+final_1^2-velocity^2)<1e-8' }],
  });
  const simulation = (velocity: number, final: Json, settled: Json = true): AssessmentAnswerValue => ({
    kind: 'structured', value: { kind: 'sim-snapshot', inputs: { velocity }, elapsedSec: 2, state: { final, settled } },
  });
  expect(evaluateStatePredicate(snapshot, [simulation(5, [3, 4])])).toEqual({ state: 'escalate' });
  expect(evaluateStatePredicate(snapshot, [simulation(5, [4, 3])])).toMatchObject({ proportion: 1 });
  for (const value of [simulation(6, [0, 6]), simulation(5, [3, 3]), simulation(5, [3, 4], 1)]) {
    expect(evaluateStatePredicate(snapshot, [value])).toMatchObject({ state: 'ungradable' });
  }
  const overloaded = criterion(statePredicateEvaluator, {
    mode: 'inputs-only', variables: ['x'], assertions: Array.from({ length: 17 }, () => ({ expression: 'x>0' })),
  });
  expect(evaluateStatePredicate(overloaded, [controlValue(1)])).toMatchObject({ state: 'ungradable' });
});
