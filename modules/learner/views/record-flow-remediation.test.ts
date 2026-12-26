import { expect, it } from 'vitest';
import { atDay, conceptFact, flowFact } from '../test/evidence.ts';
import {
  collectGraphConceptSources, indexRecordFlowSnapshot, projectLearnerModelFlowSignals, projectRecordFlow,
  summarizeRecordFlowForList, type FlowGraphSnapshot,
} from './record-flow.ts';
import { workbookAppealGradeType } from './workbook-appeal-grade.ts';

const concept = conceptFact('concept', '对照实验');
const paperId = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
const attemptId = (day: number) => `01ARZ3NDEKTSV4RRFFQ69G5FB${day}`;
function submit(day: number, result: string, options: {
  paper?: string; item?: string; source?: { id: string; rev: number }; helpLevel?: string | null; at?: string;
} = {}) {
  const id = options.item ?? 'q1';
  const stage = result === 'incorrect' ? { errorStage: 'modeling' } : {};
  return flowFact(attemptId(day), 'activity.workbookAttempt', String(day + 1), {
    paperId: options.paper ?? paperId, submittedAt: options.at ?? atDay(day), helpLevel: 'independent',
    paper: { questions: [{ id, conceptIds: [concept.id], sourceQuestionRef: options.source }] },
    feedback: [{ questionId: id, result, helpLevel: options.helpLevel, ...stage }],
  });
}
const wrong = submit(1, 'incorrect');
const right = submit(2, 'correct');
const snapshot = (...facts: typeof wrong[]) => indexRecordFlowSnapshot([concept, ...facts], []);
const flow = (snap: FlowGraphSnapshot) => projectRecordFlow(concept.id, snap)!;
const error = (day: number) => ({ id: `error:${attemptId(day)}:q1`, status: 'observed', errorStage: 'modeling' });

it.each([4, 5, 6, 7])('MAN-600 累计 %i 次与最近四次各保留原提交身份', count => {
  const attempts = Array.from({ length: count }, (_, i) => submit(i + 1, 'correct'));
  const snap = snapshot(...attempts);
  const [signal] = projectLearnerModelFlowSignals([concept.id], snap);
  expect(signal?.recentAttempts.map(a => a.attemptId)).toEqual(attempts.slice(-4).reverse().map(a => a.id));
  expect(summarizeRecordFlowForList([concept.id], snap)[concept.id]?.attemptCount).toBe(count);
});

it('MAN-311 同题独立做对后只移除活跃错因，保留作答顺序、原错因和真实掌握状态', () => {
  const snap = snapshot(right, wrong);
  expect([
    flow(snap), summarizeRecordFlowForList([concept.id], snap)[concept.id],
    collectGraphConceptSources(snap), projectLearnerModelFlowSignals([concept.id], snap),
  ]).toMatchObject([
    { misconceptions: [], mastery: { level: 'unknown', score: null, evidenceCount: 0 },
      attempts: [{ verdict: 'correct' }, { verdict: 'incorrect', errorStage: 'modeling' }] },
    { errorStageCount: 0, attemptCount: 2 },
    [{ errorStageCount: 0, linkedAttemptCount: 2, remediated: true }],
    [{ misconceptions: [], remediated: true }],
  ]);
});

it.each([
  ['部分正确', submit(2, 'partial')], ['提示', submit(2, 'correct', { helpLevel: 'hinted' })],
  ['看过答案', submit(2, 'correct', { helpLevel: 'solution_seen' })],
  ['未知', submit(2, 'correct', { helpLevel: 'unknown' })], ['题项独立性为空', submit(2, 'correct', { helpLevel: null })],
  ['同卷不同题', submit(2, 'correct', { item: 'q2' })], ['不同卷同题号', submit(2, 'correct', { paper: 'another' })],
  ['同一时刻', submit(2, 'correct', { at: atDay(1) })], ['较早提交', submit(2, 'correct', { at: atDay(0) })],
])('MAN-311 %s 不会消去旧错因', (_, other) => {
  const snap = snapshot(wrong, other);
  expect([
    flow(snap).misconceptions, collectGraphConceptSources(snap),
    projectLearnerModelFlowSignals([concept.id], snap)[0]?.remediated,
  ]).toMatchObject([[error(1)], [{ errorStageCount: 1 }], undefined]);
});

it('MAN-311 连错、复发、跨卷同源与授权凭据闭环边界', () => {
  const relapse = submit(3, 'incorrect'), source = { id: 'bank', rev: 2 };
  const initial = submit(1, 'incorrect', { source });
  const retry = (rev: number) => submit(2, 'correct', { paper: 'other', item: 'q2', source: { ...source, rev } });
  expect([
    flow(snapshot(wrong, relapse)).misconceptions, flow(snapshot(relapse, wrong, right)).misconceptions,
    projectLearnerModelFlowSignals([concept.id], snapshot(wrong, right, submit(3, 'partial')))[0]?.remediated,
    flow(snapshot(initial, retry(2))).misconceptions, flow(snapshot(initial, retry(3))).misconceptions,
  ]).toMatchObject([[error(3), error(1)], [error(3)], undefined, [], [error(1)]]);
  const snap = snapshot(wrong, right), key = `${right.id}:1:q1`;
  const witness = { helpLevel: 'independent', concepts: new Set([concept.id]) };
  const projectWith = (k: string, w: typeof witness) =>
    flow({ ...snap, workbookEvidence: new Map([[k, w]]) }).misconceptions;
  expect([
    projectWith(`${right.id}:2:q1`, witness), projectWith(key, { ...witness, helpLevel: 'solution_seen' }),
    projectWith(key, { ...witness, concepts: new Set(['other']) }), projectWith(key, witness),
  ]).toMatchObject([[error(1)], [error(1)], [error(1)], []]);
});

it('MAN-311 后一次独立作答申诉改判正确，按原提交时间闭环', () => {
  const second = submit(2, 'incorrect');
  const appeal = flowFact('grade', workbookAppealGradeType, '6', {
    paperId, attemptId: second.id, attemptRev: 1, itemId: 'q1', verdict: 'correct', resolvedAt: atDay(4),
    basis: {
      version: 1, learner: '01ARZ3NDEKTSV4RRFFQ69G5FK1', purpose: 'storage', gatherTick: '3',
      inputs: [{ kind: 'fact', id: second.id, rev: 1, accessEpoch: '1', mode: 'following' }],
    },
  });
  expect([
    flow(snapshot(wrong, second, appeal)).misconceptions,
    flow(snapshot(wrong, second, appeal, submit(3, 'incorrect'))).misconceptions,
  ]).toMatchObject([[], [error(3)]]);
});
