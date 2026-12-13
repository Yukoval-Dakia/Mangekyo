import type { AssembledLearnerContext } from '@mangekyo/kernel';
import { describe, expect, it } from 'vitest';
import { flowEdge, flowFact } from '../test/evidence.ts';
import { buildAuthoringBasis } from './authoring-basis.ts';
import { indexRecordFlowSnapshot, type RawFlowDerivation, type RawFlowFact } from './record-flow.ts';

const id = (tail: string) => `01ARZ3NDEKTSV4RRFFQ69G5F${tail}`;
const [C_LENZ, C_FARADAY, C_ENERGY, C_MOMENTUM, C_GOAL] = ['A0', 'A1', 'A2', 'A3', 'A4'].map(id) as [
  string, string, string, string, string,
];
const [Q_LENZ, P_LENZ, A_LENZ] = ['B0', 'B1', 'B2'].map(id) as [string, string, string];
const [N_SAFE, N_HELD, M_SAFE, M_HELD, T_CRISIS, G_GOAL] = ['C0', 'C1', 'C2', 'C3', 'C4', 'C5'].map(id) as [
  string, string, string, string, string, string,
];

const concept = (factId: string, title: string, tick = '10') =>
  flowFact(factId, 'content.asset', tick, { kind: 'concept', title, summary: `${title}的核心条件与适用边界。` });
const edge = (factId: string, fromId: string, toId: string) =>
  flowEdge(factId, '20', 'targets_concept', 'material', fromId, 'concept', toId);

function assembledFor(facts: readonly RawFlowFact[]): AssembledLearnerContext {
  const items = facts.map(fact => ({
    factId: fact.id,
    rev: fact.rev,
    text: JSON.stringify(fact.data),
    sourceLabel: fact.type === 'companion.mistakeCrystal' ? '错因结晶' : '学习依据',
    surfacesVisible: ['copilot' as const],
  }));
  return {
    version: 1,
    surface: 'copilot',
    privacyProfile: 'standard',
    blocks: [{ id: 'B7', cache: 'dynamic', provenance: 'system_inferred', items, renderedText: '', estimatedTokens: 20 }],
    witnesses: facts.map(fact => ({ id: fact.id, rev: fact.rev, epoch: '0', type: fact.type })),
    omissions: [],
    staleFallbackUsed: false,
    watermark: [],
    digest: 'assembled-fixture',
    totalEstimatedTokens: 20,
  };
}

function crisisDerivation(turnId: string): RawFlowDerivation {
  return {
    id: `feedback-${turnId}`,
    slotType: 'activity.teachingFeedback',
    slotKey: turnId,
    value: { message: '危机反馈', carePause: { active: true, scope: 'nudges_and_paid_background' } },
  };
}

