import { describe, expect, it } from 'vitest';
import {
  buildCognitionInputsFromSnap, collectSingleConceptFaultWitnesses, describeBasisFact, indexRecordFlowSnapshot,
  heldAttemptConceptIds, inferConceptKliProfile, projectAgentRecordFlow, projectRecordFlow, projectTextbookShelf,
  recordFlowAttempts, summarizeRecordFlowForList,
  type RawFlowDerivation, type RawFlowFact,
} from './views/record-flow.ts';
import { buildAuthoringBasis, type ConceptAuthoringOptions, type ConceptAuthoringQuery } from './views/authoring-basis.ts';

const buildConceptAuthoringContext = (
  query: ConceptAuthoringQuery, snap: Parameters<typeof buildAuthoringBasis>[0]['snap'], options: ConceptAuthoringOptions = {},
) => buildAuthoringBasis({ ...query, ...options, snap, heldFactIds: options.heldFactIds ?? new Set() });
import { flowEdge, flowFact } from './test/evidence.ts';

const u = (tail: string) => `01ARZ3NDEKTSV4RRFFQ69G5F${tail}`;
const [ID_CONCEPT, ID_PREREQ, ID_QUESTION, ID_PAPER, ID_ATTEMPT, ID_ASSERTION, ID_TURN, ID_SESSION, ID_ISOLATED] =
  ['AV', 'AW', 'AX', 'AY', 'AZ', 'B0', 'B1', 'B2', 'B3'].map(u) as [string, string, string, string, string, string, string, string, string];

const sampleFacts: RawFlowFact[] = [
  flowFact(
    ID_CONCEPT,
    'content.asset',
    '10',
    { kind: 'concept', title: '牛顿第二定律', subject: '物理', updatedAt: '2026-11-23T10:00:00Z' },
    'companion',
    2,
  ),
  flowFact(ID_PREREQ, 'content.asset', '9', { kind: 'concept', title: '受力分析', subject: '物理' }, 'learner'),
  flowFact(ID_QUESTION, 'content.asset', '11', { kind: 'question', title: '斜面受力加速度', subject: '物理' }, 'learner'),
  flowEdge(u('B4'), '12', 'prereq_of', 'concept', ID_PREREQ, 'concept', ID_CONCEPT, 'companion'),
  flowEdge(u('B5'), '13', 'targets_concept', 'question', ID_QUESTION, 'concept', ID_CONCEPT, 'companion'),
  flowFact(
    ID_PAPER,
    'activity.workbookPaper',
    '14',
    {
      title: '力学摸底卷',
      materialId: null,
      savedAt: '2026-11-23T11:00:00Z',
      questions: [{ id: 'q1', prompt: '求加速度', sourceQuestionRef: { id: ID_QUESTION, rev: 1 } }],
    },
    'learner',
  ),
  flowFact(
    ID_ATTEMPT,
    'activity.workbookAttempt',
    '15',
    { paperId: ID_PAPER, submittedAt: '2026-11-23T11:30:00Z', feedback: [{ questionId: 'q1', result: 'incorrect' }] },
    'learner',
  ),
  flowFact(
    ID_ASSERTION,
    'companion.memoryAssertion',
    '16',
    {
      text: '斜面受力分解时容易漏掉正压力方向',
      scope: { subject: '物理' },
      links: [{ kind: 'concept', id: ID_CONCEPT }],
      evidence: [{ id: ID_ATTEMPT, rev: 1, itemId: 'q1', direction: 'support' }],
    },
    'companion',
  ),
  flowFact(
    ID_TURN,
    'activity.studyTurn',
    '17',
    { sessionId: ID_SESSION, answer: '这道斜面题摩擦力方向怎么判断？', attachment: { id: ID_CONCEPT, title: '牛顿第二定律' } },
    'learner',
  ),
  flowFact(ID_ISOLATED, 'activity.organizerNote', '18', { title: '零证据随手记', tags: ['计划'] }, 'learner'),
];

