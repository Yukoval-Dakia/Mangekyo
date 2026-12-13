import { factId, type Revision, type Tick } from '@mangekyo/kernel';
import { expect, it } from 'vitest';
import { extractConceptForecastSignals, projectBatchConceptMastery } from './views/knowledge-mastery.ts';
import { indexRecordFlowSnapshot } from './views/record-flow.ts';

const kcId = factId('01ARZ3NDEKTSV4RRFFQ69G5FAV');
const tick = '5' as Tick;

it.each([
  [0.66, [0.17, 0.95], 'fading'],
  [0.66, [0.50, 0.80], 'fading'],
  [0.90, [0.17, 0.95], 'fading'],
  [0.72, [0.45, 0.95], 'steady'],
  [0.90, [0.449999, 0.95], 'fading'],
] as const)('MAN-288 保持率 %f、区间 %j 的概念投影为 %s', (probability, interval, status) => {
  const forecasts = extractConceptForecastSignals([{
    kcId, probability, interval, effectiveTick: tick, observedThrough: tick, paperQuestionIds: [], basisRefs: [],
  }], new Set([kcId]), new Map());
  const view = projectBatchConceptMastery({
    asOf: '2026-12-31T08:00:00Z', conceptIds: [kcId], forecasts,
    attempts: [{
      conceptId: kcId, recordedTick: tick, occurredAt: '2026-12-15T08:00:00Z',
      submission: { id: factId('01ARZ3NDEKTSV4RRFFQ69G5FAW'), rev: 1 as Revision, type: 'activity.workbookAttempt' },
      questionId: factId('01ARZ3NDEKTSV4RRFFQ69G5FAX'), outcome: 'correct', exposure: 'independent', basisRefs: [],
    }],
  });
  expect(view.get(kcId)).toMatchObject({ status, retrievability: probability, masteryInterval: interval, independentCount: 1 });
});

it.each([
  [0.66, [0.17, 0.95], 'developing'],
  [0.90, [0.17, 0.95], 'developing'],
  [0.90, [0.45, 0.95], 'solid'],
] as const)('MAN-288 记录流的三种认知来源在 %f、%j 下均为 %s', (r, interval, level) => {
  const [low, high] = interval;
  const snapshot = indexRecordFlowSnapshot([], [
    {
      id: 'belief', slotType: 'learner.cognition', slotKey: 'test',
      value: {
        method_version: 'cognition@6.1',
        beliefs_v2: [{
          kc_id: 'aggregate', state: 'observed', probability: 0.9, r_now: r, interval, control_state: { n_indep: 3 },
        }],
        state_vector: [{
          concept_id: 'axis', state: 'known', mastery_prob: 0.9, r_now: r, effective_evidence: 3,
          uncertainty: { kind: 'interval', low, high },
        }],
      },
    },
    {
      id: 'frozen', slotType: 'predict.forecast', slotKey: 'test',
      value: {
        method: { id: 'cognition', version: '6.1' },
        estimate: {
          kind: 'probabilistic', bucket: { kcId: 'frozen' }, probability: r, masteryProb: 0.9, interval, effectiveEvidence: 3,
        },
      },
    },
  ]);
  for (const id of ['aggregate', 'axis', 'frozen']) {
    expect(snapshot.masteryByConcept?.get(id)).toMatchObject({ beliefState: 'observed', level, retrievability: r });
  }
});
