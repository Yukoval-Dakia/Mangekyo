import { expect, it } from 'vitest';
import { flowFact } from '../../learner/test/evidence.ts';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { projectMetacognitivePatterns } from './metacognitive-patterns.ts';

it('MAN-475 局部重做未选题位不进入元认知误判证据', () => {
  const concept = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
  const items = [
    { id: 'q1', prompt: '题一', sourceQuestionRef: { id: 'qa', rev: 1 } },
    { id: 'q2', prompt: '题二', sourceQuestionRef: { id: 'qb', rev: 1 } },
  ];
  const snap = indexRecordFlowSnapshot([
    flowFact(concept, 'content.asset', '1', { kind: 'concept', title: '概念' }),
    flowFact('qa', 'content.asset', '1', { kind: 'question', title: '题一', prompt: '题一' }),
    flowFact('qb', 'content.asset', '1', { kind: 'question', title: '题二', prompt: '题二' }),
    flowFact('paper', 'activity.workbookPaper', '2', { title: '卷', questions: items }),
    flowFact('attempt', 'activity.workbookAttempt', '3', {
      paperId: 'paper', focusIds: ['q2'], submittedAt: '2026-11-20T10:00:00Z', helpLevel: 'independent',
      confidences: { q1: 'high' }, paper: { title: '卷', questions: items },
      feedback: [
        { questionId: 'q1', result: 'incorrect', errorStage: 'modeling' },
        { questionId: 'q2', result: 'correct' },
      ],
    }),
  ], []);
  expect(projectMetacognitivePatterns({ snap })).toMatchObject({ masteryIllusionAlerts: [], metacognitiveHabits: [] });
});
