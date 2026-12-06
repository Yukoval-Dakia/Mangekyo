import { expect, it } from 'vitest';
import { sanitizeAssessmentContract } from './question-assessment-contract.ts';

const slots = [{ slotId: 'answer', schemaVersion: '1', fields: [{ path: '', kind: 'structured' }] }];
const criterion = (evaluator: string, parameters: unknown) => ({
  criterionId: 'check', inputs: [{ slotId: 'answer', path: '' }], evaluator, parameters,
  maximum: 2, missingEvidence: 'insufficient-evidence',
});

it('admits topology as a structured authoring criterion and rejects unknown circuit pins', () => {
  const components = [{ id: 'r', type: 'resistor', pins: ['a', 'b'] }];
  const gate = (lastPin: string) => sanitizeAssessmentContract([criterion('topology-equivalence@1', {
    expected: { kind: 'circuit', components, wires: [{ from: ['r', 'a'], to: ['r', lastPin] }] },
  })], slots);
  expect(gate('b')).toMatchObject([{ evaluator: { id: 'topology-equivalence', version: '1' } }]);
  expect(gate('missing')).toBeNull();
});

it('keeps authored scientific notation and precision requirements in the criterion', () => {
  const parameters = { expected: '2.40×10^{-2}', tolerance: 0, significantFigures: 3, decimalPlaces: 4 };
  expect(sanitizeAssessmentContract([criterion('numeric-equivalence@1', parameters)], slots))
    .toMatchObject([{ parameters }]);
});