it('MAN-342 旧作答按生效判分（含评分标准和申诉改判）排除概念，保留已判对和未作答概念', () => {
  const appealId = '01J00000000000000000000999';
  const rubricPass = '01J00000000000000000000888';
  const appealPass = '01J00000000000000000000777';
  const pendingStill = '01J00000000000000000000666';
  const held = {
    id: ID_ATTEMPT,
    data: {
      paperId: ID_PAPER,
      paper: {
        questions: [
          { id: 'q2', conceptIds: [ID_PREREQ] },
          { id: 'q3', conceptIds: [ID_ISOLATED] },
          { id: 'q4', conceptIds: [rubricPass] },
          { id: 'q5', conceptIds: [appealPass] },
          { id: 'q6', conceptIds: [pendingStill] },
        ],
      },
      feedback: [
        { questionId: 'q1', result: 'incorrect' },
        { questionId: 'q2', result: 'correct' },
        { questionId: 'q3', result: 'unanswered' },
        { questionId: 'q4', result: 'pending' },
        { questionId: 'q5', result: 'incorrect' },
        { questionId: 'q6', result: 'pending' },
      ],
    },
  };
  const attemptFact = flowFact(ID_ATTEMPT, 'activity.workbookAttempt', '19', held.data, 'learner');
  const appealFact = flowFact(appealId, 'learner.workbookAppealGrade', '20', {
    paperId: ID_PAPER, attemptId: ID_ATTEMPT, attemptRev: 1, itemId: 'q5', verdict: 'correct',
    resolvedAt: '2026-12-01T10:00:00.000Z',
    basis: {
      version: 1, learner: '01J00000000000000000000001', purpose: 'storage', gatherTick: '20',
      inputs: [{ kind: 'fact', id: ID_ATTEMPT, rev: 1, mode: 'following', accessEpoch: '0' }],
    },
  }, 'learner');
  const rubricDeriv: RawFlowDerivation = {
    id: 'd-rubric-pass', slotType: 'activity.workbookRubricAssessment', slotKey: `${ID_ATTEMPT}:q4`,
    value: { attemptId: ID_ATTEMPT, paperId: ID_PAPER, questionId: 'q4', verdict: 'correct' },
  };
  const snap = indexRecordFlowSnapshot([...sampleFacts.filter(f => f.id !== ID_ATTEMPT), attemptFact, appealFact], [rubricDeriv]);
  expect([...heldAttemptConceptIds(held, snap)]).toEqual([ID_CONCEPT, pendingStill]);
});

const sampleDerivations: RawFlowDerivation[] = [
  {
    id: 'd1',
    slotType: 'activity.workbookRubricAssessment',
    slotKey: `${ID_ATTEMPT}:q1`,
    value: {
      attemptId: ID_ATTEMPT,
      paperId: ID_PAPER,
      questionId: 'q1',
      verdict: 'incorrect',
      errorStage: 'modeling',
      score: { earned: 2, maximum: 10 },
    },
  },
  {
    id: 'd2',
    slotType: 'activity.teachingFeedback',
    slotKey: ID_TURN,
    value: { message: '先建立沿斜面与垂直斜面的正交坐标系，再逐一画重力、支持力与摩擦力。', evidenceIds: [ID_CONCEPT] },
  },
  {
    id: 'd3',
    slotType: 'predict.forecast',
    slotKey: `${ID_PAPER}:q1`,
    effectiveTick: '20',
    value: { target: { paper: { id: ID_PAPER }, itemId: 'q1', dimensions: { kcId: ID_CONCEPT } }, prediction: { probability: 0.92 } },
  },
];