describe('modules/learner/views/authoring-basis', () => {
  it('uses the linked calculator policy only for authorized discipline witnesses', () => {
    const discipline = id('D1');
    const discipline_context = {
      calculatorAllowed: false, assessment: ['浙江选考'], boundaries: ['禁用计算器'], learningScope: '高中化学', mastery: '弱酸近似计算',
    };
    const snap = indexRecordFlowSnapshot([
      flowFact(discipline, 'content.asset', '1', { kind: 'discipline', title: '化学', blocks: [], discipline_context }),
      flowFact(C_LENZ, 'content.asset', '2', {
        kind: 'concept', title: '电离平衡', basis: [{ id: discipline, rev: 1, type: 'content.asset', epoch: '0' }],
      }),
    ], []);
    const context = (held: string[]) => buildAuthoringBasis({
      snap, heldFactIds: new Set(held), conceptId: C_LENZ, mode: 'concept_gap',
    });
    expect(context([]).discipline_context).toEqual(discipline_context);
    expect(context([discipline]).discipline_context).toBeUndefined();
  });

  it('L1 uses explicit conceptIds, sourceQuestionId, and attemptId anchors', () => {
    const facts = [
      concept(C_LENZ, '楞次定律'),
      concept(C_FARADAY, '法拉第电磁感应定律'),
      flowFact(Q_LENZ, 'content.asset', '11', {
        kind: 'question', title: '楞次定律原题', promptBlockId: 'p',
        blocks: [{ id: 'p', body: { kind: 'text', text: '判断感应电流方向。' } }],
      }),
      flowEdge(id('D0'), '12', 'targets_concept', 'question', Q_LENZ, 'concept', C_LENZ),
      flowFact(P_LENZ, 'activity.workbookPaper', '13', {
        title: '电磁摸底卷', questions: [{ id: 'q1', prompt: '判断感应电流方向。', sourceQuestionRef: { id: Q_LENZ, rev: 1 } }],
      }),
      flowFact(A_LENZ, 'activity.workbookAttempt', '14', {
        paperId: P_LENZ, submittedAt: '2026-12-01T00:00:00Z', feedback: [{ questionId: 'q1', result: 'incorrect' }],
      }),
    ];
    const snap = indexRecordFlowSnapshot(facts, []);
    const joint = buildAuthoringBasis({ snap, heldFactIds: new Set(), conceptIds: [C_LENZ, C_FARADAY], mode: 'concept_gap' });
    expect(joint.conceptIds).toEqual([C_LENZ, C_FARADAY]);
    expect(joint.witnessFactIds).toEqual(expect.arrayContaining([C_LENZ, C_FARADAY]));

    const fromQuestion = buildAuthoringBasis({ snap, heldFactIds: new Set(), sourceQuestionId: Q_LENZ });
    expect(fromQuestion.sourceQuestion).toMatchObject({ id: Q_LENZ, prompt: '判断感应电流方向。' });
    const fromAttempt = buildAuthoringBasis({ snap, heldFactIds: new Set(), attemptId: A_LENZ });
    expect(fromAttempt).toMatchObject({ mode: 'mistake_variant', concept: { id: C_LENZ }, sourceQuestion: { attemptId: A_LENZ } });
  });

  it('L2 consumes assembled witnesses and items while removing held and crisis facts everywhere', () => {
    const safeNote = flowFact(N_SAFE, 'activity.organizerNote', '15', { title: '安全笔记', text: '楞次定律先判断磁通量变化。' });
    const heldNote = flowFact(N_HELD, 'activity.organizerNote', '16', { title: '封存笔记', text: '绝密笔记正文' });
    const safeMaterial = flowFact(M_SAFE, 'activity.textMaterial', '17', { title: '安全讲义', excerpt: '法拉第定律强调变化率。' });
    const heldAssertion = flowFact(M_HELD, 'companion.memoryAssertion', '18', {
      text: '绝密封存错因', links: [{ kind: 'concept', id: C_LENZ }], evidence: [],
    });
    const crisis = flowFact(T_CRISIS, 'activity.studyTurn', '19', { sessionId: id('E0'), answer: '绝密危机原话' });
    const facts = [concept(C_LENZ, '楞次定律'), safeNote, heldNote, safeMaterial, heldAssertion, crisis];
    const snap = indexRecordFlowSnapshot(facts, [crisisDerivation(T_CRISIS)]);
    const context = buildAuthoringBasis({
      snap,
      heldFactIds: new Set([N_HELD, M_HELD, T_CRISIS]),
      assembledContext: assembledFor([safeNote, heldNote, safeMaterial, heldAssertion, crisis]),
      mode: 'concept_gap',
    });
    expect(context.sourceSnippets.map(snippet => snippet.id)).toContain(N_SAFE);
    expect(context.sourceSnippets.map(snippet => snippet.id)).toContain(M_SAFE);
    expect(context.hasSufficientBasis).toBe(true);
    expect(context.concept).toBeUndefined();
    const serialized = JSON.stringify(context);
    expect(serialized).not.toContain('绝密笔记正文');
    expect(serialized).not.toContain('绝密封存错因');
    expect(serialized).not.toContain('绝密危机原话');
    expect(context.witnessFactIds).not.toEqual(expect.arrayContaining([N_HELD, M_HELD, T_CRISIS]));
  });

  it.each([
    ['楞次定律与法拉第电磁感应定律综合', [C_LENZ, C_FARADAY]],
    ['能量守恒和动量定理', [C_ENERGY, C_MOMENTUM]],
  ])('L3 segmenter recall assembles joint topic %s', (topic, expected) => {
    const facts = [
      concept(C_LENZ, '楞次定律'),
      concept(C_FARADAY, '法拉第电磁感应定律'),
      concept(C_ENERGY, '能量守恒'),
      concept(C_MOMENTUM, '动量定理'),
      flowFact(id('F0'), 'activity.textMaterial', '15', { title: '楞次定律讲义', text: '感应电流的磁场总要阻碍磁通量变化。' }),
      flowFact(id('F1'), 'activity.textMaterial', '16', { title: '法拉第电磁感应讲义', text: '感应电动势与磁通量变化率相关。' }),
      flowFact(id('F2'), 'activity.textMaterial', '17', { title: '能量守恒讲义', text: '系统总能量保持不变。' }),
      flowFact(id('F3'), 'activity.textMaterial', '18', { title: '动量定理讲义', text: '冲量等于动量变化量。' }),
    ];
    const context = buildAuthoringBasis({ snap: indexRecordFlowSnapshot(facts, []), heldFactIds: new Set(), topic, mode: 'full' });
    expect(context.hasSufficientBasis).toBe(true);
    expect(context.conceptIds).toEqual(expect.arrayContaining(expected));
    expect(context.topic).toBe(topic);
    expect(context.sourceSnippets.length).toBeGreaterThanOrEqual(2);
  });

  it('L4 deterministically falls back for concept_gap and today_practice but never mistake_variant', () => {
    const facts = [
      concept(C_ENERGY, '能量守恒', '10'),
      concept(C_MOMENTUM, '动量定理', '11'),
      concept(C_GOAL, '目标关联概念', '12'),
      flowFact(G_GOAL, 'activity.studyGoal', '13', { title: '期末物理目标' }),
      edge(id('D1'), G_GOAL, C_GOAL),
    ];
    const snap = {
      ...indexRecordFlowSnapshot(facts, []),
      masteryByConcept: new Map([
        [C_ENERGY, { level: 'fragile' as const, score: 0.31, retrievability: 0.42, evidenceCount: 3 }],
        [C_MOMENTUM, { level: 'unknown' as const, score: null, retrievability: null, evidenceCount: 0 }],
      ]),
    };
    const gap = buildAuthoringBasis({ snap, heldFactIds: new Set(), mode: 'concept_gap' });
    expect(gap).toMatchObject({ hasSufficientBasis: true, concept: { id: C_ENERGY } });

    const today = buildAuthoringBasis({
      snap,
      heldFactIds: new Set([C_ENERGY]),
      mode: 'concept_gap',
      scene: 'today_practice',
    });
    expect(today).toMatchObject({ hasSufficientBasis: true, concept: { id: C_MOMENTUM } });
    expect(today.witnessFactIds).not.toContain(C_ENERGY);

    const mistake = buildAuthoringBasis({ snap, heldFactIds: new Set(), mode: 'mistake_variant', scene: 'today_practice' });
    expect(mistake).toMatchObject({ hasSufficientBasis: false, emptyReason: 'source_question_not_found' });
    expect(mistake.concept).toBeUndefined();
  });
});

