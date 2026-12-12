import { expect, it } from 'vitest'; import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow'; import { projectMetacognitivePatterns } from './metacognitive-patterns.ts';
const crisisFact = { id: 'crisis', type: 'activity.studyTurn' as const, rev: 1, author: 'learner', createdTick: '1', data: {} };
const snap = indexRecordFlowSnapshot([crisisFact], [{ id: 'd', slotType: 'activity.teachingFeedback', slotKey: 'crisis', value: { carePause: true } }]);
it('projects cross-subject habits, mastery-illusion alerts, and crisis suppression', () => {
  const view = projectMetacognitivePatterns({ snap, observations: [{ id: 'one', helpLevel: 'independent', attemptId: 'one', itemId: '1', subject: '物理', sessionId: 's1', verdict: 'incorrect', errorStage: 'reading' }, { id: 'two', helpLevel: 'independent', attemptId: 'two', itemId: '1', subject: '数学', sessionId: 's2', verdict: 'incorrect', errorStage: 'reading' }, { id: 'illusion', helpLevel: 'independent', attemptId: 'illusion', itemId: '3', questionId: 'q3', conceptTitle: '函数', subject: '数学', sessionId: 's3', verdict: 'incorrect', errorStage: 'modeling', confidence: 'high' }, { id: 'crisis', helpLevel: 'independent', attemptId: 'crisis', itemId: 'd10', subject: '化学', sessionId: 'crisis', verdict: 'incorrect', errorStage: 'strategy', confidence: 'high' }] });
  expect(view.suppressedSingletonsCount).toBeGreaterThanOrEqual(1);
  expect(view.metacognitiveHabits.find((habit) => habit.errorStage === 'reading')).toMatchObject({ subjects: ['数学', '物理'], errorStageLabel: '审题漏条件' });
  expect(view.masteryIllusionAlerts[0]).toMatchObject({ attemptId: 'illusion', recommendedAction: 'author_mistake_variant', confidenceLevel: 'high' });
  expect(view.masteryIllusionAlerts.some((alert) => alert.attemptId === 'crisis')).toBe(false); });
it('多轮会话中任一轮标危机即封锁整会话证据', () => { const multiTurnSnap = indexRecordFlowSnapshot([{ id: 'ct1', type: 'activity.studyTurn' as const, rev: 1, author: 'learner', createdTick: '1', data: { sessionId: 'sess-x' } }, { id: 'ct2', type: 'activity.studyTurn' as const, rev: 1, author: 'learner', createdTick: '2', data: { sessionId: 'sess-x' } }], [{ id: 'dx', slotType: 'activity.teachingFeedback', slotKey: 'ct1', value: { carePause: true } }]); const view = projectMetacognitivePatterns({ snap: multiTurnSnap, observations: [{ id: 'late', helpLevel: 'independent', attemptId: 'late', itemId: 'i1', subject: '化学', sessionId: 'sess-x', verdict: 'incorrect', errorStage: 'reading', confidence: 'high' }, { id: 'turn-hit', helpLevel: 'independent', attemptId: 'ct2', itemId: 'i2', subject: '化学', sessionId: 'other', verdict: 'incorrect', errorStage: 'reading', confidence: 'high' }] }); expect(view.masteryIllusionAlerts).toEqual([]); });
it('学科规范化合并、unknown 求助不算独立、提示与越界信心不构成幻觉', () => { const view = projectMetacognitivePatterns({ snap, observations: [{ id: 'n1', helpLevel: 'independent', attemptId: 'n1', itemId: 'i1', subject: '数学', sessionId: 'sa', verdict: 'incorrect', errorStage: 'execution' }, { id: 'n2', helpLevel: 'independent', attemptId: 'n2', itemId: 'i2', subject: '数学 ', sessionId: 'sb', verdict: 'incorrect', errorStage: 'execution' }, { id: 'u1', attemptId: 'u1', itemId: 'i3', subject: '物理', sessionId: 'sc', verdict: 'incorrect', errorStage: 'execution', confidence: 'high', helpLevel: 'unknown' }, { id: 'missing', attemptId: 'missing', itemId: 'i8', subject: '英语', verdict: 'incorrect', errorStage: 'execution', confidence: 'high' }, { id: 'p1', helpLevel: 'independent', attemptId: 'p1', itemId: 'i4', subject: '物理', sessionId: 'sd', verdict: 'incorrect', errorStage: 'execution' }, { id: 'h1', attemptId: 'h1', itemId: 'i5', subject: '化学', sessionId: 'se', verdict: 'incorrect', errorStage: 'modeling', confidence: 'high', helpLevel: 'hint_l1' }, { id: 'h2', helpLevel: 'independent', attemptId: 'h2', itemId: 'i6', subject: '化学', sessionId: 'sf', verdict: 'incorrect', errorStage: 'modeling', confidence: 1.5 }, { id: 'h3', attemptId: 'h3', itemId: 'i7', subject: '化学', sessionId: 'sg', verdict: 'incorrect', errorStage: 'modeling', confidence: 0.9, helpLevel: 'independent' }] }); const habit = view.metacognitiveHabits.find((habit) => habit.errorStage === 'execution'); expect([habit?.subjects, habit?.sessionCount, habit?.evidenceCount]).toEqual([['数学', '物理'], 3, 3]); expect(view.masteryIllusionAlerts.map((alert) => alert.attemptId)).toEqual(['h3']); });

