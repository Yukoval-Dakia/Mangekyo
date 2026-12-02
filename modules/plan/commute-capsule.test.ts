import { describe, expect, it } from 'vitest';
import { evaluateCommuteGraduation, generateCommuteCapsules, type CommuteCrystalInput } from './commute-capsule.ts';
const ref = (n: number) => ({ id: `01H0000000000000000000000${n}`, rev: 1, accessEpoch: '1', itemId: `q${n}` });
const crystal = (conceptId: string, n: number, extra?: Partial<CommuteCrystalInput>): CommuteCrystalInput =>
  ({ conceptId, patternKey: `p-${conceptId}`, rule: `易错规律 ${conceptId}`, sourceRefs: Array.from({ length: n }, (_, i) => ref(i + 1)), supersedes: null, ...extra });
describe('commute-capsule', () => {
  it('generates <=3 structured 60s scripts with 5s pause and source anchor', () => {
    const out = generateCommuteCapsules([crystal('c1', 3), crystal('c2', 5), crystal('c3', 4), crystal('c4', 3), crystal('c5', 9, { withdrawn: 'learner' }), crystal('c2', 5)], { conceptTitles: { c2: '电荷守恒' } });
    expect(out.map(s => s.conceptId)).toEqual(['c2', 'c3', 'c1']);
    expect(out[0]!.steps.map(s => [s.phase, s.durationSec])).toEqual([['scenario_cue', 15], ['blind_pause', 5], ['mistake_compare', 30], ['source_anchor', 10]]);
    expect(out[0]!.sourceAnchor).toMatchObject({ factId: ref(5).id, sourceCount: 5 });
  });
  it('suggests graduation only after 2 consecutive independent transfer passes', () => {
    const pass = (attemptId?: string) => ({ attemptId, passed: true, independence: 'independent' as const, novelty: 'transfer' as const });
    expect(evaluateCommuteGraduation([pass('a1'), pass('a1')])).toMatchObject({ suggestGraduation: false, consecutiveIndependentTransferPasses: 1 });
    expect(evaluateCommuteGraduation([pass('a1'), { passed: true, independence: 'assisted', novelty: 'transfer' }, pass('a2')])).toMatchObject({ suggestGraduation: false, consecutiveIndependentTransferPasses: 1 });
    expect(evaluateCommuteGraduation([{ passed: false, independence: 'independent', novelty: 'transfer' }, pass('a1'), { passed: true, independence: 'independent', novelty: 'same' }, pass('a2')])).toMatchObject({ suggestGraduation: true, consecutiveIndependentTransferPasses: 2 });
  });
});
