import { describe, expect, it } from 'vitest';
import { formatInhibitionAnchor, INHIBITION_ANCHOR_MAX_CHARS, projectFaultPatterns } from './views/fault-pattern.ts';

describe('MAN-9 FaultPattern, Inhibition Anchors & Master-Teacher Craft', () => {
  it('enforces <= 90 char de-questioned ternary anchors and preserves documented patterns', () => {
    const anchor = formatInhibitionAnchor({
      lureCue: '第3题里看到推车停下来就觉得没推力所以速度一定立刻归零这种超长诱饵线索描述',
      holdOldIntuition: '先按住「力是维持运动的原因」这套生活里非常顺手的旧直觉模型不要直接套用',
      tenSecondCheck: '花十秒钟把地面想象成完全光滑的冰面看看松手后会怎么运动再下结论',
    });
    expect([...anchor.formatted].length).toBeLessThanOrEqual(INHIBITION_ANCHOR_MAX_CHARS);
    expect(anchor.formatted).not.toContain('第3题');
    expect(anchor.formatted).toMatch(/^\[.+\] → \[.+\] → \[.+\]$/);

    const pattern = {
      id: 'mc1',
      conceptId: 'motion',
      patternKey: 'force_maintains_motion',
      rule: '总以为力维持运动',
      backtraces: [{ attemptId: 'a', itemId: 'q1', verdict: 'incorrect' as const }],
    };
    expect(projectFaultPatterns({ conceptId: 'english', mistakeCrystals: [pattern] })).toEqual([]);
    expect(projectFaultPatterns({ mistakeCrystals: [pattern] })[0]).toMatchObject({
      patternKey: pattern.patternKey, anchor: { holdOldIntuition: pattern.rule }, sources: { backtraceAttemptIds: ['a'] },
    });
  });
});
