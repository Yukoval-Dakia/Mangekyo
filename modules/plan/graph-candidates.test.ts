import { describe, expect, it } from 'vitest';
import {
  collectGraphConceptSources, indexRecordFlowSnapshot, projectAgentRecordFlow,
  projectLearnerModelFlowSignals, projectRecordFlow, type RawFlowDerivation,
} from '../learner/views/record-flow.ts';
import { flowEdge, flowFact } from '../learner/test/evidence.ts';
import { annotateCompressionMotif, projectGraphAndBankCandidates } from './views/graph-candidates.ts';
import type { PlanRule } from './views/rules.ts';
import { planToday } from './derivers/today/schedule.ts';

const ID_CONCEPT = '01ARZ3NDEKTSV4RRFFQ69G5FAV', ID_PREREQ = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const ID_QUESTION = '01ARZ3NDEKTSV4RRFFQ69G5FAX', ID_PAPER = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const ID_ATTEMPT = '01ARZ3NDEKTSV4RRFFQ69G5FAZ', ID_ASSERTION = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const ID_TURN = '01ARZ3NDEKTSV4RRFFQ69G5FB1', ID_SESSION = '01ARZ3NDEKTSV4RRFFQ69G5FB2', ID_NEW_CONCEPT = '01ARZ3NDEKTSV4RRFFQ69G5FB3';

const facts = [
  flowFact(ID_CONCEPT, 'content.asset', '10', { kind: 'concept', title: '电磁感应定律', subject: '物理' }, 'companion', 2),
  flowFact(ID_PREREQ, 'content.asset', '9', { kind: 'concept', title: '磁通量变化', subject: '物理' }, 'learner'),
  flowFact(ID_NEW_CONCEPT, 'content.asset', '11', { kind: 'concept', title: '化学平衡移动', subject: '化学' }, 'companion'),
  flowFact(ID_QUESTION, 'content.asset', '12', { kind: 'question', title: '导轨切割磁感线', subject: '物理' }, 'learner'),
  flowEdge('01ARZ3NDEKTSV4RRFFQ69G5FB4', '13', 'prereq_of', 'concept', ID_PREREQ, 'concept', ID_CONCEPT, 'companion'),
  flowEdge('01ARZ3NDEKTSV4RRFFQ69G5FB5', '14', 'targets_concept', 'question', ID_QUESTION, 'concept', ID_CONCEPT, 'companion'),
  flowFact(
    ID_PAPER,
    'activity.workbookPaper',
    '15',
    {
      title: '电磁专题卷',
      materialId: null,
      savedAt: '2026-11-23T11:00:00Z',
      questions: [{ id: 'q1', prompt: '求感应电动势', sourceQuestionRef: { id: ID_QUESTION, rev: 1 } }],
    },
    'learner',
  ),
  flowFact(
    ID_ATTEMPT,
    'activity.workbookAttempt',
    '16',
    { paperId: ID_PAPER, submittedAt: '2026-11-23T11:30:00Z', feedback: [{ questionId: 'q1', result: 'incorrect' }] },
    'learner',
  ),
  flowFact(
    ID_ASSERTION,
    'companion.memoryAssertion',
    '17',
    {
      text: '应用楞次定律时容易把阻碍变化当成阻止变化',
      scope: { subject: '物理' },
      links: [{ kind: 'concept', id: ID_CONCEPT }],
      evidence: [{ id: ID_ATTEMPT, rev: 1, itemId: 'q1', direction: 'support' }],
    },
    'companion',
  ),
  flowFact(
    ID_TURN,
    'activity.studyTurn',
    '18',
    { sessionId: ID_SESSION, answer: '感应电流方向还是容易判反', attachment: { id: ID_CONCEPT, title: '电磁感应定律' } },
    'learner',
  ),
];

const derivations: RawFlowDerivation[] = [
  {
    id: 'd1',
    slotType: 'activity.workbookRubricAssessment',
    slotKey: `${ID_ATTEMPT}:q1`,
    value: {
      attemptId: ID_ATTEMPT,
      paperId: ID_PAPER,
      questionId: 'q1',
      verdict: 'incorrect',
      errorStage: 'concept',
      score: { earned: 2, maximum: 10 },
    },
  },
  {
    id: 'd2',
    slotType: 'activity.teachingFeedback',
    slotKey: ID_TURN,
    value: { message: '先判断原磁通量增减，再用增反减同确定感应磁场方向。', evidenceIds: [ID_CONCEPT] },
  },
  {
    id: 'd3',
    slotType: 'predict.forecast',
    slotKey: `${ID_PAPER}:q1`,
    effectiveTick: '20',
    value: { target: { paper: { id: ID_PAPER }, itemId: 'q1', dimensions: { kcId: ID_CONCEPT } }, prediction: { probability: 0.38 } },
  },
];

