import { expect, it } from 'vitest';
import { flowFact, focusedRedo } from '../test/evidence.ts';
import { indexRecordFlowSnapshot } from './record-flow.ts';
import { buildSelectionEvidenceSlice } from './question-selection.ts';

it('MAN-475 局部重做只把选题位写入证据，未选题位不产生幽灵 omissions 或事件', () => {
  const concept = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
  const { facts, data } = focusedRedo([concept, concept, concept]);
  const feedback = data.feedback.map((row, i) => i ? { ...row, helpLevel: 'independent' } : row);
  const value = { ...data, feedback, paperRev: 1, submittedAt: '2026-11-20T12:00:00Z' };
  const snap = indexRecordFlowSnapshot([...facts, flowFact('attempt', 'activity.workbookAttempt', '4', value)], []);
  const { slice } = buildSelectionEvidenceSlice({
    clockWatermark: '1', asOfAt: '2026-11-21T00:00:00Z', exposureLocks: [], candidates: [], snap,
  });
  expect(slice.events.map(event => [event.item_id, event.outcome, event.item_novelty]))
    .toEqual([['q2', 'correct', 'transfer']]);
  expect(slice.omissions ?? []).toEqual([]);
});
