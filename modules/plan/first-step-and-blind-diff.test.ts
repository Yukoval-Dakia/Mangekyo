import { describe, expect, it } from 'vitest';
import {
  buildBlindDiffDuel,
  evaluateBlindDiffDuel,
  evaluateFirstStepCommit,
} from './first-step-and-blind-diff.ts';

describe('Wave D-2 A2 first-step highlight & A8 blind diff duel', () => {
  it('accepts multiple valid opening moves, keeps ambiguous unknown, and diagnoses reading vs modeling', () => {
    const spec = {
      taskId: 't1',
      promptConditions: [
        { id: 'c1', text: 'x > 0', critical: true },
        { id: 'c2', text: 'f 为偶函数', critical: false },
      ],
      options: [
        { id: 's1', label: '令 t = ln x 并限定 t ∈ R', status: 'valid' as const, explanation: '合法入口 1' },
        { id: 's2', label: '直接求导讨论单调性', status: 'valid' as const, explanation: '合法入口 2' },
        { id: 's3', label: '两边平方去根号', status: 'distractor' as const, explanation: '忽略符号约束' },
        { id: 's4', label: '先画草图猜极值', status: 'ambiguous' as const, explanation: '草图探索不构成错误' },
      ],
    };
    expect(evaluateFirstStepCommit(spec, { selectedStepId: 's1' }).verdict).toBe('correct');
    expect(evaluateFirstStepCommit(spec, { selectedStepId: 's2' }).verdict).toBe('correct');
    expect(evaluateFirstStepCommit(spec, { selectedStepId: 's4' })).toMatchObject({ verdict: 'unknown', evidenceEligibility: 'unknown_ambiguous' });
    expect(evaluateFirstStepCommit(spec, { selectedStepId: 's3', highlightedConditionIds: ['c2'] })).toMatchObject({
      verdict: 'incorrect', diagnosedStage: 'reading', missedCriticalConditionIds: ['c1'],
    });
  });

  it('rejects revoked, missing-epoch, or numerically stale-epoch past drafts and reveals self-reflection only after blind verdict', () => {
    const pastDraft = { draftId: 'd-past', origin: 'learner_past_mistake' as const, lines: ['设 t=√x', '直接配方得最小值 -1'], daysAgo: 14, accessEpoch: '9', purpose: ['storage'] };
    const refDraft = { draftId: 'd-ref', origin: 'reference_solution' as const, lines: ['设 t=√x ≥ 0', '在 t≥0 上配方得最小值 0'], accessEpoch: '12', purpose: ['storage'] };
    const missingEpochDraft = { draftId: 'd-no-epoch', origin: 'learner_past_mistake' as const, lines: ['设 t=√x'], purpose: ['storage'] };

    expect(buildBlindDiffDuel({
      duelId: 'duel-rev', prompt: '求值域', leftDraft: pastDraft, rightDraft: refDraft,
      verifiableDivergenceLine: 1, correctDraftId: 'd-ref', expectedSynthesisKeypoints: ['t>=0'],
      revokedIds: new Set(['d-past']),
    })).toBeNull();
    expect(buildBlindDiffDuel({
      duelId: 'duel-epoch', prompt: '求值域', leftDraft: pastDraft, rightDraft: refDraft,
      verifiableDivergenceLine: 1, correctDraftId: 'd-ref', expectedSynthesisKeypoints: ['t>=0'],
      minAccessEpoch: '10',
    })).toBeNull();
    expect(buildBlindDiffDuel({
      duelId: 'duel-missing-epoch', prompt: '求值域', leftDraft: missingEpochDraft, rightDraft: refDraft,
      verifiableDivergenceLine: 1, correctDraftId: 'd-ref', expectedSynthesisKeypoints: ['t>=0'],
      minAccessEpoch: '1',
    })).toBeNull();

    const duel = buildBlindDiffDuel({
      duelId: 'duel-ok', prompt: '求值域', leftDraft: pastDraft, rightDraft: refDraft,
      verifiableDivergenceLine: 1, correctDraftId: 'd-ref', expectedSynthesisKeypoints: ['t>=0'],
      requiredPurpose: 'storage', minAccessEpoch: '9',
    })!;
    expect(duel).not.toBeNull();
    const res = evaluateBlindDiffDuel(duel, {
      selectedDivergenceLine: 1,
      chosenValidSlot: duel.internalMapping.correctSlot,
    });
    expect(res).toMatchObject({ divergenceHit: true, verdictHit: true, scoreNorm: 1, subjectiveStyleStatus: 'unknown' });
    expect(res.selfReflectionReveal).toContain('14 天前');
  });
});
