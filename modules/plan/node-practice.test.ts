import { describe, expect, it } from 'vitest';
import { selectQuestionsForConceptNode, type NodePracticeCandidate } from './node-practice.ts';

const baseNode = { id: 'concept-derivative', title: '导数与单调性', masteryState: 'weak' as const, directPrerequisiteIds: ['concept-limit'] };
const q = (questionRef: string, o: Partial<NodePracticeCandidate> = {}): NodePracticeCandidate => (
  { questionRef, archetypeId: null, lastOutcome: null, helpLevel: null, lastAttemptedAt: null, isRedPenError: false, ...o }
);

describe('selectQuestionsForConceptNode (F4 知识图谱节点一键抽题自测)', () => {
  it('prioritizes red-pen/wrong > S11 hinted-correct > unverified high-info > oldest independent review', () => {
    const result = selectQuestionsForConceptNode({
      node: baseNode, now: '2026-11-22T02:00:00Z', limit: 5,
      candidates: [
        q('q-stale-recent', { lastOutcome: 'correct', helpLevel: 'independent', lastAttemptedAt: '2026-11-20T00:00:00Z' }),
        q('q-stale-old', { lastOutcome: 'correct', helpLevel: 'independent', lastAttemptedAt: '2026-10-01T00:00:00Z' }),
        q('q-unverified-low', { informationGain: 0.2 }), q('q-unverified-high', { informationGain: 0.92 }),
        q('q-hinted-ok', { lastOutcome: 'correct', helpLevel: 'hinted', lastAttemptedAt: '2026-11-21T00:00:00Z' }),
        q('q-wrong', { lastOutcome: 'incorrect', helpLevel: 'independent', lastAttemptedAt: '2026-11-19T00:00:00Z' }),
        q('q-red-pen', { lastOutcome: 'incorrect', helpLevel: 'independent', isRedPenError: true }),
      ],
    });
    expect(result).toMatchObject({ kind: 'ready', title: '导数与单调性 · 节点自测', questionRefs: ['q-red-pen', 'q-wrong', 'q-hinted-ok', 'q-unverified-high', 'q-unverified-low'] });
    if (result.kind === 'ready') expect(result.basis.map(b => b.priority)).toEqual(['red-pen-error', 'unmastered-wrong', 'hinted-only-correct', 'unverified-high-info', 'unverified-high-info']);

    const spaced = selectQuestionsForConceptNode({
      node: { ...baseNode, masteryState: 'solid' },
      candidates: [
        q('q-recent', { lastOutcome: 'correct', helpLevel: 'independent', lastAttemptedAt: '2026-11-20T00:00:00Z' }),
        q('q-oldest', { lastOutcome: 'correct', helpLevel: 'independent', lastAttemptedAt: '2026-10-01T00:00:00Z' }),
        q('q-mid', { lastOutcome: 'correct', helpLevel: 'independent', lastAttemptedAt: '2026-11-01T00:00:00Z' }),
      ],
    });
    expect(spaced).toMatchObject({ kind: 'ready', questionRefs: ['q-oldest', 'q-mid', 'q-recent'] });
  });

  it('folds duplicate Cap 21 archetypes, respects S11 hinted-correct, and includes direct prerequisites only', () => {
    const result = selectQuestionsForConceptNode({
      node: baseNode,
      candidates: [
        q('q-arch1-wrong', { archetypeId: 'arch-1', lastOutcome: 'incorrect', helpLevel: 'independent' }),
        q('q-arch1-variant', { archetypeId: 'arch-1', lastOutcome: 'partial', helpLevel: 'independent' }),
        q('q-arch2-hinted', { archetypeId: 'arch-2', lastOutcome: 'correct', helpLevel: 'hinted' }),
        q('q-prereq', { conceptId: 'concept-limit', archetypeId: 'arch-3', isRedPenError: true }),
        q('q-unrelated', { conceptId: 'concept-other', isRedPenError: true }),
      ],
    });
    expect(result).toMatchObject({ kind: 'ready', questionRefs: ['q-prereq', 'q-arch1-wrong', 'q-arch2-hinted'] });
    if (result.kind !== 'ready') return;
    expect(result.basis.map(b => [b.questionRef, b.scope, b.priority])).toEqual([['q-prereq', 'prerequisite', 'red-pen-error'], ['q-arch1-wrong', 'target', 'unmastered-wrong'], ['q-arch2-hinted', 'target', 'hinted-only-correct']]);
    expect(result.reason).toContain('折叠跳过 1 道同型变式');
  });

  it('handles cold-start nodes, honest empty fallback, invalid inputs, and ordered sibling parts', () => {
    const freshNode = { id: 'concept-ac', title: '交变电流的产生', masteryState: 'unknown' as const, directPrerequisiteIds: [] };
    expect(selectQuestionsForConceptNode({ node: freshNode, candidates: [q('q-ac-1')] })).toMatchObject({ kind: 'ready', questionRefs: ['q-ac-1'], reason: expect.stringContaining('已选取该知识点下的 1 道练习题') });
    expect(selectQuestionsForConceptNode({ node: freshNode, candidates: [q('q-ac-plain'), q('q-ac-red', { isRedPenError: true })] })).toMatchObject({ kind: 'ready', questionRefs: ['q-ac-red', 'q-ac-plain'], reason: expect.stringMatching(/已选取该知识点下的 2 道练习题.*1 道红笔错题/) });
    expect(selectQuestionsForConceptNode({ node: baseNode, candidates: [q('q-unrelated', { conceptId: 'concept-other' })] })).toEqual({ kind: 'empty', suggestedAction: 'start_classroom', reason: '该知识点尚未收录可自测题，建议先开 10 分钟微课或拍入相关练习。' });
    const node = { ...baseNode };
    Object.defineProperty(node, 'masteryState', { value: 'invalid' });
    expect(() => selectQuestionsForConceptNode({ node, candidates: [] })).toThrow(/规划选项/);
    expect(() => selectQuestionsForConceptNode({ node: baseNode, limit: 6, candidates: [] })).toThrow(/超出范围/);

    const first = { ...q('part-1'), parentQuestionRef: 'parent', partOrder: 1 };
    const second = { ...q('part-2'), parentQuestionRef: 'parent', partOrder: 2, isRedPenError: true };
    const other = { ...q('other'), lastOutcome: 'incorrect' } as const;
    const input = { node: { id: 'node', title: '目标', masteryState: 'weak', directPrerequisiteIds: [] } as const, candidates: [second, other, first].map(({ conceptId: _, ...c }) => c) };
    expect(selectQuestionsForConceptNode({ ...input, limit: 2 })).toMatchObject({ questionRefs: ['part-1', 'part-2'] });
    expect(selectQuestionsForConceptNode({ ...input, limit: 1 })).toMatchObject({ questionRefs: ['part-2'] });
    const attempted = { ...first, conceptId: 'node', lastOutcome: 'correct', helpLevel: 'independent' } as const;
    expect(selectQuestionsForConceptNode({ ...input, candidates: [...input.candidates.slice(0, 2), attempted], limit: 2 })).toMatchObject({ questionRefs: ['part-2', 'other'] });
  });
});
