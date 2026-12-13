import { knowledgeEdgeKinds } from './knowledge-edge.ts';
import { describe, expect, it } from 'vitest';
import {
  MASTERED_BRIDGE_POLICY,
  selectMasteredTransferBridge,
  type MasteredBridgeCandidate,
} from './mastered-transfer-bridge.ts';

const AS_OF = '2026-12-09T05:00:00Z';

function makeCandidate(patch: Partial<MasteredBridgeCandidate> = {}): MasteredBridgeCandidate {
  return {
    edgeId: 'edge-1',
    edgeKind: 'shares_motif',
    targetConceptId: 'c-physics-work',
    targetTitle: '变力做功',
    targetDiscipline: '物理',
    targetForm: 'W = ∫ F(x) dx',
    sourceConceptId: 'c-math-integral',
    sourceTitle: '定积分微元法',
    sourceDiscipline: '数学',
    sourceForm: 'S = ∫ f(x) dx',
    sharedSkeleton: '把连续变化量切分为无限小微元再求和',
    beliefState: 'observed',
    masteryStatus: 'steady',
    masteredAt: '2026-11-05T10:00:00Z',
    purpose: ['storage', 'teaching'],
    provenanceRef: { label: '回看当年原题', ref: 'mkref1.question' },
    ...patch,
  };
}

describe('selectMasteredTransferBridge (MAN-135)', () => {
  it('selects at most 1 observed && steady cross-discipline bridge with quiet 1-line label and zero quiz/mastery writes', () => {
    const bridge = selectMasteredTransferBridge({
      asOfIso: AS_OF,
      candidates: [
        makeCandidate({ edgeId: 'edge-b', sourceTitle: '同科较近旧知', sourceDiscipline: '物理', masteredAt: '2026-11-20T00:00:00Z' }),
        makeCandidate({ edgeId: 'edge-a', sourceTitle: '定积分微元法', sourceDiscipline: '数学', masteredAt: '2026-11-05T00:00:00Z' }),
      ],
    });
    expect(bridge).not.toBeNull();
    expect(bridge!.edgeId).toBe('edge-a');
    expect(bridge!.quietLine).toBe('旧知引桥 · 你至少两周前已掌握《定积分微元法》');
    expect(bridge!.sourceForm).toBe('S = ∫ f(x) dx');
    expect(bridge!.targetForm).toBe('W = ∫ F(x) dx');
    expect(bridge!.sharedCore).toContain('微元');
    expect(bridge!.policy).toEqual(MASTERED_BRIDGE_POLICY);
    expect(bridge!.policy.maxPerPage).toBe(1);
    expect(bridge!.policy.requiresQuiz).toBe(false);
    expect(bridge!.policy.writesMastery).toBe(false);
  });

  it('admits only three verified relation kinds from the knowledge graph contract', () => {
    const allowed = ['shares_motif', 'related_to', 'contrasts_with'];
    const kinds = [...knowledgeEdgeKinds, 'analogous_to', 'isomorphic_to'];
    const matches = kinds.filter(edgeKind => selectMasteredTransferBridge({
      candidates: [makeCandidate({ edgeKind })], asOfIso: AS_OF,
    }));
    expect(matches.sort()).toEqual(allowed.sort());
  });

  it('hard-rejects prior_belief, unknown, weak/fragile/shaky/fading mastery states', () => {
    const rejected = [
      makeCandidate({ beliefState: 'prior_belief', masteryStatus: 'steady' }),
      makeCandidate({ beliefState: 'unknown', masteryStatus: 'steady' }),
      makeCandidate({ beliefState: 'observed', masteryStatus: 'weak' }),
      makeCandidate({ beliefState: 'observed', masteryStatus: 'fragile' }),
      makeCandidate({ beliefState: 'observed', masteryStatus: 'shaky' }),
      makeCandidate({ beliefState: 'observed', masteryStatus: 'fading' }),
      makeCandidate({ beliefState: 'observed', masteryStatus: 'unknown' }),
    ];
    expect(selectMasteredTransferBridge({ asOfIso: AS_OF, candidates: rejected })).toBeNull();
  });

  it('requires different discipline OR >=14 days mastered age', () => {
    const sameDiscRecent = makeCandidate({
      sourceDiscipline: '物理',
      targetDiscipline: '物理',
      masteredAt: '2026-12-03T00:00:00Z',
    });
    expect(selectMasteredTransferBridge({ asOfIso: AS_OF, candidates: [sameDiscRecent] })).toBeNull();

    const sameDiscOld = makeCandidate({
      sourceDiscipline: '物理',
      targetDiscipline: '物理',
      masteredAt: '2026-11-20T00:00:00Z',
    });
    const accepted = selectMasteredTransferBridge({ asOfIso: AS_OF, candidates: [sameDiscOld] });
    expect(accepted).not.toBeNull();
    expect(accepted!.quietLine).toContain('两周前');
  });

  it('applies the exact two-week cutoff and rejects invalid or future evidence', () => {
    const select = (masteredAt: string, sourceDiscipline = '物理') => selectMasteredTransferBridge({
      candidates: [makeCandidate({ masteredAt, sourceDiscipline })], asOfIso: AS_OF,
    });
    expect(select('2026-11-25T05:00:00Z')).not.toBeNull();
    expect(select('2026-11-25T05:00:01Z')).toBeNull();
    expect(select('2026-12-08T05:00:00Z', '数学')).not.toBeNull();
    expect(select('2026-12-10T05:00:00Z', '数学')).toBeNull();
    expect(select('invalid', '数学')).toBeNull();
  });

  it('enforces D06 isolation: zero leakage from save_only, turn_only, ephemeral_24h, or revoked sources', () => {
    const restricted = [
      makeCandidate({ edgeId: 'e1', d06Tier: 'save_only' }),
      makeCandidate({ edgeId: 'e2', d06Tier: 'turn_only' }),
      makeCandidate({ edgeId: 'e3', d06Tier: 'ephemeral_24h' }),
      makeCandidate({ edgeId: 'e4', purpose: ['teaching', 'save_only'] }),
      makeCandidate({ edgeId: 'e5', revoked: true }),
      makeCandidate({ purpose: ['storage'] }),
      makeCandidate({ purpose: undefined }),
      makeCandidate({ purpose: ['teaching', 'turn_only'] }),
      makeCandidate({ purpose: ['teaching', 'ephemeral_24h'] }),
    ];
    expect(selectMasteredTransferBridge({ asOfIso: AS_OF, candidates: restricted })).toBeNull();
  });
});
