import { describe, expect, it } from 'vitest';
import { indexRecordFlowSnapshot, projectRecordFlow, type RawFlowDerivation, type RawFlowFact } from './record-flow.ts';
import { workbookAppealGradeType } from './workbook-appeal-grade.ts';
import { flowFact } from '../test/evidence.ts';

const u = (tail: string) => `01ARZ3NDEKTSV4RRFFQ69G5F${tail}`;
const [MAT, PAPER, QUESTION, C1, C2, EDGE_DERIVED, EDGE_CHAPTER, ATTEMPT, CORRECTION, ASSERTION, TURN, SESSION, NOTE, APPEAL] =
  ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'B1', 'B2', 'B3', 'B4', 'B5'].map(u) as [
    string, string, string, string, string, string, string, string, string, string, string, string, string, string,
  ];

const indexFixture: RawFlowFact[] = [
  flowFact(MAT, 'activity.textMaterial', '1', { title: '月考原件' }),
  flowFact(PAPER, 'activity.workbookPaper', '2', {
    title: '月考卷', materialId: MAT,
    questions: [{ id: 'i1', prompt: '求速度', sourceQuestionRef: { id: QUESTION, rev: 3 }, conceptIds: [C1, C2] }],
  }),
  flowFact(QUESTION, 'content.asset', '2', { kind: 'question', title: '源题' }),
  flowFact(C1, 'content.asset', '2', { kind: 'concept', title: '动量' }),
  flowFact(C2, 'content.asset', '2', { kind: 'concept', title: '能量' }),
  flowFact(EDGE_DERIVED, 'content.knowledgeEdge', '3', {
    kind: 'derived_from', scope: '冷启动·初始画像',
    from: { kind: 'concept', sourceUse: { id: C1 } }, to: { kind: 'question', sourceUse: { id: QUESTION } },
  }),
  flowFact(EDGE_CHAPTER, 'content.knowledgeEdge', '3', {
    kind: 'maps_to_chapter',
    from: { kind: 'textbook', sourceUse: { id: MAT } }, to: { kind: 'concept', sourceUse: { id: C2 } },
  }),
  flowFact(ATTEMPT, 'activity.workbookAttempt', '4', {
    paperId: PAPER, submittedAt: '2026-11-30T10:00:00Z',
    feedback: [{ questionId: 'i1', result: 'incorrect', errorStage: 'modeling' }],
  }, 'learner', 2),
  flowFact(CORRECTION, 'activity.workbookCorrection', '5', { attempt: { id: ATTEMPT }, paperId: PAPER }),
  flowFact(ASSERTION, 'companion.memoryAssertion', '6', {
    text: '动量守恒容易漏掉系统外力', quote_excerpt: '漏掉外力',
    links: [{ id: C1 }],
    evidence: [{ id: ATTEMPT, rev: 2, itemId: 'i1', direction: 'support' }],
    evidence_refs: [{ id: QUESTION, rev: 1, excerpt: '源题片段' }],
    sourceRef: { id: MAT, rev: 1 },
    belief: { turn: TURN, objectBasis: [{ id: C2, rev: 1 }] },
  }, 'companion'),
  flowFact(TURN, 'activity.studyTurn', '7', {
    sessionId: SESSION, answer: '为什么外力重要？', attachment: { id: C1 }, currentObject: { id: QUESTION },
  }, 'learner'),
  flowFact(NOTE, 'activity.organizerNote', '8', {
    title: '复盘笔记', links: [QUESTION, { id: C2 }], basis: [{ id: C1, rev: 4, excerpt: '依据片段' }],
  }, 'learner'),
  flowFact(APPEAL, workbookAppealGradeType, '9', {
    paperId: PAPER, attemptId: ATTEMPT, itemId: 'i1', attemptRev: 2,
    verdict: 'partial', resolvedAt: '2026-11-30T12:00:00.000Z', score: { earned: 6, maximum: 10 },
    basis: {
      version: 1, learner: u('K1'), purpose: 'storage', gatherTick: '1',
      inputs: [{ kind: 'fact', id: ATTEMPT, rev: 2, accessEpoch: '1', mode: 'following' }],
    },
  }, 'learner'),
];

