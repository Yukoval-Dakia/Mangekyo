import { expect, it } from 'vitest';
import { estimateCalibratedExamScoreInterval as predict } from './exam-score-forecast.ts';

const exam = {
  title: '期末', scope: [{ topic: 'A', conceptIds: ['a', 'b', 'a'] }, { topic: 'B', conceptIds: ['a'] }],
  weights: [{ topic: 'A', weight: 80 }, { topic: 'B', weight: 20 }],
};
const mastery = (conceptId: string, uncertainty = 0.1) =>
  ({ conceptId, mean: 0.5, uncertainty, independentAttemptCount: 3 });
const calibration = ['1', '2'].map(id =>
  ({ conceptId: 'a', forecastId: id, observationId: id, predicted: 0.95, observed: 1 }));

it('MAN-673 缺测、无独立证据或无效后验不算覆盖，跨主题重复概念只计一次', () => {
  const absent = { ...mastery('b'), independentAttemptCount: 0 };
  expect(predict({ exam, mastery: [], calibration })).toMatchObject({ reason: 'cold_start', coverageRatio: 0 });
  for (const b of [absent, mastery('b', NaN), mastery('outside')]) {
    expect(predict({ exam, mastery: [mastery('a'), b], calibration })).toMatchObject({
      kind: 'unknown', reason: 'insufficient_scope_coverage', coverageRatio: 0.5,
    });
  }
});

it('MAN-673 合并同一概念的权重后传播后验方差，区间随不确定性变宽', () => {
  const interval = (sd: number) => predict({ exam, mastery: [mastery('a', sd), mastery('b', sd)], calibration });
  const result = interval(0.1);
  expect(result).toMatchObject({ kind: 'interval', coverageRatio: 1, low: 37, high: 63 });
  expect(result).not.toHaveProperty('confidenceLevel');
  expect(interval(0.2)).toMatchObject({ low: 30, high: 70 });
});
