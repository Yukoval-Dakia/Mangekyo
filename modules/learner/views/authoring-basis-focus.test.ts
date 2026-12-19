import { expect, it } from 'vitest';
import { flowFact } from '../test/evidence.ts';
import { indexRecordFlowSnapshot } from './record-flow.ts';
import { buildAuthoringBasis } from './authoring-basis.ts';

it('MAN-475 错题补题回退跳过局部重做未选题位', () => {
  const items = [
    { id: 'q1', prompt: '题一', sourceQuestionRef: { id: 's1', rev: 1 } },
    { id: 'q2', prompt: '题二', sourceQuestionRef: { id: 's2', rev: 1 } },
  ];
  const snap = indexRecordFlowSnapshot([
    flowFact('s1', 'content.asset', '1', { kind: 'question', title: '源题一', prompt: '题一' }),
    flowFact('s2', 'content.asset', '1', { kind: 'question', title: '源题二', prompt: '题二' }),
    flowFact('paper', 'activity.workbookPaper', '2', { title: '卷', questions: items }),
    flowFact('attempt', 'activity.workbookAttempt', '3', {
      paperId: 'paper', focusIds: ['q2'], submittedAt: '2026-11-20T10:00:00Z',
      paper: { title: '卷', questions: items },
      feedback: [{ questionId: 'q1', result: 'unanswered' }, { questionId: 'q2', result: 'correct' }],
      answers: { q1: null, q2: '1' },
    }),
  ], []);
  const basis = buildAuthoringBasis({ snap, heldFactIds: new Set(), attemptId: 'attempt', mode: 'mistake_variant' });
  expect(basis.sourceQuestion).toMatchObject({ id: 's2', prompt: '题二' });
});
