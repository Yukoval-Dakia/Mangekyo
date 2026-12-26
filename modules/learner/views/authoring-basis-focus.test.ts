import { expect, it } from 'vitest';
import { flowFact, focusedRedo } from '../test/evidence.ts';
import { indexRecordFlowSnapshot } from './record-flow.ts';
import { buildAuthoringBasis } from './authoring-basis.ts';

it('MAN-475 错题补题回退跳过局部重做未选题位', () => {
  const { facts, data } = focusedRedo();
  const snap = indexRecordFlowSnapshot([...facts, flowFact('attempt', 'activity.workbookAttempt', '3', data)], []);
  const basis = buildAuthoringBasis({ snap, heldFactIds: new Set(), attemptId: 'attempt', mode: 'mistake_variant' });
  expect(basis.sourceQuestion).toMatchObject({ id: 's2', prompt: '题二' });
});