describe('modules/learner/record-flow (Track FLOW-1)', () => {
  it('教材和书签只归集最近作答，不读取讨论、误解、出处、派生和掌握度', () => {
    const snap = indexRecordFlowSnapshot(sampleFacts, sampleDerivations);
    const expected = [...snap.factsById.keys()].map(id => [id, projectRecordFlow(id, snap)?.attempts ?? []] as const);
    const narrow = new Proxy(snap, {
      get(target, key, receiver) {
        if (['assertionsByRef', 'turnsByRef', 'upstreamById', 'downstreamById', 'masteryByConcept'].includes(String(key)))
          throw new Error('多余的索引读取 ' + String(key));
        return Reflect.get(target, key, receiver);
      },
    });
    for (const [id, attempts] of expected) expect(recordFlowAttempts(id, narrow)).toEqual(attempts);
    expect(recordFlowAttempts('missing', narrow)).toEqual([]);
  });

  it('preserves misconceptions, attempts, discussions, graph neighbors, and next actions across facts', () => {
    const snap = indexRecordFlowSnapshot(sampleFacts, sampleDerivations);
    const flow = projectRecordFlow(ID_CONCEPT, snap)!;
    expect(flow.identity).toMatchObject({ id: ID_CONCEPT, rev: 2, kind: 'concept', title: '牛顿第二定律', subject: '物理', author: 'companion' });
    expect(flow.mastery).toEqual({ level: 'unknown', score: null, retrievability: null, evidenceCount: 0 });
    expect(flow.misconceptions).toMatchObject([
      {
        id: ID_ASSERTION,
        errorStage: 'modeling',
        status: 'active',
        supportCount: 1,
        contradictCount: 0,
        evidenceHref: `/papers/${ID_PAPER}?attempt=${ID_ATTEMPT}#q1`,
      },
    ]);
    expect(flow.attempts).toMatchObject([
      {
        paperId: ID_PAPER,
        paperTitle: '力学摸底卷',
        attemptId: ID_ATTEMPT,
        itemId: 'q1',
        verdict: 'incorrect',
        errorStage: 'modeling',
        scoreText: '2/10',
        href: `/papers/${ID_PAPER}?attempt=${ID_ATTEMPT}#q1`,
      },
    ]);
    expect(flow.discussions).toMatchObject([{ sessionId: ID_SESSION, turnId: ID_TURN, href: `/companion?session=${ID_SESSION}` }]);
    expect(flow.graphNeighbors.map(n => `${n.direction}:${n.relation}:${n.title}`).sort()).toEqual([
      'in:prereq_of:受力分析',
      'in:targets_concept:斜面受力加速度',
    ]);
    expect(flow.nextActions.map(a => a.kind)).toEqual(['review_mistake', 'practice', 'ask_companion', 'open_graph']);
    expect(flow.nextActions.find(a => a.kind === 'open_graph')?.href).toBe(`/materials?tab=graph&focus=${ID_CONCEPT}`);
    expect(flow.nextActions.find(a => a.kind === 'ask_companion')?.href).toBe(`/companion?about=${ID_CONCEPT}`);
    expect(projectRecordFlow(ID_ATTEMPT, snap)?.nextActions.find(a => a.kind === 'ask_companion')?.href).toBe(
      `/companion?record=attempt&id=${ID_ATTEMPT}&rev=1`,
    );
    expect(projectRecordFlow(ID_ISOLATED, snap)?.nextActions.find(a => a.kind === 'ask_companion')?.href).toBe(
      `/companion?record=page&id=${ID_ISOLATED}&rev=1`,
    );
  });

  it('keeps mastery unknown even with a high forecast and no graded evidence', () => {
    const snap = indexRecordFlowSnapshot(sampleFacts, [...sampleDerivations, {
      id: 'old-high', slotType: 'predict.forecast', slotKey: ID_ISOLATED, value: { conceptId: ID_ISOLATED, probability: 0.95 },
    }]);
    expect(projectRecordFlow(ID_ISOLATED, snap)).toMatchObject({
      mastery: { level: 'unknown', score: null, retrievability: null, evidenceCount: 0 },
      misconceptions: [],
      attempts: [],
    });
    const summaries = summarizeRecordFlowForList([ID_CONCEPT, ID_ISOLATED], snap);
    expect(summaries[ID_CONCEPT]).toEqual({
      errorStageCount: 1,
      attemptCount: 1,
      discussionCount: 1,
      neighborCount: 2,
      conceptTags: ['受力分析', '物理'],
    });
    expect(summaries[ID_ISOLATED]).toEqual({
      errorStageCount: 0,
      attemptCount: 0,
      discussionCount: 0,
      neighborCount: 0,
      conceptTags: ['计划'],
    });
  });

  it('outputs full witnessFactIds on projectAgentRecordFlow and never leaks excluded/unauthorized facts', () => {
    const fullFlow = projectAgentRecordFlow(ID_CONCEPT, indexRecordFlowSnapshot(sampleFacts, sampleDerivations));
    expect(fullFlow?.witnessFactIds).toEqual(
      expect.arrayContaining([ID_CONCEPT, ID_PREREQ, ID_QUESTION, ID_PAPER, ID_ATTEMPT, ID_ASSERTION, ID_TURN, u('B4'), u('B5')]),
    );
    const filteredFlow = projectAgentRecordFlow(
      ID_CONCEPT,
      indexRecordFlowSnapshot(
        sampleFacts.filter(f => f.id !== ID_ASSERTION && f.id !== ID_PREREQ),
        sampleDerivations,
      ),
    );
    expect(filteredFlow?.misconceptions).toMatchObject([
      { id: `error:${ID_ATTEMPT}:q1`, errorStage: 'modeling', summary: '做「力学摸底卷」第 1 题时，你在概念与建模这一步卡住了。' },
    ]);
    expect(filteredFlow?.graphNeighbors.some(n => n.id === ID_PREREQ)).toBe(false);
    expect(filteredFlow?.witnessFactIds).not.toContain(ID_ASSERTION);
    expect(filteredFlow?.witnessFactIds).not.toContain(ID_PREREQ);
  });

  it.each([
    [['q3', 'opaque', 'q1'], '第 3 题'],
    [['opaque'], ''],
  ] as const)('MAN-314 用作答时的题序回顾错题，找不到题序时隐藏内部编号 %j', (ids, position) => {
    const facts = sampleFacts.filter(f => f.id !== ID_ASSERTION && f.id !== ID_ATTEMPT);
    facts.push(flowFact(ID_ATTEMPT, 'activity.workbookAttempt', '15', {
      paperId: ID_PAPER, paper: { questions: ids.map(id => ({ id, sourceQuestionRef: { id: ID_QUESTION, rev: 1 } })) },
      feedback: [{ questionId: 'q1', result: 'incorrect' }],
    }, 'learner'));
    const snap = indexRecordFlowSnapshot(facts, sampleDerivations);
    const summary = `做「力学摸底卷」${position}时，你在概念与建模这一步卡住了。`;
    expect(projectRecordFlow(ID_PAPER, snap)?.misconceptions).toMatchObject([{
      summary, evidenceHref: `/papers/${ID_PAPER}?attempt=${ID_ATTEMPT}#q1`,
    }]);
    expect(buildConceptAuthoringContext({ attemptId: ID_ATTEMPT }, snap).mistakes).toMatchObject([{ summary, itemId: 'q1' }]);
  });

  it('traces 1-2 hop upstream provenance, downstream derived assets, onboarding honesty, originLabel & witnessFactIds', () => {
    const [ID_MATERIAL, ID_DISCIPLINE, ID_ONBOARD_CONCEPT, ID_PAPER2, ID_ATTEMPT2, ID_EXTERNAL, ID_NOTE] =
      ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'].map(u) as [string, string, string, string, string, string, string];
    const snap = indexRecordFlowSnapshot(
      [
        flowFact(ID_MATERIAL, 'activity.textMaterial', '1', { title: '高二物理月考原件' }, 'learner'),
        flowFact(
          ID_DISCIPLINE,
          'content.asset',
          '2',
          { kind: 'discipline', title: '高中物理', discipline_context: { learningScope: '力学与电磁学' } },
          'companion',
        ),
        flowFact(
          ID_ONBOARD_CONCEPT,
          'content.asset',
          '3',
          { kind: 'concept', title: '动量守恒', basis: [{ id: ID_DISCIPLINE, rev: 1, type: 'content.asset' }] },
          'companion',
        ),
        flowFact(
          ID_PAPER2,
          'activity.workbookPaper',
          '4',
          { title: '月考真题卷', materialId: ID_MATERIAL, questions: [{ id: 'q1', prompt: '求速度' }] },
          'learner',
        ),
        flowFact(
          ID_ATTEMPT2,
          'activity.workbookAttempt',
          '5',
          { paperId: ID_PAPER2, submittedAt: '2026-11-24T01:00:00Z', feedback: [{ questionId: 'q1', result: 'correct' }] },
          'learner',
        ),
        flowFact(ID_EXTERNAL, 'capture.source', '6', { kind: 'external', connectorId: 'ext-notes', title: '外部错题本' }, 'learner'),
        flowFact(
          ID_NOTE,
          'activity.organizerNote',
          '7',
          { title: '外部摘录笔记', basis: [{ id: ID_EXTERNAL, rev: 1, type: 'capture.source' }] },
          'learner',
        ),
      ],
      [],
    );
    expect(projectRecordFlow(ID_ATTEMPT2, snap)!.provenance.map(p => [p.id, p.relation, p.originBadge, p.href])).toEqual([
      [ID_PAPER2, '对应试卷', '试卷', `/papers/${ID_PAPER2}`],
      [ID_MATERIAL, '来自原件', '原件', `/materials/saved/${ID_MATERIAL}`],
    ]);
    expect(projectRecordFlow(ID_MATERIAL, snap)!.derived).toMatchObject([
      { id: ID_PAPER2, relation: '派生试卷', originBadge: '试卷', href: `/papers/${ID_PAPER2}` },
    ]);
    const onboardAgent = projectAgentRecordFlow(ID_ONBOARD_CONCEPT, snap)!;
    expect(onboardAgent.provenance.map(p => [p.id, p.originBadge, p.href])).toEqual([
      [ID_DISCIPLINE, '学科', `/materials/records/${ID_DISCIPLINE}`],
      ['onboarding', '冷启动', '/onboarding'],
    ]);
    expect(onboardAgent.witnessFactIds).toContain(ID_DISCIPLINE);
    expect(onboardAgent.witnessFactIds).not.toContain('onboarding');
    const summaries = summarizeRecordFlowForList([ID_PAPER2, ID_ONBOARD_CONCEPT, ID_NOTE], snap);
    expect([summaries[ID_PAPER2]?.originLabel, summaries[ID_ONBOARD_CONCEPT]?.originLabel, summaries[ID_NOTE]?.originLabel]).toEqual([
      '来自原件：高二物理月考原件',
      '所属学科：高中物理',
      '来自外部来源：外部错题本',
    ]);
  });

  it('describes workspaceBasis fact titles (clipped <= 48 chars) and semantic kinds', () => {
    const longText = '经常在复合函数求导时漏乘内层导数，需要反复练习'.repeat(3);
    for (const [type, data, expected] of [
      ['content.asset', { kind: 'concept', canonicalName: '链式法则' }, { title: '链式法则', kind: 'concept' }],
      ['content.asset', { kind: 'discipline', title: '高等数学' }, { title: '高等数学', kind: 'discipline' }],
      ['activity.workbookPaper', { title: '高二物理月考真题卷' }, { title: '高二物理月考真题卷', kind: 'paper' }],
      ['activity.textMaterial', { title: '导数讲义 PDF' }, { title: '导数讲义 PDF', kind: 'material' }],
      ['companion.memoryAssertion', { text: longText }, { title: `${longText.slice(0, 47)}…`, kind: 'misconception' }],
      ['unknown.type', {}, {}],
    ] as const) expect(describeBasisFact(type, data)).toEqual(expected);
  });

  it('excludes D10 carePause crisis turns from record discussions, provenance, and direct projection', () => {
    const ID_CRISIS = u('D1');
    const snap = indexRecordFlowSnapshot(
      [
        ...sampleFacts,
        flowFact(
          ID_CRISIS,
          'activity.studyTurn',
          '99',
          { sessionId: ID_CRISIS, answer: '绝不外泄的危机原话', currentObject: { kind: 'concept', id: ID_CONCEPT } },
          'learner',
        ),
      ],
      [
        ...sampleDerivations,
        {
          id: 'd-crisis',
          slotType: 'activity.teachingFeedback',
          slotKey: ID_CRISIS,
          value: { message: '危机转介卡片', carePause: { active: true, scope: 'nudges_and_paid_background' } },
        },
      ],
    );
    expect(projectRecordFlow(ID_CRISIS, snap)).toBeNull();
    expect(projectRecordFlow(ID_CONCEPT, snap)!.discussions.map(d => d.turnId)).toEqual([ID_TURN]);
    expect(projectAgentRecordFlow(ID_CONCEPT, snap)?.witnessFactIds).not.toContain(ID_CRISIS);
    const authoring = buildConceptAuthoringContext({ conceptId: ID_CONCEPT }, snap);
    expect([...authoring.stickingPoints, ...authoring.sourceSnippets].map(i => i.id)).not.toContain(ID_CRISIS);
    expect(authoring.witnessFactIds).not.toContain(ID_CRISIS);
  });

  it('counts unique direct and concept exercises and falls back to the first concept subject in graph order', () => {
    const page = flowFact('page', 'content.textbookPage', '1', { title: '向量' });
    const facts = [
      flowFact('context', 'content.asset', '1', { kind: 'concept', title: '方向', scope: { subject: '几何' } }),
      flowFact('linked', 'content.asset', '1', { kind: 'concept', title: '分解', subject: '代数' }),
      flowFact('method', 'content.asset', '1', { kind: 'method', title: '正交分解' }),
      ...['direct', 'context-only', 'linked-only', 'method-only'].map(id =>
        flowFact(id, 'content.asset', '1', { kind: 'question', title: id })),
      flowEdge('e1', '2', 'related_to', 'concept', 'context', 'chapter', page.id),
      flowEdge('e2', '2', 'maps_to_chapter', 'concept', 'linked', 'chapter', page.id),
      flowEdge('e3', '2', 'explains', 'concept', 'linked', 'chapter', page.id),
      flowEdge('e4', '2', 'explains', 'method', 'method', 'chapter', page.id),
      flowEdge('e5', '2', 'related_to', 'question', 'direct', 'chapter', page.id),
      flowEdge('e6', '2', 'targets_concept', 'question', 'direct', 'concept', 'linked'),
      flowEdge('e7', '2', 'targets_concept', 'question', 'context-only', 'concept', 'context'),
      flowEdge('e8', '2', 'targets_concept', 'question', 'linked-only', 'concept', 'linked'),
      flowEdge('e9', '2', 'targets_concept', 'question', 'method-only', 'method', 'method'),
      flowEdge('e10', '2', 'targets_concept', 'question', 'unavailable', 'concept', 'linked'),
    ];
    const snap = indexRecordFlowSnapshot([page, ...facts], []);
    const shelf = projectTextbookShelf(snap, page.id);
    expect(shelf).toMatchObject({ subject: '几何', exerciseCount: 3 });
    expect(shelf.graphNeighbors.map(n => [n.id, n.relation])).toEqual([
      ['context', 'related_to'], ['linked', 'maps_to_chapter'], ['linked', 'explains'],
      ['method', 'explains'], ['direct', 'related_to'],
    ]);

    const withSubject = { ...page, data: { title: '向量', discipline: '物理' } };
    const ownSubject = projectTextbookShelf(indexRecordFlowSnapshot([withSubject, ...facts], []), page.id);
    expect(ownSubject).toMatchObject({ subject: '物理', exerciseCount: 3 });
  });

  it('MAN-307 书架保留排在普通邻居预算之后的教材概念边', () => {
    const page = flowFact('page', 'content.textbookPage', '1', { title: '向量' });
    const snap = indexRecordFlowSnapshot([
      page, flowFact('linked', 'content.asset', '1', { kind: 'concept', title: '分解' }),
      ...Array.from({ length: 24 }, (_, i) => [
        flowFact(`q${i}`, 'content.asset', '1', { kind: 'question', title: `练习 ${i}` }),
        flowEdge(`e${i}`, '2', 'related_to', 'question', `q${i}`, 'chapter', page.id),
      ]).flat(),
      flowEdge('link', '2', 'explains', 'chapter', page.id, 'concept', 'linked'),
    ], []);
    expect(projectTextbookShelf(snap, page.id).graphNeighbors.at(-1)).toMatchObject({ id: 'linked', relation: 'explains' });
  });

  it('excludes crisis turns and duplicate edges before taking the first 24 neighbors', () => {
    const page = flowFact('page', 'content.textbookPage', '1', { title: '向量' });
    const turn = flowFact('turn', 'activity.studyTurn', '1', { sessionId: 'session' });
    const questions = Array.from({ length: 25 }, (_, i) =>
      flowFact(`q${i}`, 'content.asset', '1', { kind: 'question', title: `练习 ${i}` }));
    const snap = indexRecordFlowSnapshot([
      page, turn, ...questions,
      flowEdge('crisis', '2', 'related_to', 'discussion', turn.id, 'chapter', page.id),
      flowEdge('duplicate', '2', 'related_to', 'question', 'q0', 'chapter', page.id),
      ...questions.map(q => flowEdge(`e-${q.id}`, '2', 'related_to', 'question', q.id, 'chapter', page.id)),
    ], [{
      id: 'care', slotType: 'activity.teachingFeedback', slotKey: turn.id,
      value: { message: '危机转介卡片', carePause: { active: true, scope: 'nudges_and_paid_background' } },
    }]);
    const shelf = projectTextbookShelf(snap, page.id);
    expect(shelf.exerciseCount).toBe(24);
    expect(shelf.graphNeighbors.map(n => n.id)).toEqual(questions.slice(0, 24).map(q => q.id));
    expect(projectRecordFlow(page.id, snap)?.graphNeighbors).toEqual(shelf.graphNeighbors);
    expect(projectTextbookShelf(snap, turn.id)).toEqual({ graphNeighbors: [], exerciseCount: 0 });
    expect(projectTextbookShelf(snap, 'missing')).toEqual({ graphNeighbors: [], exerciseCount: 0 });
  });

  it('MAN-307 资料密集的十二个概念不会被记录流邻居挤出教材依据预算', () => {
    const conceptIds = Array.from({ length: 12 }, (_, index) => `c${index}`);
    const facts = conceptIds.flatMap(id => [
      flowFact(id, 'content.asset', '1', { kind: 'concept', title: id, subject: '物理' }),
      ...Array.from({ length: 12 }, (_, i) => [
        flowFact(`${id}-q${i}`, 'content.asset', '1', { kind: 'question', title: '练习', prompt: `练习 ${id} ${i}` }),
        flowEdge(`${id}-e${i}`, '2', 'targets_concept', 'question', `${id}-q${i}`, 'concept', id),
      ]).flat(),
    ]);
    const context = buildConceptAuthoringContext({ conceptIds, mode: 'cheatsheet' }, indexRecordFlowSnapshot(facts, []));
    expect(context.conceptIds).toEqual(conceptIds);
    expect(context.witnessFactIds).toEqual(expect.arrayContaining([...conceptIds, ...context.sourceSnippets.map(item => item.id)]));
    expect(context.witnessFactIds.length + 12).toBeLessThanOrEqual(128);
  });

  it('builds bounded Chinese authoring context from an attempt and rejects missing sources', () => {
    const snap = indexRecordFlowSnapshot(sampleFacts, sampleDerivations);
    const context = buildConceptAuthoringContext({ attemptId: ID_ATTEMPT }, snap);
    expect(context).toMatchObject({
      mode: 'mistake_variant',
      hasSufficientBasis: true,
      concept: { id: ID_CONCEPT },
      mastery: { forgettingTrend: 'unknown' },
      sourceQuestion: { id: ID_QUESTION, prompt: '求加速度', attemptId: ID_ATTEMPT, errorStageLabel: '概念与建模' },
      mistakes: [{ questionPrompt: '求加速度', errorStageLabel: '概念与建模' }],
      existingQuestionPrompts: ['求加速度'],
    });
    expect(context.witnessFactIds).toEqual(expect.arrayContaining([ID_CONCEPT, ID_QUESTION, ID_PAPER, ID_ATTEMPT]));
    expect(context.witnessFactIds).not.toContain('onboarding');
    expect(buildConceptAuthoringContext({ attemptId: 'missing' }, snap)).toMatchObject({
      hasSufficientBasis: false,
      emptyReason: 'source_question_not_found',
    });
  });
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

it('错题变式上下文按源题精确命中对应题项并从 blocks 提取答案解析', () => {
  const snap = indexRecordFlowSnapshot(
    [
      flowFact('qs', 'content.asset', '1', {
        kind: 'question',
        title: '目标题',
        promptBlockId: 'p',
        blocks: [
          { id: 'p', body: { text: '题干' } },
          { id: 'ans', body: { text: '参考答案：42\n解析：先拆分条件' } },
        ],
      }),
      flowFact('qo', 'content.asset', '1', { kind: 'question', title: '其它题' }),
      flowFact('p2', 'activity.workbookPaper', '2', {
        title: '多题卷',
        questions: [
          { id: 'i1', prompt: '其它', sourceQuestionRef: { id: 'qo', rev: 1 } },
          { id: 'i2', prompt: '目标', sourceQuestionRef: { id: 'qs', rev: 1 } },
        ],
      }),
      flowFact('ax', 'activity.workbookAttempt', '3', {
        paperId: 'p2',
        submittedAt: '2026-11-20T10:00:00+08:00',
        feedback: [
          { questionId: 'i1', result: 'incorrect' },
          { questionId: 'i2', result: 'incorrect' },
        ],
      }),
    ],
    [],
  );
  const ctx = buildConceptAuthoringContext({ attemptId: 'ax', sourceQuestionId: 'qs' }, snap);
  expect([ctx.sourceQuestion?.itemId, ctx.sourceQuestion?.answer, ctx.sourceQuestion?.explanation, ctx.sourceQuestion?.verdict]).toEqual([
    'i2',
    '42',
    '先拆分条件',
    'incorrect',
  ]);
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

describe('MAN-50 cognition@6.1 mastery projection & unified graph/KLI/exam inputs', () => {
  it('projects observed mastery, cramming cap, prior_belief, and honest unknown from cognition@6.1 slots', () => {
    const [cSolid, cCram, cFragile, cPrior, cEmpty] = ['C1', 'C2', 'C3', 'C4', 'C5'].map(u) as [
      string, string, string, string, string,
    ];
    const facts: RawFlowFact[] = [
      flowFact(cSolid, 'content.asset', '1', { kind: 'concept', title: '二次函数顶点' }),
      flowFact(cCram, 'content.asset', '1', { kind: 'concept', title: '短期突击概念' }),
      flowFact(cFragile, 'content.asset', '1', { kind: 'concept', title: '薄弱概念' }),
      flowFact(cPrior, 'content.asset', '1', { kind: 'concept', title: '先验传导概念' }),
      flowFact(cEmpty, 'content.asset', '1', { kind: 'concept', title: '无证据概念' }),
    ];
    const derivs: RawFlowDerivation[] = [
      {
        id: 'd-fc-solid', slotType: 'predict.forecast', slotKey: cSolid, effectiveTick: '50',
        value: {
          kind: 'value',
          value: {
            method: { id: 'cognition', version: '6.1' },
            input: { target: { dimensions: { kcId: cSolid } } },
            estimate: {
              kind: 'probabilistic', probability: 0.86, masteryProb: 0.91, stabilityDays: 14.5,
              controlState: { n_indep: 4, cramming_risk: false, s_long: 14.5 },
            },
          },
        },
      },
      {
        id: 'd-cog-raw', slotType: 'learner.cognition', slotKey: 'global', effectiveTick: '51',
        value: {
          kind: 'value',
          value: {
            method_version: 'cognition@6.1',
            beliefs_v2: [
              {
                kc_id: cCram, state: 'observed', probability: 0.88, r_now: 0.84, stability_days: 1.2,
                control_state: { n_indep: 3, max_interval_days: 0.2, s_long: 1.2, cramming_risk: true },
              },
              {
                kc_id: cFragile, state: 'observed', probability: 0.42, r_now: 0.38, stability_days: 0.9,
                control_state: { n_indep: 2, cramming_risk: false, s_long: 0.9 },
              },
              {
                kc_id: cPrior, state: 'prior_belief', prior_reason: 'fire', probability: 0.67, interval: [0.45, 0.85],
                control_state: { cramming_risk: true },
              },
              { kc_id: cEmpty, state: 'unknown', control_state: { cramming_risk: true } },
            ],
          },
        },
      },
    ];
    const snap = indexRecordFlowSnapshot(facts, derivs);
    expect(projectRecordFlow(cSolid, snap)!.mastery).toEqual({
      level: 'solid', score: 0.91, retrievability: 0.86, evidenceCount: 4, beliefState: 'observed', stabilityDays: 14.5,
    });
    expect(projectRecordFlow(cCram, snap)!.mastery).toMatchObject({
      level: 'developing', beliefState: 'observed', score: 0.88, crammingRisk: true,
    });
    expect(projectRecordFlow(cFragile, snap)!.mastery).not.toHaveProperty('crammingRisk');
    expect(projectRecordFlow(cFragile, snap)!.mastery).toMatchObject({ level: 'fragile', beliefState: 'observed', retrievability: 0.38 });
    expect(projectRecordFlow(cPrior, snap)!.mastery).toEqual({
      level: 'unknown', score: null, retrievability: null, evidenceCount: 0,
      beliefState: 'prior_belief', priorBelief: { priorReason: 'fire', probability: 0.67, interval: [0.45, 0.85] },
    });
    expect(projectRecordFlow(cEmpty, snap)!.mastery).toEqual({
      level: 'unknown', score: null, retrievability: null, evidenceCount: 0,
    });
    const listSummary = summarizeRecordFlowForList([cSolid, cPrior, cEmpty], snap);
    expect(listSummary[cSolid]?.masteryLevel).toBe('solid');
    expect(listSummary[cPrior]?.masteryLevel).toBeUndefined();
    expect(listSummary[cEmpty]?.masteryLevel).toBeUndefined();
  });

  it('assembles all 5 cognition graph edge kinds, discipline kli_profile, and nearest exam_horizon_days', () => {
    const [cHist, cWrite, cPrin, cMath, cSub] = ['D1', 'D2', 'D3', 'D4', 'D5'].map(u) as [
      string, string, string, string, string,
    ];
    const [e1, e2, e3, e4, e5, rPast, rNear, rFar] = ['E1', 'E2', 'E3', 'E4', 'E5', 'F1', 'F2', 'F3'].map(u) as [
      string, string, string, string, string, string, string, string,
    ];
    const facts: RawFlowFact[] = [
      flowFact(cHist, 'content.asset', '1', { kind: 'concept', title: '近代史纲要', subject: '历史' }),
      flowFact(cWrite, 'content.asset', '1', { kind: 'concept', title: '议论文写作', subject: '语文作文' }),
      flowFact(cPrin, 'content.asset', '1', { kind: 'concept', title: '边际效用原理', subject: '经济学' }),
      flowFact(cMath, 'content.asset', '1', { kind: 'concept', title: '复合函数求导', subject: '数学' }),
      flowFact(cSub, 'content.asset', '1', { kind: 'concept', title: '链式求导子步骤', kli_profile: 'procedural_fluency' }),
      flowEdge(e1, '2', 'encompasses', 'concept', cMath, 'concept', cSub),
      flowEdge(e2, '2', 'subskill_of', 'concept', cSub, 'concept', cMath),
      flowEdge(e3, '2', 'prereq_of', 'concept', cPrin, 'concept', cMath),
      flowEdge(e4, '2', 'confuses_with', 'concept', cHist, 'concept', cPrin),
      flowEdge(e5, '2', 'contrasts_with', 'concept', cWrite, 'concept', cHist),
      flowFact(rPast, 'plan.rule', '3', { kind: 'exam', date: '2026-11-01', title: '已过期考试' }),
      flowFact(rNear, 'plan.rule', '3', { kind: 'exam', date: '2026-12-15', title: '期中考试' }),
      flowFact(rFar, 'plan.rule', '3', { kind: 'exam', date: '2027-01-20', title: '期末考试' }),
    ];
    const snap = indexRecordFlowSnapshot(facts, []);
    expect(inferConceptKliProfile(snap.factsById.get(cHist), snap)).toBe('memory_discrimination');
    expect(inferConceptKliProfile(snap.factsById.get(cWrite), snap)).toBe('open_construction');
    expect(inferConceptKliProfile(snap.factsById.get(cPrin), snap)).toBe('principle_intuition');
    expect(inferConceptKliProfile(snap.factsById.get(cMath), snap)).toBe('procedural_fluency');
    const out = buildCognitionInputsFromSnap(snap, { asOfAt: '2026-12-08T00:00:00.000Z' });
    expect(out.conceptGraph.edges.map(e => e.kind).sort()).toEqual([
      'confuses_with', 'contrasts_with', 'encompasses', 'prereq_of', 'subskill_of',
    ]);
    expect(out.deadlines.map(d => d.ref)).toEqual([rNear, rFar]);
    expect(out.examHorizonDays).toBeGreaterThan(7);
    expect(out.examHorizonDays).toBeLessThan(9);
  });
});
