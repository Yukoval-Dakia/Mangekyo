import { expect, it } from 'vitest';
import { flowEdge, flowFact } from '../test/evidence.ts';
import { indexRecordFlowSnapshot } from './record-flow.ts';
import { buildSelectionEvidenceSlice } from './question-selection.ts';

it('MAN-475 局部重做只把选题位写入证据，未选题位不产生幽灵 omissions 或事件', () => {
  const concept = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
  const items = ['q1', 'q2', 'q3'].map((id, i) => ({
    id, prompt: id, sourceQuestionRef: { id: `s${i + 1}`, rev: 1 },
  }));
  const paper = flowFact('paper', 'activity.workbookPaper', '2', { title: '卷', questions: items });
  const attempt = flowFact('attempt', 'activity.workbookAttempt', '4', {
    paperId: 'paper', paper: { title: '卷', questions: items }, focusIds: ['q2'], paperRev: 1,
    submittedAt: '2026-11-20T12:00:00Z',
    feedback: [
      { questionId: 'q1', result: 'unanswered' },
      { questionId: 'q2', result: 'correct', helpLevel: 'independent' },
      { questionId: 'q3', result: 'unanswered', helpLevel: 'independent' },
    ],
    answers: { q1: null, q2: '1', q3: null },
  });
  const snap = indexRecordFlowSnapshot([
    flowFact(concept, 'content.asset', '1', { kind: 'concept', title: '概念' }),
    ...items.map(item => flowFact(item.sourceQuestionRef.id, 'content.asset', '1', {
      kind: 'question', title: item.prompt, prompt: item.prompt,
    })),
    ...items.map((item, i) =>
      flowEdge(`e${i}`, '1', 'targets_concept', 'question', item.sourceQuestionRef.id, 'concept', concept)),
    paper, attempt,
  ], []);
  const { slice } = buildSelectionEvidenceSlice({
    clockWatermark: '1', asOfAt: '2026-11-21T00:00:00Z', exposureLocks: [], candidates: [], snap,
  });
  expect(slice.events.map(event => [event.item_id, event.outcome, event.item_novelty]))
    .toEqual([['q2', 'correct', 'transfer']]);
  expect(slice.omissions ?? []).toEqual([]);
});
