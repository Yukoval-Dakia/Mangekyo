import { expect, it } from 'vitest';
import {
  collectSingleConceptFaultWitnesses, indexRecordFlowSnapshot, projectAgentRecordFlow, projectRecordFlow, type RawFlowDerivation,
} from './views/record-flow.ts';
import { flowEdge, flowFact } from './test/evidence.ts';

const submission = { id: 'answer', rev: 2, type: 'activity.workbookAttempt' };
const independent = {
  submission, itemId: 'item', conceptId: 'a', exposure: 'independent', helpLevel: 'independent', outcome: 'correct',
};

it.each(['beliefs_v2', 'state_vector'])('MAN-567 %s 只计清单中当前版次的独立已判题位', field => {
  const project = (attempt = independent, rev = 2, n_indep = 2, newer?: RawFlowDerivation) => {
    const ref = { ref: 'answer#item', rev }, row = field === 'beliefs_v2'
      ? { kc_id: 'a', state: 'observed', probability: 0.9, control_state: { n_indep }, evidence_refs: [{ id: 'answer', rev }, ref] }
      : { concept_id: 'a', state: 'known', r_now: 0.9, effective_evidence: 3, evidence_refs: [ref, ref] };
    const raw = { id: 'raw', slotType: 'learner.cognition', slotKey: 'snapshot', inputFacts: [submission],
      value: { method_version: field === 'beliefs_v2' ? 'cognition@6.1' : 'cognition@6', [field]: [row] } };
    return indexRecordFlowSnapshot([], newer ? [raw, newer] : [raw], [attempt]).masteryByConcept?.get('a');
  };
  expect(project()).toMatchObject({ beliefState: 'observed', independentCount: 1 });
  const unknown = { level: 'unknown', evidenceCount: 0 };
  expect(project(independent, 1)).toMatchObject(unknown);
  if (field === 'beliefs_v2') expect(project(independent, 2, 0)).toMatchObject(unknown);
  for (const change of [
    { helpLevel: 'hinted' }, { exposure: 'exposed' }, { outcome: 'unknown' }, { conceptId: 'other' },
    { evidenceKind: 'correction' }, { submission: { ...submission, type: 'activity.workbookPaper' } },
  ]) expect(project({ ...independent, ...change })).toMatchObject(unknown);
  const unknownSlot = { id: 'new', slotType: 'learner.cognition', slotKey: 'new', effectiveTick: '2', inputFacts: [submission],
    value: { method_version: field === 'beliefs_v2' ? 'cognition@6.1' : 'cognition@6',
      [field]: [field === 'beliefs_v2' ? { kc_id: 'a', state: 'unknown' } : { concept_id: 'a', state: 'unknown' }] } };
  expect(project(independent, 2, 2, unknownSlot)).toMatchObject(unknown);
});

it.each([
  [0.45, 0.10, 'retrieval'], [0.10, 0.30, 'encoding'], [0.40, 0.25, 'retrieval'],
  [0.39, 0.25, 'encoding'], [0.39, 0.24, undefined],
] as const)('MAN-349 实测与冻结预测采用相同干扰优先级 (%s, %s)', (i_ret, i_enc, expected) => {
  const control = { n_indep: 1, i_ret, i_enc };
  const belief = { kc_id: 'a', state: 'observed', probability: 0.7, control_state: control, evidence_refs: [submission] };
  const estimate = { kind: 'probabilistic', probability: 0.7, bucket: { kcId: 'b' }, controlState: control };
  const { masteryByConcept } = indexRecordFlowSnapshot([], [
    { id: 'a', slotType: 'learner.cognition', slotKey: 'a', inputFacts: [submission], value: { method_version: 'cognition@6.1', beliefs_v2: [belief] } },
    { id: 'b', slotType: 'predict.forecast', slotKey: 'b', value: { method: { id: 'cognition', version: '6.1' }, estimate } },
  ], [independent]);
  for (const id of ['a', 'b']) {
    const mastery = masteryByConcept?.get(id);
    expect(mastery?.beliefState).toBe('observed');
    if (expected) expect(mastery?.interferenceKind).toBe(expected);
    else expect(mastery).not.toHaveProperty('interferenceKind');
  }
});

it('邻接概念不污染掌握度、独立卷面行不串入概念视图、冻结卷回退且正式评卷新字段生效', () => {
  const snap2 = indexRecordFlowSnapshot(
    [
      flowFact('ca', 'content.asset', '1', { kind: 'concept', title: '概念A' }),
      flowFact('cb', 'content.asset', '1', { kind: 'concept', title: '概念B' }),
      flowFact('qa', 'content.asset', '1', { kind: 'question', title: '源题' }),
      flowEdge('e1', '1', 'targets_concept', 'question', 'qa', 'concept', 'ca'),
      flowEdge('e2', '1', 'prereq_of', 'concept', 'cb', 'concept', 'ca'),
      flowFact('pp', 'activity.workbookPaper', '2', {
        title: '卷',
        questions: [
          { id: 'qq1', prompt: 'p', sourceQuestionRef: { id: 'qa', rev: 1 } },
          { id: 'qq2', prompt: '独立题' },
        ],
      }),
      flowFact('aa', 'activity.workbookAttempt', '3', {
        paperId: 'pp',
        submittedAt: '2026-11-20T10:00:00Z',
        feedback: [
          { questionId: 'qq1', result: 'correct' },
          { questionId: 'qq2', result: 'incorrect' },
        ],
      }),
      flowFact('ae', 'activity.workbookAttempt', '4', {
        submittedAt: '2026-11-20T11:00:00Z',
        paper: { questions: [{ id: 'qe1', prompt: 'p', sourceQuestionRef: { id: 'qa', rev: 1 } }] },
        feedback: [{ questionId: 'qe1', result: 'correct' }],
      }),
    ],
    [
      {
        id: 'fa1',
        slotType: 'activity.workbookFormalAssessment',
        slotKey: 'ae',
        value: {
          result: { submissionRef: { id: 'ae' }, outcomes: [{ questionId: 'qe1', verdict: 'incorrect', errorStage: 'execution' }] },
        },
      },
    ],
  );
  const flow = projectRecordFlow('ca', snap2)!;
  expect([
    flow.attempts.map(a => a.itemId),
    flow.attempts.map(a => a.verdict),
    flow.mastery.evidenceCount,
    flow.attempts[0]?.errorStage,
  ]).toEqual([['qe1', 'qq1'], ['incorrect', 'correct'], 0, 'execution']);
});