const indexDerivations: RawFlowDerivation[] = [
  {
    id: 'd-fb', slotType: 'activity.teachingFeedback', slotKey: TURN,
    value: { message: '先画受力图再分解', evidenceIds: [QUESTION], writes: [{ id: NOTE }] },
  },
  {
    id: 'd-rubric', slotType: 'activity.workbookRubricAssessment', slotKey: `${ATTEMPT}:i1`,
    value: { attemptId: ATTEMPT, questionId: 'i1', verdict: 'incorrect', errorStage: 'modeling', score: { earned: 2, maximum: 10 } },
  },
  {
    id: 'd-mastery', slotType: 'predict.forecast', slotKey: C1, effectiveTick: '20',
    value: {
      kind: 'value',
      value: {
        method: { id: 'cognition', version: '6.1' },
        input: { target: { dimensions: { kcId: C1 } } },
        estimate: { kind: 'probabilistic', probability: 0.9, controlState: { n_indep: 3, cramming_risk: false } },
      },
    },
  },
  { id: 'd-skip', slotType: 'activity.teachingFeedback', slotKey: u('B9'), value: { kind: 'unknown', reason: '缺证据' } },
];

const targets = (map: ReadonlyMap<string, readonly { readonly targetId: string }[]>, id: string) =>
  (map.get(id) ?? []).map(entry => entry.targetId).sort();

describe('record-flow snapshot index characterization (MAN-167)', () => {
  it('omits private ranks and excludes the full care-pause session from references and provenance', () => {
    const turn = (id: string, sessionId: string) => flowFact(id, 'activity.studyTurn', '1', {
      sessionId, currentObject: { id: 'concept' },
    });
    const snapshot = indexRecordFlowSnapshot([
      turn('paused', 'private'), turn('sibling', 'private'), turn('other', 'public'),
    ], [
      { id: 'fb1', slotKey: 'paused', slotType: 'activity.teachingFeedback', value: { carePause: true } },
      { id: 'fb2', slotKey: 'sibling', slotType: 'activity.teachingFeedback', value: { writes: [{ id: 'note' }] } },
    ]);
    expect(snapshot).not.toHaveProperty('rankedMastery');
    expect(snapshot.turnsByRef.get('concept')?.map(turn => turn.id)).toEqual(['other']);
    expect(snapshot.upstreamById.has('note')).toBe(false);
  });

  const snap = indexRecordFlowSnapshot(indexFixture, indexDerivations);

  it('indexes fact ownership, paper/question/material lookups and onboarding tags', () => {
    expect([...snap.factsById.keys()]).toHaveLength(13);
    expect(snap.paperIdsByMaterial.get(MAT)).toEqual([PAPER]);
    expect(snap.paperIdsByQuestion.get(QUESTION)).toEqual([PAPER]);
    expect([...snap.onboardingTaggedIds].sort()).toEqual([C1, QUESTION].sort());
    for (const key of [ATTEMPT, PAPER, MAT, QUESTION, C1, C2]) expect(snap.attemptsByFact.get(key)?.map(f => f.id)).toEqual([ATTEMPT]);
  });

  it('indexes bidirectional neighbors for edges, paper, attempt, references and basis', () => {
    expect(targets(snap.neighborsById, PAPER)).toEqual([ATTEMPT, C1, C2, MAT, QUESTION].sort());
    expect(targets(snap.neighborsById, QUESTION)).toEqual([C1, NOTE, PAPER].sort());
    expect(targets(snap.neighborsById, ATTEMPT)).toEqual([PAPER]);
    expect(targets(snap.neighborsById, NOTE)).toEqual([C1, C2, QUESTION].sort());
    expect(targets(snap.neighborsById, MAT)).toEqual([C2, PAPER].sort());
  });

  it('indexes upstream/downstream provenance across corrections, evidence, basis and feedback writes', () => {
    expect(targets(snap.upstreamById, PAPER)).toEqual([MAT, QUESTION].sort());
    expect(targets(snap.upstreamById, CORRECTION)).toEqual([ATTEMPT, PAPER].sort());
    expect(targets(snap.upstreamById, ASSERTION)).toEqual([ATTEMPT, C2, MAT, QUESTION, TURN].sort());
    expect(targets(snap.upstreamById, NOTE)).toEqual([C1, TURN].sort());
    expect(targets(snap.upstreamById, ATTEMPT)).toEqual([PAPER]);
    expect(targets(snap.downstreamById, MAT)).toEqual([ASSERTION, PAPER].sort());
    expect(targets(snap.downstreamById, QUESTION)).toEqual([ASSERTION, C1, PAPER].sort());
    expect(targets(snap.downstreamById, PAPER)).toEqual([ATTEMPT, CORRECTION].sort());
    expect(targets(snap.downstreamById, TURN)).toEqual([ASSERTION, NOTE].sort());
    expect(snap.upstreamById.get(CORRECTION)).toMatchObject([
      { targetId: ATTEMPT, relation: '订正原作答' }, { targetId: PAPER, relation: '对应试卷' },
    ]);
    const provenanceToQuestion = snap.upstreamById.get(PAPER)?.find(link => link.targetId === QUESTION);
    expect(provenanceToQuestion).toMatchObject({ rev: 3, relation: '源于源题' });
  });

  it('indexes assertions, turn references and feedback by referenced/written ids', () => {
    for (const key of [C1, ATTEMPT, QUESTION, MAT]) expect(snap.assertionsByRef.get(key)?.map(f => f.id)).toEqual([ASSERTION]);
    for (const key of [C1, QUESTION, NOTE]) expect(snap.turnsByRef.get(key)?.map(f => f.id)).toEqual([TURN]);
    expect(snap.feedbackByTurnId.get(TURN)).toEqual({
      turnId: TURN, message: '先画受力图再分解', referencedIds: [NOTE, QUESTION], writtenIds: [NOTE],
    });
    expect(snap.feedbackByTurnId.has(u('B9'))).toBe(false);
  });

  it('merges derivations into assessments and mastery, with appeal grades overriding rubric verdicts', () => {
    expect(snap.assessmentsByKey.get(`${ATTEMPT}:i1`)).toMatchObject({
      verdict: 'partial', assessedAt: '2026-11-30T12:00:00.000Z', hasFormalOutcomes: true, scoreText: '6/10',
    });
    expect(snap.masteryByConcept?.get(C1)).toEqual({
      level: 'solid', score: 0.9, retrievability: 0.9, evidenceCount: 3, beliefState: 'observed',
    });
    expect(projectRecordFlow(ATTEMPT, snap)?.attempts).toMatchObject([{ itemId: 'i1', verdict: 'partial', scoreText: '6/10' }]);
  });
});

