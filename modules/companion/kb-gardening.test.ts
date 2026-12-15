import { describe, expect, it } from 'vitest';
import { factId } from '@mangekyo/kernel';
import { buildKbGardeningPlan } from './views/kb-gardening.ts';

describe('园艺计划与授权边界', () => {
  const id = (n: number) => factId('01KFS4W4C000000000000000' + String(n).padStart(2, '0'));
  const nowIso = '2026-12-12T00:00:00Z';
  const purpose = ['storage'];
  const concept = { id: id(1), kind: 'concept' as const, canonicalName: '向量', purpose };
  const question = { id: id(2), title: '向量题', status: 'draft' as const, purpose, updatedAt: '2026-01-01T00:00:00Z' };

  it('索引外和循环引用不推断缺失，合法重定向仍改指，受保护的缺失引用只走红灯', () => {
    const plan = buildKbGardeningPlan({
      nowIso, requiredPurpose: 'storage', knownLiveIds: new Set([id(2)]), confirmedMissingIds: new Set([id(6)]),
      entities: [concept, { ...concept, id: id(3), merged_into: id(3) }, { ...concept, id: id(4), merged_into: id(1) }],
      edges: [3, 4, 5, 6].map(n => ({
        id: id(n + 10), kind: 'derived_from', fromId: id(2), toId: id(n), purpose, sticky: n === 6,
      })),
    });
    expect(plan.green).toMatchObject([{ targetId: id(14), preview: { toTargetId: id(1) } }]);
    expect(plan.red).toMatchObject([{ assetId: id(16), rule: 'sticky_protected' }]);
    expect(plan.yellow).toEqual([]);
  });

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