describe('Track CHAIN-1 end-to-end event chain: RecordFlow -> Agent flow -> /today scheduler', () => {
  it('MAN-311 今天移除已订正的错因提示，保留独立的同伴判断', () => {
    const retry = flowFact('retry', 'activity.workbookAttempt', '21', {
      paperId: ID_PAPER, submittedAt: '2026-11-24T11:30:00Z', helpLevel: 'independent',
      feedback: [{ questionId: 'q1', result: 'correct' }],
    });
    const assessment = {
      id: 'rubric', slotType: 'activity.workbookRubricAssessment', slotKey: `${ID_ATTEMPT}:q1`,
      value: { attemptId: ID_ATTEMPT, questionId: 'q1', verdict: 'incorrect', errorStage: 'modeling' },
    };
    const reason = (rows: typeof facts) => {
      const snap = indexRecordFlowSnapshot(rows, [assessment]);
      return projectGraphAndBankCandidates(collectGraphConceptSources(snap), [])
        .find(c => c.id === `concept:${ID_CONCEPT}@2`)?.reason;
    };
    const observed = facts.filter(fact => fact.id !== ID_ASSERTION);
    expect(reason(observed)).toContain('还有 1 处易错点待巩固');
    expect(reason([...observed, retry])).toContain('订正后已经做对了');
    expect(reason([...observed, retry])).not.toContain('易错点待巩固');
    expect(reason([...facts, retry])).toContain('还有 1 处易错点待巩固');
  });

  it('propagates wrong attempt + concept edges + companion turn into Agent open_learning/read_context and /today candidates', () => {
    const snap = indexRecordFlowSnapshot(facts, derivations);
    expect(projectRecordFlow(ID_CONCEPT, snap)?.mastery).toEqual({ level: 'unknown', score: null, retrievability: null, evidenceCount: 0 });
    const agentFlow = projectAgentRecordFlow(ID_CONCEPT, snap)!;
    expect([agentFlow.misconceptions[0]?.errorStage, agentFlow.recentAttempts[0]?.verdict, agentFlow.relatedDiscussions[0]?.href]).toEqual([
      'concept',
      'incorrect',
      `/companion?session=${ID_SESSION}`,
    ]);
    expect(agentFlow.graphNeighbors.map(n => n.title)).toContain('磁通量变化');

    const signals = projectLearnerModelFlowSignals([], snap, 3);
    expect(signals[0]?.id).toBe(ID_CONCEPT);
    expect(signals[0]?.witnessFactIds).toEqual(expect.arrayContaining([ID_CONCEPT, ID_ASSERTION, ID_ATTEMPT, ID_TURN]));

    const rules: PlanRule[] = [
      {
        kind: 'exam',
        date: '2026-12-01',
        scope: ['物理', '化学'],
        weights: [
          { topic: '物理', weight: 60 },
          { topic: '化学', weight: 40 },
        ],
      },
      { kind: 'progress', topic: '电磁感应定律', stage: 'current' },
    ];
    const conceptCandidates = projectGraphAndBankCandidates(collectGraphConceptSources(snap), rules);
    expect(conceptCandidates[0]).toMatchObject({
      id: `concept:${ID_CONCEPT}@2`,
      kind: 'review',
      open: { kind: 'activity', id: ID_CONCEPT, rev: 2 },
    });
    const unknown = conceptCandidates.find(c => c.id === `concept:${ID_NEW_CONCEPT}@1`);
    expect(unknown).toMatchObject({ kind: 'probe', reason: expect.stringContaining('还没摸过底') });
    expect([unknown?.retention, unknown?.information]).toEqual([undefined, undefined]);

    const planInput = {
      now: '2026-11-24T01:00:00Z',
      timeZone: 'Asia/Shanghai',
      constraints: { budget_min: 20, locks: [], deadlines: [] },
      rules,
      includeBuiltinPacks: false,
    };
    const planned = planToday({ ...planInput, candidates: conceptCandidates });
    expect(planned.items[0]?.candidate.id).toBe(`concept:${ID_CONCEPT}@2`);
    expect(planned.shortlist.every(id => !id.startsWith('pack/'))).toBe(true);
    expect(planToday({ ...planInput, rules: [], candidates: [] })).toMatchObject({ items: [], shortlist: [] });
  });
});

it('MAN-124 在候选截断前保留母题，只给命中的概念挂短时压缩标签', () => {
  const sources = ['other', 'motif', 'third'].map(id => ({
    id, title: id, rev: 2, linkedQuestionCount: 6, linkedAttemptCount: 1, errorStageCount: 0,
    masteryLevel: id === 'motif' ? 'solid' as const : 'fragile' as const, retrievability: 0.8,
  }));
  const base = projectGraphAndBankCandidates(sources, [], { limit: 2, motifConceptId: 'motif' });
  const badgeLabel = '省力清盘 · 1 题带过 4 个旧点';
  const out = annotateCompressionMotif(base, { motifConceptId: 'motif', coveredCount: 4, badgeLabel });
  expect(out[0]?.minutes).toBeLessThanOrEqual(8);
  expect(out[0]?.title).toContain(badgeLabel);
  expect(out[0]?.compression).toEqual({ coveredPrereqCount: 4, motifConceptId: 'motif', badgeLabel });
  expect(out[1]).toBe(base[1]);
  expect(annotateCompressionMotif(base, null)).toBe(base);
});
