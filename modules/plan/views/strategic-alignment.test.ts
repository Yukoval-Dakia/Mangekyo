import { expect, it } from 'vitest';
import { extractStrategicStateFromFacts } from './strategic-alignment.ts';

it('MAN-212 保留首个学期、逐次计入展示次数，摄入字段为空串时不回退', () => {
  const exam = { ref: 'mid', date: '2026-10-10' };
  const decision = { id: 'd1', type: 'plan.alignmentDecision', data: { briefId: 'brief' } };
  const state = extractStrategicStateFromFacts([
    { id: 'r', type: 'plan.rule', data: { kind: 'exam', date: '2026-12-10' } },
    { id: 'a', type: 'plan.campaignArc', data: { exams: [exam], manualOverride: null, weeksRemaining: 0 } },
    { id: 'b', type: 'plan.campaignArc', data: { weeksRemaining: 5 } },
    decision, { ...decision, id: 'd2' },
  ], [
    { id: 'skip', type: 'capture.source', data: { chapterId: '', topic: '代数', createdAt: '2026-10-01' } },
    { id: 'keep', type: 'capture.source', data: { chapterId: null, topic: '函数', createdAt: '2026-10-02' } },
  ]);
  expect(state).toMatchObject({
    exams: [exam, { ref: 'r', date: '2026-12-10' }], manualOverride: null, weeksRemaining: 0,
    dismissedInflectionIds: ['brief', 'brief'], shownCountThisYear: 2,
    recentIngests10d: [{ id: 'keep', chapterId: '函数', ingestedAt: '2026-10-02' }],
  });
});
