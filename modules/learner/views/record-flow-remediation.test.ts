import { expect, it } from 'vitest';
import { atDay, flowFact } from '../test/evidence.ts';
import {
  collectGraphConceptSources, indexRecordFlowSnapshot, projectLearnerModelFlowSignals, projectRecordFlow, summarizeRecordFlowForList,
  type FlowGraphSnapshot,
} from './record-flow.ts';
import { workbookAppealGradeType } from './workbook-appeal-grade.ts';

const concept = flowFact('concept', 'content.asset', '1', { kind: 'concept', title: '对照实验' });
const paperId = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
const attemptId = (day: number) => `01ARZ3NDEKTSV4RRFFQ69G5FB${day}`;
function submit(day: number, result: string, options: {
  paper?: string; item?: string; source?: { id: string; rev: number }; helpLevel?: string | null; at?: string;
} = {}) {
  const id = options.item ?? 'q1';
  return flowFact(attemptId(day), 'activity.workbookAttempt', String(day + 1), {
    paperId: options.paper ?? paperId, submittedAt: options.at ?? atDay(day), helpLevel: 'independent',
    paper: { questions: [{ id, conceptIds: [concept.id], sourceQuestionRef: options.source }] },
    feedback: [{ questionId: id, result, helpLevel: options.helpLevel, ...(result === 'incorrect' && { errorStage: 'modeling' }) }],
  });
}
const wrong = submit(1, 'incorrect');
const right = submit(2, 'correct');
const snapshot = (...facts: typeof wrong[]) => indexRecordFlowSnapshot([concept, ...facts], []);
const flow = (snap: FlowGraphSnapshot) => projectRecordFlow(concept.id, snap)!;
const error = (day: number) => ({ id: `error:${attemptId(day)}:q1`, status: 'observed', errorStage: 'modeling' });

it('MAN-311 同题独立做对后只移除活跃错因，保留作答顺序、原错因和真实掌握状态', () => {
  const snap = snapshot(right, wrong);
  expect(flow(snap)).toMatchObject({
    misconceptions: [], mastery: { level: 'unknown', score: null, evidenceCount: 0 },
    attempts: [{ verdict: 'correct' }, { verdict: 'incorrect', errorStage: 'modeling' }],
  });
  expect(summarizeRecordFlowForList([concept.id], snap)[concept.id]).toMatchObject({ errorStageCount: 0, attemptCount: 2 });
  expect(collectGraphConceptSources(snap)).toMatchObject([{ errorStageCount: 0, linkedAttemptCount: 2, remediated: true }]);
  expect(projectLearnerModelFlowSignals([concept.id], snap)).toMatchObject([{ misconceptions: [], remediated: true }]);
});

it.each([
  ['部分正确', submit(2, 'partial')],
  ['提示', submit(2, 'correct', { helpLevel: 'hinted' })],
  ['看过答案', submit(2, 'correct', { helpLevel: 'solution_seen' })],
  ['未知', submit(2, 'correct', { helpLevel: 'unknown' })],
  ['题项独立性为空', submit(2, 'correct', { helpLevel: null })],
  ['同卷不同题', submit(2, 'correct', { item: 'q2' })],
  ['不同卷同题号', submit(2, 'correct', { paper: 'another' })],
  ['同一时刻', submit(2, 'correct', { at: atDay(1) })],
  ['较早提交', submit(2, 'correct', { at: atDay(0) })],
])('MAN-311 %s 不会消去旧错因', (_, other) => {
  const snap = snapshot(wrong, other);
  expect(flow(snap).misconceptions).toMatchObject([error(1)]);
  expect(collectGraphConceptSources(snap)).toMatchObject([{ errorStageCount: 1 }]);
  expect(projectLearnerModelFlowSignals([concept.id], snap)[0]?.remediated).toBeUndefined();
});

it('MAN-311 连错保留两条证据，订正后再错只保留新错因，部分正确也不能宣称已稳固', () => {
  const relapse = submit(3, 'incorrect');
  expect(flow(snapshot(wrong, relapse)).misconceptions).toMatchObject([error(3), error(1)]);
  expect(flow(snapshot(relapse, wrong, right)).misconceptions).toMatchObject([error(3)]);
  const partial = snapshot(wrong, right, submit(3, 'partial'));
  expect(projectLearnerModelFlowSignals([concept.id], partial)[0]?.remediated).toBeUndefined();
});

it('MAN-311 跨卷只匹配同一题源同一版本', () => {
  const source = { id: 'bank', rev: 2 };
  const initial = submit(1, 'incorrect', { source });
  const retry = (rev: number) => submit(2, 'correct', { paper: 'other', item: 'q2', source: { ...source, rev } });
  expect(flow(snapshot(initial, retry(2))).misconceptions).toEqual([]);
  expect(flow(snapshot(initial, retry(3))).misconceptions).toMatchObject([error(1)]);
});

it('MAN-311 授权凭据优先于原始字段，缺失、受助、版本或概念不符均不闭环', () => {
  const snap = snapshot(wrong, right);
  const workbookEvidence = new Map<string, { helpLevel: string; concepts: Set<string> }>();
  const project = () => flow({ ...snap, workbookEvidence }).misconceptions;
  const witness = { helpLevel: 'independent', concepts: new Set([concept.id]) };
  workbookEvidence.set(`${right.id}:2:q1`, witness);
  expect(project()).toMatchObject([error(1)]);
  const key = `${right.id}:1:q1`;
  workbookEvidence.set(key, { ...witness, helpLevel: 'solution_seen' });
  expect(project()).toMatchObject([error(1)]);
  workbookEvidence.set(key, { ...witness, concepts: new Set(['other']) });
  expect(project()).toMatchObject([error(1)]);
  workbookEvidence.set(key, witness);
  expect(project()).toEqual([]);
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
  expect(flow(snapshot(wrong, second, appeal)).misconceptions).toEqual([]);
  expect(flow(snapshot(wrong, second, appeal, submit(3, 'incorrect'))).misconceptions).toMatchObject([error(3)]);
});
