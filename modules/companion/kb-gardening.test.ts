import { describe, expect, it } from 'vitest';
import { factId, stableId, type FactId } from '@mangekyo/kernel';
import { buildKbGardeningPlan } from './views/kb-gardening.ts';
import { findDuplicateEntityCandidates, followEntityRedirect, lexicalNgramDice, resolveKnowledgeEntity, type ResolvableEntityInput } from '@mangekyo/module-content/views/entity-resolver'; 
describe('Wave Feature-4 W4-Content: entity resolver & kb gardening', () => {
  const id = (tail: string): FactId => factId(`01KFS4W4C000000000000000${tail}`);
  it('resolves exact/redirect/cycle/semantic/disambiguation/create_new and scans cross-source duplicates', () => {
    const c1 = id('01'), cOld = id('02'), cCyc1 = id('03'), cCyc2 = id('04'), c2 = id('05'), c3 = id('06'), cRev = id('07'), cStore = id('08'), cDup = id('09'), cAmb = id('10');
    const ents: ResolvableEntityInput[] = [{ id: c1, kind: 'concept', canonicalName: '牛顿第二定律', aliases: ['F=ma'], embedding: { model: 'bge-m3', vector: [1, 0, 0] }, sourceKind: 'textbook', purpose: ['teaching'], referenceCount: 5 }, { id: cOld, kind: 'concept', canonicalName: '牛二律', merged_into: c1, purpose: ['teaching'] }, { id: cCyc1, kind: 'concept', canonicalName: '环一', merged_into: cCyc2, purpose: ['teaching'] }, { id: cCyc2, kind: 'concept', canonicalName: '环二', merged_into: cCyc1, purpose: ['teaching'] }, { id: c2, kind: 'concept', canonicalName: '牛顿第二运动律', embedding: { model: 'bge-m3', vector: [0.99, 0.1, 0] }, sourceKind: 'external', purpose: ['teaching'], referenceCount: 1 }, { id: c3, kind: 'concept', canonicalName: '动能定理', embedding: { model: 'bge-m3', vector: [0, 1, 0] }, sourceKind: 'paper', purpose: ['teaching'] }, { id: cRev, kind: 'concept', canonicalName: '撤权概念', revoked: true, purpose: ['teaching'] }, { id: cStore, kind: 'concept', canonicalName: '仅存储', purpose: ['storage'] }, { id: cDup, kind: 'concept', canonicalName: '牛顿第二定律', aliases: ['牛二'], embedding: { model: 'bge-m3', vector: [1, 0, 0] }, sourceKind: 'external', purpose: ['teaching'], referenceCount: 2 }, { id: cAmb, kind: 'concept', canonicalName: '动量守恒', aliases: ['p不变'], purpose: ['all'] }];
    expect(followEntityRedirect(cCyc1, new Map(ents.map(e => [e.id, e])))).toMatchObject({ startId: cCyc1, finalId: null, finalEntity: null, cycleDetected: true });
    expect(resolveKnowledgeEntity({ kind: 'concept', name: '牛二律', requiredPurpose: 'teaching', revokedIds: new Set([cRev]) }, ents)).toMatchObject({ decision: 'exact_link', targetId: c1, score: 1, redirectChain: [cOld], excludedCount: 2 });
    expect([resolveKnowledgeEntity({ kind: 'concept', name: '牛顿第二定律', requiredPurpose: 'teaching' }, ents).decision, resolveKnowledgeEntity({ kind: 'concept', name: '牛顿第二定律应用', embedding: { model: 'bge-m3', vector: [1, 0, 0] }, requiredPurpose: 'teaching' }, ents.filter(e => e.id !== c2 && e.id !== cDup)).decision, resolveKnowledgeEntity({ kind: 'concept', name: '牛顿第二', embedding: { model: 'bge-m3', vector: [0.85, 0.5, 0] }, requiredPurpose: 'teaching' }, ents.filter(e => e.id !== cDup && e.id !== c1)).decision, resolveKnowledgeEntity({ kind: 'concept', name: '电磁感应法拉第', requiredPurpose: 'teaching' }, ents).decision]).toEqual(['needs_agent_disambiguation', 'semantic_link', 'needs_agent_disambiguation', 'create_new']);
    const dups = findDuplicateEntityCandidates(ents, { requiredPurpose: 'teaching', revokedIds: new Set([cRev]) });
    expect([dups.some(d => d.recommendedKeepId === c1 && d.recommendedMergeId === cDup && d.crossSource), dups.every(d => d.leftId !== cOld && d.rightId !== cOld && d.leftId !== cCyc1 && d.rightId !== cCyc2)]).toEqual([true, true]);
  });
  it('closes P0 #4/#5 regressions in entity-resolver', () => {
    const cTgt = id('71'), cNoPurp = id('72'), cHopBad = id('73'), cStart = id('74'), cDupA = id('76'), cDupB = id('77'), cConflict = id('78');
    const r4 = resolveKnowledgeEntity({ kind: 'concept', name: '无用途别名', aliases: ['跨跳起点'], requiredPurpose: 'teaching' }, [{ id: cTgt, kind: 'concept', canonicalName: '目标概念', purpose: ['teaching'] }, { id: cNoPurp, kind: 'concept', canonicalName: '无用途别名', merged_into: cTgt }, { id: cHopBad, kind: 'concept', canonicalName: '越权中跳', merged_into: cTgt, purpose: ['storage'] }, { id: cStart, kind: 'concept', canonicalName: '跨跳起点', merged_into: cHopBad, purpose: ['teaching'] }]);
    const rFloat = resolveKnowledgeEntity({ kind: 'concept', name: '未知词', embedding: { model: 'm', vector: [1, 0] }, thresholds: { lexicalWeight: 0, embeddingWeight: 1, ambiguityMargin: 0.05 } }, [{ id: cDupA, kind: 'concept', canonicalName: '甲', embedding: { model: 'm', vector: [0.95, Math.sqrt(1 - 0.95 ** 2)] } }, { id: cDupB, kind: 'concept', canonicalName: '乙', embedding: { model: 'm', vector: [0.9, Math.sqrt(1 - 0.9 ** 2)] } }]);
    expect([r4.decision, r4.excludedCount, rFloat.decision, rFloat.targetId, lexicalNgramDice('力', '力学') > 0.6, findDuplicateEntityCandidates([{ id: cDupA, kind: 'concept', canonicalName: '同构', purpose: ['teaching'] }, { id: cDupB, kind: 'concept', canonicalName: '同构', purpose: ['teaching'] }, { id: cDupB, kind: 'concept', canonicalName: '同构', revoked: true, purpose: ['teaching'] }], { requiredPurpose: 'teaching' }).length]).toEqual(['create_new', 3, 'semantic_link', cDupA, true, 0]);
    expect(() => followEntityRedirect(cConflict, new Map([[cConflict, { id: cConflict, kind: 'concept', canonicalName: '冲突', merged_into: cTgt, mergedInto: cDupA }]]))).toThrow('规范实体的合并目标不一致。');
  });
});