it('attributes a graded result to the frozen question and subject after the paper changes', () => {
  const fact = (id: string, type: string, data: unknown) => ({ id, type, data, rev: 1, author: 'learner', createdTick: '1' });
  const updated = fact('paper', 'activity.workbookPaper', { subject: '数学', questions: [{ id: 'q', conceptId: 'new', prompt: '改过的题' }] });
  const attempt = fact('attempt', 'activity.workbookAttempt', {
    paperId: 'paper', paper: { subject: '物理', questions: [{ id: 'q', conceptId: 'old', prompt: '冻结题' }] },
    feedback: [{ questionId: 'q', result: 'incorrect', errorStage: 'reading', confidence: 'high', helpLevel: 'independent' }],
  });
  const view = projectMetacognitivePatterns({ snap: indexRecordFlowSnapshot([updated, attempt, fact('old', 'content.asset', { kind: 'concept', title: '旧概念' })], []) });
  expect(view.masteryIllusionAlerts[0]).toMatchObject({ conceptId: 'old', subject: '物理', promptExcerpt: '冻结题' });
});

it('MAN-212 正式判定缺字段不借用旧反馈，显式观察覆盖同一题项', () => {
  const attempt = {
    id: 'a:1', type: 'activity.workbookAttempt', rev: 1, author: 'learner', createdTick: '1',
    data: {
      helpLevel: 'independent', confidence: 'high', errorStage: 'reading',
      feedback: [
        { itemId: 'missing', result: 'incorrect' }, { itemId: 'formal', result: 'partial' },
        { itemId: 'repeat', result: 'incorrect' }, { itemId: 'repeat', result: 'correct' },
        { itemId: 'override', result: 'incorrect' }, { itemId: 'zero', result: 'incorrect', confidence: 0 },
      ],
    },
  };
  const assessmentsByKey = new Map([
    ['a:1:missing', { hasFormalOutcomes: true }],
    ['a:1:formal', { hasFormalOutcomes: true, verdict: 'incorrect' }],
    ['a:1:grade:only', { hasFormalOutcomes: true, verdict: 'incorrect', errorStage: 'execution' }],
  ]);
  const view = projectMetacognitivePatterns({
    snap: { ...indexRecordFlowSnapshot([attempt], []), assessmentsByKey },
    observations: [{ id: 'fix', attemptId: attempt.id, itemId: 'override', verdict: 'correct', helpLevel: 'independent' }],
  });
  expect(view.masteryIllusionAlerts.map(a => [a.itemId, a.errorStage])).toEqual([['formal', undefined], ['grade:only', 'execution']]);
  expect(view.suppressedSingletonsCount).toBe(2);
});
