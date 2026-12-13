import { expect, test } from 'vitest';
import { factId, type Revision, type Tick } from '@mangekyo/kernel';
import {
  projectBatchConceptMastery, projectCalibrationSummary, type CalibrationInputRecord, type ConceptAttemptEvidence,
  selectExamCalibration, examAttemptScore, projectExamMastery,
} from './views/knowledge-mastery.ts';
import { correctionRetentionObservation, evaluateRetention, reconcileRetention } from './views/retention.ts';

const id = (n: number) => factId(String(n).padStart(26, '0'));
const rev = 1 as Revision;
const tick = (n: number) => String(n) as Tick;
const asOf = '2026-11-21T12:00:00.000Z';

function attempt(conceptId: ReturnType<typeof id>, overrides: Partial<ConceptAttemptEvidence> = {}): ConceptAttemptEvidence {
  return {
    conceptId, submission: { id: id(10), rev, type: 'activity.retentionPosttestSubmission' },
    questionId: id(20), occurredAt: '2026-11-21T10:00:00.000Z', recordedTick: tick(10),
    outcome: 'correct', exposure: 'independent', basisRefs: [{ id: id(30), rev, type: 'content.knowledgeEdge' }],
    ...overrides,
  };
}

test('projectBatchConceptMastery enforces honest unknown and classifies steady/fading/fragile', () => {
  const [cEmpty, cExposed, cIncomplete, cSteady, cFading, cFragile, cMisconception, cForecast] = [1, 2, 3, 4, 5, 6, 7, 8].map(id);
  const result=projectBatchConceptMastery({asOf,conceptIds:[cEmpty!,cExposed!,cIncomplete!,cSteady!,cFading!,cFragile!,cMisconception!,cForecast!],attempts:[attempt(cExposed!,{exposure:'exposed'}),attempt(cIncomplete!,{exposure:'unknown'}),attempt(cSteady!,{submission:{id:id(11),rev,type:'activity.retentionPosttestSubmission'}}),attempt(cFading!,{submission:{id:id(12),rev,type:'activity.retentionPosttestSubmission'},occurredAt:'2026-11-10T10:00:00.000Z'}),attempt(cFragile!,{submission:{id:id(13),rev,type:'activity.retentionPosttestSubmission'},outcome:'incorrect'}),attempt(cMisconception!,{submission:{id:id(14),rev,type:'activity.retentionPosttestSubmission'}}),attempt(cForecast!,{submission:{id:id(15),rev,type:'activity.retentionPosttestSubmission'},recordedTick:tick(15)}),],forecasts:[{conceptId:cForecast!,effectiveTick:tick(18),observedThrough:tick(16),probability:0.52,basisRefs:[{id:id(40),rev,type:'activity.workbookPaper'}],}],activeMisconceptionConceptIds:new Set([cEmpty!,cMisconception!]),});
  expect(result.get(cEmpty!)).toMatchObject({ status: 'unknown', retrievability: null, independentCount: 0, basisRefs: [] });
  expect(result.get(cExposed!)).toMatchObject({ status: 'unknown', retrievability: null, independentCount: 0 });
  expect(result.get(cIncomplete!)).toMatchObject({ status: 'unknown', retrievability: null, reason: 'incomplete-coverage' });
  expect(result.get(cSteady!)).toMatchObject({ status: 'steady', retrievability: null, independentCount: 1 });
  expect(result.get(cFading!)).toMatchObject({ status: 'fading', retrievability: null, independentCount: 1 });
  expect(result.get(cFragile!)).toMatchObject({ status: 'fragile', retrievability: null, independentCount: 1 });
  expect(result.get(cMisconception!)).toMatchObject({ status: 'fragile', retrievability: null, independentCount: 1 });
  expect(result.get(cForecast!)).toMatchObject({ status: 'fading', retrievability: 0.52, independentCount: 1 });
});

test('projectCalibrationSummary stays unknown without independent matched/missed reconciliations', () => {
  const base:CalibrationInputRecord={id:id(50),key:'k1',forecastId:id(51),itemId:'q1',status:'contaminated',effectiveTick:tick(20),method:{id:'cognition',version:'3'},window:{requestedAt:asOf,through:asOf},observation:{result:'correct',exposure:'exposed'},href:'/api/retention/k1',};
  expect(projectCalibrationSummary([])).toEqual({ status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] });
  expect(projectCalibrationSummary([base])).toMatchObject({ status: 'unknown', totalReconciliations: 1, confirmed: 0, missed: 0 });
  expect(projectCalibrationSummary([base,{...base,id:id(52),status:'matched',effectiveTick:tick(21),observation:{result:'correct',exposure:'independent'}},{...base,id:id(53),status:'missed',effectiveTick:tick(22),observation:{result:'incorrect',exposure:'independent'}}])).toMatchObject({status:'available',totalReconciliations:3,confirmed:1,missed:1});
});

