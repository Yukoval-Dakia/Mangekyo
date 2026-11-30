import { expect, it } from 'vitest';
import { estimateCalibratedExamScoreInterval, type ExamScoreForecastInput } from './exam-score-forecast.ts';

const input: ExamScoreForecastInput = {
  exam: { title: '物理期末', scope: [{ topic: '力学', conceptIds: ['force'] }], weights: [{ topic: '力学', weight: 100 }] },
  mastery: [{ conceptId: 'force', mean: 0.65, uncertainty: 0.05, independentAttemptCount: 3 }],
  calibration: [{ forecastId: 'f1', observationId: 'a1', conceptId: 'force', predicted: 0.9, observed: 1 },
    { forecastId: 'f2', observationId: 'a2', conceptId: 'force', predicted: 0.1, observed: 0 }],
};

it('abstains with missing weights, too few independent attempts, unpaired predictions or uncovered scope', () => {
  const estimate = estimateCalibratedExamScoreInterval;
  expect(estimate({ ...input, exam: { ...input.exam, weights: [] } })).toMatchObject({ kind: 'unknown', reason: 'missing_exam_weights' });
  expect(estimate({ ...input, mastery: [] })).toMatchObject({ kind: 'unknown', reason: 'cold_start' });
  expect(estimate({ ...input, calibration: input.calibration.map(row => ({ ...row, observationId: 'same' })) }))
    .toMatchObject({ kind: 'unknown', reason: 'uncalibrated_predictions' });
  expect(estimate({ ...input, exam: { ...input.exam, scope: [{ topic: '力学', conceptIds: ['force', 'momentum'] }] } }))
    .toMatchObject({ kind: 'unknown', reason: 'insufficient_scope_coverage' });
});

it('reports a bounded interval that widens with uncertainty and reconciliation error', () => {
  const estimate = estimateCalibratedExamScoreInterval;
  expect(estimate(input)).toMatchObject({ kind: 'interval', low: 46, high: 84, maximum: 100, calibrationSampleCount: 2, coverageRatio: 1 });
  const wider = estimate({ ...input, mastery: [{ ...input.mastery[0]!, uncertainty: 0.1 }],
    calibration: input.calibration.map(row => ({ ...row, predicted: 0.5 })) });
  expect(wider).toMatchObject({ kind: 'interval', low: 0, high: 100, calibrationMae: 0.5 });
  expect(JSON.stringify(wider)).not.toMatch(/提分|每分钟|保证/);
});