it('preserves prompt order and deduplicates before capping, excluding held papers and their snippets', () => {
  const papers = [P_LENZ, id('B3')].map((paperId, index) => flowFact(paperId, 'activity.workbookPaper', '14', {
    title: '电磁练习卷',
    questions: Array.from({ length: 16 }, (_, i) => ({ id: String(i), prompt: index ? '封存题' : '电磁题' + Math.max(0, i - 1) })),
  }));
  const result = buildAuthoringBasis({
    topic: '电磁练习卷', snap: indexRecordFlowSnapshot(papers, []), heldFactIds: new Set([id('B3')]),
  });
  expect(result.existingQuestionPrompts).toEqual(Array.from({ length: 12 }, (_, i) => '电磁题' + i));
  expect(result.sourceSnippets.map(item => item.id)).toEqual([P_LENZ]);
  expect(result.witnessFactIds).toEqual([P_LENZ]);
});

it('按顺序保留目标和错因结晶的外部见证，封存目标和结晶来源后撤销依据', () => {
  const snap = indexRecordFlowSnapshot([flowFact(C_LENZ, 'content.asset', '10', { kind: 'concept', title: '楞次' })], []);
  const read = (...held: string[]) => buildAuthoringBasis({
    snap, heldFactIds: new Set(held), conceptId: C_LENZ, goalBasis: { id: G_GOAL, title: '目标' },
    misconceptions: [{
      fact: { ref: { id: M_SAFE } }, value: { conceptId: C_LENZ, rule: '磁通量' }, sources: [{ ref: { id: N_HELD } }],
    }],
  });
  expect(read()).toMatchObject({ hasSufficientBasis: true, witnessFactIds: [C_LENZ, G_GOAL, M_SAFE, N_HELD] });
  expect(read(G_GOAL, N_HELD)).toMatchObject({
    emptyReason: 'no_supporting_materials', mistakes: [], witnessFactIds: [C_LENZ],
  });
});
