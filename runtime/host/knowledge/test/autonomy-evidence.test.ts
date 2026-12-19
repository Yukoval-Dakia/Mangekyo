import { expect, it } from 'vitest';
import type { RetentionObservation } from '@mangekyo/module-learner/views/retention';
import { summarizeAutonomyEvidence as summarize } from '../autonomy-evidence.ts';

const observation = (id: string, hour: number, result: RetentionObservation['result'] = 'correct') => ({
  submittedAt: new Date(hour * 3_600_000).toISOString(), submission: { id, rev: 1 },
  result, exposure: { kind: 'independent' },
}) as RetentionObservation;
const forecast = (...observations: RetentionObservation[]) => ({
  input: { target: { itemId: 'item' }, observations },
  estimate: { kind: 'probabilistic', probability: 0.99, controlState: { n_indep: 100 } },
});

it('MAN-673 无独立作答时，模型的高概率与计数不能充当真实成绩', () => {
  const assisted = { ...observation('a', 1), exposure: { kind: 'exposed' as const, refs: [] } };
  expect(summarize([forecast(assisted, observation('b', 2, 'unknown'))])).toEqual({
    streak: 0, recentCount: 0, recentAccuracy: 0, consecutiveFailures: 0,
  });
});

it('MAN-673 按交卷时刻去重并计连续次数，同刻正误并列不虚构先后', () => {
  const last = observation('d', 4);
  const rows = [
    forecast(last, observation('b', 2, 'incorrect')), forecast(observation('a', 1), observation('c', 3), last),
  ];
  expect(summarize(rows)).toMatchObject({ streak: 2, recentCount: 4, recentAccuracy: 0.75 });
  const tied = forecast(observation('e', 4, 'incorrect'));
  expect(summarize([...rows, tied])).toMatchObject({ streak: 0, consecutiveFailures: 0 });
  expect(summarize([tied, ...rows])).toEqual(summarize([...rows, tied]));
});
