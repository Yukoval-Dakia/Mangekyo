import { factId, learnerId, stableId, type CriterionObservationV2, type FactId, type FactSnapshot, type Revision, type Tick } from '@mangekyo/kernel';
import { expect, it, vi } from 'vitest';
import { gatherExamScoreForecast } from '../transparency.ts';
import { estimateCalibratedExamScoreInterval, type ExamScoreForecastInput } from '../../../../modules/plan/views/exam-score-forecast.ts';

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

it('uses each concept’s rubric score when forecasting an exam', async () => {
  const learner = learnerId(stableId('learner')), rev = 1 as Revision, occurredAt = '2026-11-30T00:00:00.000Z';
  const fact = (key: string, type: string): FactSnapshot => ({
    ref: { learner, id: factId(stableId(key)), rev }, type, accessEpoch: '0' as Tick, purpose: ['storage'], value: {},
  });
  const concepts = [fact('A', 'content.asset'), fact('B', 'content.asset')];
  const submissions = [1, 2, 3].map(i => fact('submission-' + i, 'activity.workbookAttempt'));
  const questionId = factId(stableId('multi-concept-item'));
  const criteria = concepts.map(({ ref: { id } }, index): CriterionObservationV2 => ({
    criterion_id: 'criterion-' + index, input_refs: [{ slot_id: 'answer', path: '/value' }],
    earned: index === 0 ? 9 : 1, maximum: 10, outcome: 'partial',
    kc_links: [{ kc_id: id, weight: 1, role: 'target', source: 'authored' }],
    evaluator: { id: 'rubric', version: '1' },
  }));
  const attempts = submissions.flatMap(submission => concepts.map(({ ref: { id } }) => ({
    conceptId: id, submission: { ...submission.ref, type: submission.type }, questionId, itemId: 'item', occurredAt,
    outcome: 'partial' as const, exposure: 'independent' as const, scoreNorm: 0.5, criteria, basisRefs: [],
  })));
  const nodes = concepts.map(({ ref }, index) => ({ id: ref.id, rev, factType: 'content.asset' as const, title: index === 0 ? 'A' : 'B', aliases: [] }));
  const reconciliations = nodes.map(({ id }, index) => {
    const key = stableId('reconciliation', String(index));
    return {
      view: { id: key, key, kind: 'reconciliation', forecastId: key, status: 'matched',
        observation: { result: 'correct', exposure: 'independent' }, evidence: [{ id: submissions[index]!.ref.id }] },
      forecast: { estimate: { kind: 'probabilistic', probability: 1 }, input: { target: { itemId: 'item', dimensions: { kcId: id } } },
        method: { id: 'retention', version: '1' } }, facts: [],
    };
  });
  const first = attempts[0]!;
  const wrongBasis = { ...first.submission, type: 'activity.workbookPaper' };
  const skipped = { ...first, outcome: 'incorrect' as const, basisRefs: [wrongBasis] };
  const other = reconciliations[0]!;
  reconciliations.splice(1, 0, {
    view: { ...other.view, key: stableId('different-method'), id: stableId('different-method') },
    forecast: { ...other.forecast, method: { id: 'retention', version: '2' } }, facts: [],
  });
  const gathered = await gatherExamScoreForecast({ learner, query: vi.fn().mockResolvedValue({ rows: [{ clock: '1' }], rowCount: 1 }) },
    occurredAt, { fact: fact('exam', 'plan.rule'), exam: { kind: 'exam', date: '2026-12-01', scope: ['A', 'B'],
      weights: [{ topic: 'A', weight: 80 }, { topic: 'B', weight: 20 }] } }, async () => ({
      graph: { nodes }, attempts: [skipped, ...attempts, { ...first, outcome: 'incorrect' as const }],
      mastery: new Map(nodes.map(({ id }) => [id, { status: 'steady' }])), retention: { reconciliations },
      read: { fact: vi.fn().mockImplementation(async (id: FactId) => [...concepts, ...submissions].find(row => row.ref.id === id)) },
    }));
  expect(gathered.calibrationMethod).toBe('retention@1');
  expect(gathered.input?.calibration).toHaveLength(2);
  expect(gathered.manifest?.inputs.filter(w => w.kind === 'slot').map(w => w.slotKey))
    .toEqual([reconciliations[0]!.view.key, reconciliations[2]!.view.key]);
  expect(gathered.input?.mastery[0]?.mean).toBeCloseTo(0.74);
  expect(gathered.input?.mastery[1]?.mean).toBeCloseTo(0.26);
  expect(gathered.forecast).toMatchObject({ kind: 'interval', low: 34, high: 94 });
});