it('N6.2 错因见证仅提取未订正单概念错题并排除多概念联合错题', () => {
  const snap = indexRecordFlowSnapshot(
    [
      flowFact('c1', 'content.asset', '1', { kind: 'concept', title: '换元定义域' }),
      flowFact('c2', 'content.asset', '1', { kind: 'concept', title: '单调性' }),
      flowFact('q1', 'content.asset', '1', { kind: 'question', title: '单概念题' }),
      flowFact('q2', 'content.asset', '1', { kind: 'question', title: '双概念题' }),
      flowEdge('e1', '1', 'targets_concept', 'question', 'q1', 'concept', 'c1'),
      flowEdge('e2', '1', 'targets_concept', 'question', 'q2', 'concept', 'c1'),
      flowEdge('e3', '1', 'targets_concept', 'question', 'q2', 'concept', 'c2'),
      flowFact('at1', 'activity.workbookAttempt', '2', {
        paperId: 'p1',
        submittedAt: '2026-11-29T08:00:00Z',
        paper: {
          questions: [
            { id: 'i1', sourceQuestionRef: { id: 'q1', rev: 1 } },
            { id: 'i2', sourceQuestionRef: { id: 'q2', rev: 1 } },
          ],
        },
        feedback: [
          { questionId: 'i1', result: 'incorrect', errorStage: 'modeling' },
          { questionId: 'i2', result: 'incorrect', errorStage: 'modeling' },
        ],
      }),
    ],
    [],
  );
  expect(collectSingleConceptFaultWitnesses(snap, new Map([['at1', new Set(['i1', 'i2'])]]))).toEqual([
    {
      attemptId: 'at1',
      questionId: 'q1',
      conceptId: 'c1',
      conceptTitle: '换元定义域',
      errorStage: 'modeling',
      witnessKind: 'single_kc',
      occurredAt: '2026-11-29T08:00:00Z',
    },
  ]);
  expect(collectSingleConceptFaultWitnesses(snap, new Map([['at1', new Set()]]))).toEqual([]);
  const snapWithDirect = indexRecordFlowSnapshot(
    [
      ...snap.factsById.values(),
      flowFact('p1', 'activity.workbookPaper', '1', {
        title: '卷',
        assessmentRelease: {
          id: 'rel1',
          items: [
            {
              itemId: 'i2',
              criteria: [{ criterionId: 'cr1', maximum: 2, kcLinks: [{ kcId: 'c2', weight: 1, role: 'target', source: 'authored' }] }],
            },
          ],
        },
      }),
    ],
    [
      {
        id: 'fa-direct',
        slotType: 'activity.workbookFormalAssessment',
        slotKey: 'at1',
        value: {
          result: {
            submissionRef: { id: 'at1' },
            outcomes: [{ itemId: 'i2', criterionId: 'cr1', outcome: 'incorrect', earned: 0, maximum: 2, errorStage: 'execution' }],
          },
        },
      },
    ],
  );
  expect(collectSingleConceptFaultWitnesses(snapWithDirect, new Map([['at1', new Set(['i2'])]]))).toEqual([
    {
      attemptId: 'at1',
      questionId: 'q2',
      conceptId: 'c2',
      conceptTitle: '单调性',
      errorStage: 'execution',
      witnessKind: 'direct_criterion',
      occurredAt: '2026-11-29T08:00:00Z',
    },
  ]);
});

it('照护暂停不进入讨论、直接记录或同伴见证，同概念的普通对话仍可见', () => {
  const concept = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const normal = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
  const paused = '01ARZ3NDEKTSV4RRFFQ69G5FD1';
  const turn = (id: string, tick: string) => flowFact(id, 'activity.studyTurn', tick, {
    sessionId: id, answer: '对话内容', currentObject: { kind: 'concept', id: concept },
  }, 'learner');
  const snap = indexRecordFlowSnapshot([
    flowFact(concept, 'content.asset', '1', { kind: 'concept', title: '力学' }),
    turn(normal, '2'), turn(paused, '3'),
  ], [{
    id: 'crisis', slotType: 'activity.teachingFeedback', slotKey: paused,
    value: { message: '照护卡片', carePause: { active: true, scope: 'nudges_and_paid_background' } },
  }]);
  expect(projectRecordFlow(paused, snap)).toBeNull();
  expect(projectRecordFlow(concept, snap)?.discussions.map(d => d.turnId)).toEqual([normal]);
  expect(projectAgentRecordFlow(concept, snap)?.witnessFactIds).not.toContain(paused);
});