describe('园艺计划与授权边界', () => {
  const id = (n: number) => factId('01KFS4W4C000000000000000' + String(n).padStart(2, '0'));
  const nowIso = '2026-12-12T00:00:00Z';
  const purpose = ['storage'];
  const concept = { id: id(1), kind: 'concept' as const, canonicalName: '向量', purpose };
  const question = { id: id(2), title: '向量题', status: 'draft' as const, purpose, updatedAt: '2026-01-01T00:00:00Z' };

  it('同向同类取首条未撤权实证，撤权边仍检查端点，题目与边按题去重', () => {
    const edge = { fromId: question.id, toId: concept.id, kind: 'targets_concept', purpose };
    const plan = buildKbGardeningPlan({
      nowIso, requiredPurpose: 'storage', entities: [concept], revokedIds: new Set([id(3), id(8), id(9)]),
      questions: [{ ...question, conceptIds: [concept.id] }], thresholds: { coarseConceptMinQuestions: 1 },
      edges: [
        { ...edge, id: id(3), verified: true }, { ...edge, id: id(4) },
        { ...edge, id: id(6), verified: true }, { ...edge, id: id(5), verified: true },
        { ...edge, id: id(7), sticky: true }, { ...edge, id: id(8), toId: id(9) },
      ],
    });
    expect(plan.green.map(a => [a.targetId, a.preview])).toEqual([
      [id(8), { goneTargetId: id(9), reasonCode: 'revoked' }], [id(4), { supersededBy: id(6), reasonCode: 'superseded' }],
    ]);
    expect(plan.radar.excludedCount).toBe(2);
    expect(plan.radar.coarseConcepts[0]?.linkedQuestionCount).toBe(1);
    expect(plan.radar.staleUnusedDrafts).toEqual([]);
  });

  it('先用精确命中建立阶段，再归并同阶段近似错因，只引用仍授权且判错的最新作答', () => {
    const patternKey = 'abcde';
    const crystalId = factId(stableId('mistake-crystal', concept.id, patternKey));
    const signal = { rev: 1, epoch: '0', purpose: ['teaching'], errorStage: 'execution', conceptIds: [concept.id] };
    const support = (n: number) => ({ id: id(n), rev: 1, epoch: '0', itemId: 'q1', direction: 'support' });
    const plan = buildKbGardeningPlan({
      nowIso, requiredPurpose: 'storage', entities: [concept],
      crystals: [{ id: crystalId, rev: 5, conceptId: concept.id, patternKey, rule: '旧规律', sourceRefs: [] }],
      attemptOutcomes: [3, 4, 5, 6, 7, 8].map(n => ({
        id: id(n), rev: 2, epoch: '9', incorrectItems: n === 7 ? [] : ['q1'], purpose: n === 6 ? ['storage'] : ['teaching'],
      })),
      mistakeSignals: [
        { ...signal, id: id(10), text: 'abcxy', evidence: [support(3)] },
        { ...signal, id: id(11), text: patternKey, evidence: [4, 5, 6, 7].map(support) },
        { ...signal, id: id(12), text: patternKey, evidence: [support(8), { ...support(3), direction: 'contradict' }] },
      ],
    });
    expect(plan.green).toMatchObject([{
      targetId: crystalId, undo_token: `undo:kb-garden:publish_mistake_crystal:${crystalId}`,
      preview: { expectedRev: 5, patternKey, sourceRefs: [3, 4, 5].map(n => ({ id: id(n), rev: 2, epoch: '9', itemId: 'q1' })) },
    }]);
  });

  it('用途不足的原创页仍阻止归档和覆写，已归档页不计引用，重定向备注按标识排序', () => {
    const page = { id: id(3), title: '原稿', purpose: ['teaching'], conceptIds: [id(1)], userAuthoredBlockIds: ['a'] };
    const plan = buildKbGardeningPlan({
      nowIso, requiredPurpose: 'storage', entities: [concept, { ...concept, id: id(5), merged_into: concept.id }],
      questions: [question, { ...question, id: id(4) }],
      textbookPages: [
        { ...page, referencedIds: [question.id] }, { ...page, id: id(6), purpose, status: 'archived', referencedIds: [id(4)] },
      ],
      mistakeNotes: [9, 7, 8].map(n => ({ id: id(n), targetId: id(5), targetKind: 'concept', summary: String(n), purpose })),
    });
    expect(plan.radar.excludedCount).toBe(1);
    expect(plan.green.map(a => a.targetId)).toEqual([id(4)]);
    expect(plan.yellow).toMatchObject([{ appendOnly: true, targetIds: [concept.id, id(7), id(8), id(9)] }]);
    expect(plan.red.map(r => r.blockedAction)).toEqual(['overwrite_user_authored_textbook']);
  });

  it('急救卡仅归并整条重定向链可见的笔记，用排序首条标题，五条概念笔记才推荐决策树', () => {
    const note = (n: number, targetId = concept.id) => ({
      id: id(n), targetId, targetKind: 'concept' as const, summary: String(n), purpose, targetTitle: ` 笔记${n} `,
    });
    const plan = buildKbGardeningPlan({
      nowIso, requiredPurpose: 'storage', revokedIds: new Set([id(10)]),
      entities: [
        concept, { ...concept, id: id(2), merged_into: concept.id },
        { ...concept, id: id(3), merged_into: id(4) },
        { ...concept, id: id(4), purpose: ['teaching'], merged_into: concept.id },
      ],
      mistakeNotes: [
        note(9), note(5, id(2)), note(8), { ...note(7), sticky: true }, note(6),
        note(10), note(11, id(3)), { ...note(12), purpose: ['teaching'] },
        note(13, id(20)), note(14, id(20)),
        ...[15, 16, 17, 18, 19].map(n => ({ ...note(n), targetKind: 'chapter' as const })),
      ],
    });
    expect(plan.radar.excludedCount).toBe(4);
    expect(plan.radar.compressionCandidates).toMatchObject([
      { candidateKey: `chapter:${concept.id}`, recommendedArtifact: 'emergency_card', noteCount: 5, sticky: false },
      {
        candidateKey: `concept:${concept.id}`, targetTitle: '笔记5', recommendedArtifact: 'decision_tree',
        noteIds: [5, 6, 7, 8, 9].map(id), noteSummaries: ['5', '6', '7', '8', '9'], sticky: true,
      },
    ]);
  });
});
