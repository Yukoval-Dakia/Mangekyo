import { describe, expect, it } from 'vitest';
import {
  evaluateCommuteGraduation,
  generateCommuteAudioBriefing,
  verbalizeToSpokenChinese,
  type CommuteCrystalInput,
} from './commute-capsule.ts';

const ref = (n: number) => ({ id: `01H0000000000000000000000${n}`, rev: 1, accessEpoch: '1', itemId: `q${n}` });
const crystal = (conceptId: string, n: number, rule: string, extra?: Partial<CommuteCrystalInput>): CommuteCrystalInput => ({
  conceptId, patternKey: `p-${conceptId}`, rule,
  sourceRefs: Array.from({ length: n }, (_, i) => ref(i + 1)), supersedes: null, ...extra,
});

describe('commute-capsule (calm 5-min spoken briefing)', () => {
  it('builds a zero-pressure spoken briefing with zero raw LaTeX and zero blind-quiz pauses', () => {
    const out = generateCommuteAudioBriefing(
      [
        crystal('c1', 3, '计算 $\\frac{\\sqrt{x^2+1}}{\\alpha}$ 时常漏掉 $x_0 \\geq 0$ 条件'),
        crystal('c2', 5, '电荷守恒满足 $\\Sigma q_1 = \\Sigma q_2$ 且 $\\Delta Q \\neq 0$ 必检边界'),
        crystal('c3', 9, '已撤回规则', { withdrawn: 'learner' }),
      ],
      { day: '2026-12-05', goalText: '高二物理期中冲刺', conceptTitles: { c2: '电荷守恒' } },
    );
    expect(out.mode).toBe('calm_spoken_briefing');
    expect(out.zeroPressure).toBe(true);
    expect(out.segments[0]?.kind).toBe('intro');
    expect(out.segments.at(-1)?.kind).toBe('closing');
    const allSpoken = out.segments.map((s) => s.spokenText).join('\n');
    expect(allSpoken).not.toMatch(/[$\\^]/);
    expect(allSpoken).not.toContain('盲答停顿');
    expect(allSpoken).toContain('电荷守恒');
    expect(allSpoken).not.toContain('已撤回规则');
    expect(verbalizeToSpokenChinese('$\\frac{a}{b} + \\sqrt{x^2} \\leq \\pi$')).toContain('b 分之 a');
    expect(verbalizeToSpokenChinese('$\\frac{a}{b} + \\sqrt{x^2} \\leq \\pi$')).not.toMatch(/[$\\^]/);
  });

  it('suggests graduation only after 2 consecutive independent transfer passes', () => {
    const pass = (attemptId?: string) => ({ attemptId, passed: true, independence: 'independent' as const, novelty: 'transfer' as const });
    expect(evaluateCommuteGraduation([pass('a1'), pass('a1')])).toMatchObject({ suggestGraduation: false, consecutiveIndependentTransferPasses: 1 });
    expect(evaluateCommuteGraduation([pass('a1'), { passed: true, independence: 'assisted', novelty: 'transfer' }, pass('a2')])).toMatchObject({ suggestGraduation: false, consecutiveIndependentTransferPasses: 1 });
    expect(evaluateCommuteGraduation([{ passed: false, independence: 'independent', novelty: 'transfer' }, pass('a1'), { passed: true, independence: 'independent', novelty: 'same' }, pass('a2')])).toMatchObject({ suggestGraduation: true, consecutiveIndependentTransferPasses: 2 });
  });
});