test('correction evidence evolves fragile->fading honestly without fabricating independent mastery or retention match', () => {
  const [cOnlyCorr, cWrongCorr, cFixed, cMiscon] = [61, 62, 63, 64].map(id);
  const corr = (conceptId: ReturnType<typeof id>, subNum: number, outcome: 'correct' | 'incorrect', occurredAt: string): ConceptAttemptEvidence => ({
    conceptId, submission: { id: id(subNum), rev, type: 'activity.workbookCorrection' },
    questionId: id(20), occurredAt, recordedTick: tick(subNum),
    outcome, exposure: 'exposed', evidenceKind: 'correction', basisRefs: [],
  });
  const res = projectBatchConceptMastery({
    asOf,
    conceptIds: [cOnlyCorr!, cWrongCorr!, cFixed!, cMiscon!],
    attempts: [
      corr(cOnlyCorr!, 70, 'correct', '2026-11-21T11:00:00.000Z'),
      attempt(cWrongCorr!, { submission: { id: id(71), rev, type: 'activity.workbookAttempt' }, outcome: 'incorrect' }),
      corr(cWrongCorr!, 72, 'incorrect', '2026-11-21T11:00:00.000Z'),
      attempt(cFixed!, { submission: { id: id(73), rev, type: 'activity.workbookAttempt' }, outcome: 'incorrect' }),
      corr(cFixed!, 74, 'correct', '2026-11-21T11:00:00.000Z'),
      attempt(cMiscon!, { submission: { id: id(75), rev, type: 'activity.workbookAttempt' }, outcome: 'incorrect' }),
      corr(cMiscon!, 76, 'correct', '2026-11-21T11:00:00.000Z'),
    ],
    activeMisconceptionConceptIds: new Set([cMiscon!]),
  });
  expect(res.get(cOnlyCorr!)).toMatchObject({ status: 'unknown', independentCount: 0 });
  expect(res.get(cWrongCorr!)).toMatchObject({ status: 'fragile', independentCount: 1, correctionCount: 1 });
  expect(res.get(cFixed!)).toMatchObject({
    status: 'fading', independentCount: 1, correctionCount: 1, lastCorrectionAt: '2026-11-21T11:00:00.000Z',
    basisRefs: expect.arrayContaining([expect.objectContaining({ id: id(74), type: 'activity.workbookCorrection' })]),
  });
  expect(res.get(cMiscon!)).toMatchObject({ status: 'fragile', independentCount: 1, correctionCount: 1 });

  const forecast = evaluateRetention(
    { id: 'cognition', version: '6.1', engine: 'python', deriver: 'learner/cognition@6.1' },
    {
      target: { activity: 'frozen-workbook-item', paper: { id: id(80), rev }, itemId: 'q1', condition: 'same-item', gradingVersion: 'workbook-v1' },
      window: { requestedAt: '2026-11-21T10:00:00.000Z', through: '2026-11-22T10:00:00.000Z' },
      observedThrough: tick(10), observations: [],
    },
    {
      kind: 'probabilistic', probability: 0.7, interval: [0.5, 0.9], uncertainty: 0.2, effectiveEvidence: 1,
      bucket: { kcId: cFixed!, representation: '', context: '', method: '' }, basis: null,
    },
  );
  const obs = correctionRetentionObservation({
    correction: { id: id(74), rev }, originalAttempt: { id: id(73), rev },
    correctedAt: '2026-11-21T11:00:00.000Z', admittedAt: tick(20), verdict: 'correct',
  });
  expect(reconcileRetention(forecast, obs)).toMatchObject({
    status: 'contaminated',
    observation: { result: 'correct', exposure: { kind: 'exposed', level: 'solution_seen' } },
  });
});

test('exam calibration takes the first eligible method and keeps the original evidence in order', () => {
  const view = {
    id: 'a', key: 'first', kind: 'reconciliation', forecastId: 'forecast', status: 'matched',
    observation: { result: 'correct', exposure: 'independent' }, evidence: [{ id: 'paper' }, { id: 'submission' }],
  };
  const forecast = {
    method: { id: 'r', version: '2' }, estimate: { kind: 'probabilistic', probability: 0.7, bucket: { kcId: 'target' } },
    input: { target: { itemId: 'item' } },
  };
  const other = { ...forecast, method: { id: 'r', version: '1' } };
  const eligible = { view, forecast };
  const missed = { view: { ...view, status: 'missed', observation: { result: 'incorrect', exposure: 'independent' } }, forecast };
  const rows = [
    { view: { ...view, status: 'contaminated' }, forecast: other },
    { view: { ...view, evidence: [] }, forecast: other },
    { view: { ...view, observation: { result: 'correct', exposure: 'exposed' } }, forecast: other },
    { view, forecast: { ...other, estimate: { kind: 'probabilistic', bucket: { kcId: 'target' } } } },
    eligible, { view, forecast: other }, missed,
  ];
  const result = selectExamCalibration(rows, new Set(['target']));
  expect(result.calibrationMethod).toBe('r@2');
  expect(result.selected.map(s => s.sample.observed)).toEqual([1, 0]);
  expect(result.selected[0]?.row).toBe(eligible);
  expect(result.selected[1]?.row).toBe(missed);
  expect(result.selected[0]?.sample.observationId).toBe('["submission","item"]');
  expect(selectExamCalibration(rows, new Set()).selected).toEqual([]);
});

test('exam mastery needs independent observations through the cut-off', () => {
  const cutoff = Date.parse(asOf);
  expect(examAttemptScore(attempt(id(1), { exposure: 'exposed' }), cutoff)).toBeUndefined();
  expect(examAttemptScore(attempt(id(1), { occurredAt: '2026-11-21T12:00:00.001Z' }), cutoff)).toBeUndefined();
  expect(examAttemptScore(attempt(id(1), { occurredAt: asOf }), cutoff)).toBe(1);
  expect(projectExamMastery(id(1), new Map())).toBeUndefined();
  expect(projectExamMastery(id(1), new Map([['a', 1], ['b', 0]])))
    .toMatchObject({ independentAttemptCount: 2, mean: 0.5, attemptIds: ['a', 'b'] });
});