describe('record-flow formal assessment index characterization (MAN-167)', () => {
  const [C1, PAPER, QUESTION, ATTEMPT, LEGACY] = ['C1', 'C2', 'C3', 'C4', 'C5'].map(u) as [string, string, string, string, string];
  const facts: RawFlowFact[] = [
    flowFact(C1, 'content.asset', '1', { kind: 'concept', title: '链式法则' }),
    flowFact(QUESTION, 'content.asset', '1', { kind: 'question', title: '复合函数求导' }),
    flowFact(PAPER, 'activity.workbookPaper', '2', {
      title: '求导卷', questions: [{ id: 'i1', prompt: 'p', sourceQuestionRef: { id: QUESTION, rev: 1 } }],
      assessmentRelease: { id: u('D1'), items: [{ itemId: 'i1', criteria: [{ criterionId: 'cr1', maximum: 2, kcLinks: [{ kcId: C1, weight: 1, role: 'target', source: 'authored' }] }] }] },
    }),
    flowFact(ATTEMPT, 'activity.workbookAttempt', '3', {
      paperId: PAPER, submittedAt: '2026-12-01T00:00:00Z', feedback: [{ questionId: 'i1', result: 'incorrect' }],
    }),
    flowFact(LEGACY, 'activity.workbookAttempt', '3', {
      submittedAt: '2026-12-01T01:00:00Z', paper: { questions: [{ id: 'i9', prompt: 'p' }] },
      feedback: [{ questionId: 'i9', result: 'incorrect' }],
    }),
  ];
  const derivations: RawFlowDerivation[] = [
    {
      id: 'd-rubric-before', slotType: 'activity.workbookRubricAssessment', slotKey: `${ATTEMPT}:i1`,
      value: { attemptId: ATTEMPT, questionId: 'i1', verdict: 'incorrect', errorStage: 'modeling', score: { earned: 0, maximum: 2 }, assessedAt: '2026-12-01T00:00:00Z' },
    },
    {
      id: 'd-formal', slotType: 'activity.workbookFormalAssessment', slotKey: ATTEMPT,
      value: { result: { submissionRef: { id: ATTEMPT }, outcomes: [{ itemId: 'i1', criterionId: 'cr1', state: 'scored', outcome: 'correct', earned: 2, maximum: 2 }] } },
    },
    {
      id: 'd-rubric-after', slotType: 'activity.workbookRubricAssessment', slotKey: `${ATTEMPT}:i1`,
      value: { attemptId: ATTEMPT, questionId: 'i1', verdict: 'incorrect', errorStage: 'execution', score: { earned: 0, maximum: 2 } },
    },
    {
      id: 'd-legacy', slotType: 'activity.workbookFormalAssessment', slotKey: LEGACY,
      value: { result: { submissionRef: { id: LEGACY }, items: [{ questionId: 'i9', result: 'incorrect', errorStage: 'execution', score: { earned: 1, maximum: 4 } }] } },
    },
    {
      id: 'd-unknown', slotType: 'activity.workbookRubricAssessment', slotKey: `${ATTEMPT}:i9`,
      value: { kind: 'failed', reason: '模型超时' },
    },
  ];

  it('keeps an incomplete item pending and credits only the positively weighted concept', () => {
    const other = u('D2');
    const paper = flowFact(PAPER, 'activity.workbookPaper', '2', {
      questions: [{ id: 'i1', conceptIds: [C1, other] }],
      assessmentRelease: { items: [{ itemId: 'i1', criteria: [
        { criterionId: 'cr1', maximum: 2, kcLinks: [{ kcId: C1, weight: 1 }, { kcId: other, weight: 0 }] },
        { criterionId: 'cr2', maximum: 1, kcLinks: [{ kcId: other, weight: 1 }] },
      ] }] },
    });
    const snap = indexRecordFlowSnapshot([
      ...facts.filter(f => f.id !== PAPER), paper, flowFact(other, 'content.asset', '1', { kind: 'concept' }),
    ], [{
      id: 'incomplete', slotType: 'activity.workbookFormalAssessment', slotKey: ATTEMPT,
      value: { result: { submissionRef: { id: ATTEMPT }, outcomes: [
        { itemId: 'i1', criterionId: 'cr1', state: 'scored', earned: 1, errorStage: 'modeling' },
      ] } },
    }]);
    expect(projectRecordFlow(ATTEMPT, snap)?.attempts).toMatchObject([{ verdict: 'pending' }]);
    expect(projectRecordFlow(C1, snap)?.attempts).toMatchObject([{ verdict: 'partial', scoreText: '1/2', errorStage: 'modeling' }]);
    expect(projectRecordFlow(other, snap)?.attempts).toEqual([]);
  });

  it('settles formal outcomes against release criteria before later rubric updates and keeps legacy items', () => {
    const snap = indexRecordFlowSnapshot(facts, derivations);
    const formal = snap.assessmentsByKey.get(`${ATTEMPT}:i1`);
    expect(formal).toMatchObject({ verdict: 'correct', scoreText: '2/2', hasFormalOutcomes: true, assessedAt: '2026-12-01T00:00:00Z' });
    expect(formal?.criteria).toMatchObject([{ criterionId: 'cr1', earned: 2, outcome: 'correct' }]);
    expect(formal?.projectedCriteria).toMatchObject([{ criterion_id: 'cr1', outcome: 'correct' }]);
    expect(snap.assessmentsByKey.get(`${LEGACY}:i9`)).toEqual({ verdict: 'incorrect', errorStage: 'execution', scoreText: '1/4' });
    expect(snap.assessmentsByKey.has(`${ATTEMPT}:i9`)).toBe(false);
    expect(projectRecordFlow(ATTEMPT, snap)?.attempts).toMatchObject([{ itemId: 'i1', verdict: 'correct', scoreText: '2/2' }]);
  });
});
