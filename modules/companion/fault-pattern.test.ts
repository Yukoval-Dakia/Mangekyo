import { factId, learnerId, type Revision, type Tick } from '@mangekyo/kernel';
import { describe, expect, it } from 'vitest';
import { formatInhibitionAnchor, INHIBITION_ANCHOR_MAX_CHARS, projectFaultPatterns } from './views/fault-pattern.ts';
import { isLateralIntuitionKind, projectHelpExposure } from '@mangekyo/module-activity/views/help-exposure';
import { helpExposure } from '../activity/views/help-exposure-values.ts';
import { buildFallbackMasterFirst30s, composeConceptualSurgeryPrompt, composeLateralIntuitionPrompt, parseMasterFirst30s, selectTeachingSkills, shouldActivateConceptualSurgery } from '../../executors/teaching/teaching-skills.ts';

const ref = (n: string) => ({ id: factId(n.padStart(26, '0')), rev: 1 as Revision });

describe('MAN-9 FaultPattern, Inhibition Anchors & Master-Teacher Craft', () => {
  it('enforces <= 90 char de-questioned ternary anchors and preserves documented patterns', () => {
    const anchor=formatInhibitionAnchor({lureCue:'第3题里看到推车停下来就觉得没推力所以速度一定立刻归零这种超长诱饵线索描述',holdOldIntuition:'先按住「力是维持运动的原因」这套生活里非常顺手的旧直觉模型不要直接套用',tenSecondCheck:'花十秒钟把地面想象成完全光滑的冰面看看松手后会怎么运动再下结论',});
    expect([...anchor.formatted].length).toBeLessThanOrEqual(INHIBITION_ANCHOR_MAX_CHARS);
    expect(anchor.formatted).not.toContain('第3题');
    expect(anchor.formatted).toMatch(/^\[.+\] → \[.+\] → \[.+\]$/);

    const pattern = { id: 'mc1', conceptId: 'motion', patternKey: 'force_maintains_motion', rule: '总以为力维持运动', backtraces: [{ attemptId: 'a', itemId: 'q1', verdict: 'incorrect' as const }] };
    expect(projectFaultPatterns({ conceptId: 'english', mistakeCrystals: [pattern] })).toEqual([]);
    expect(projectFaultPatterns({ mistakeCrystals: [pattern] })[0]).toMatchObject({
      patternKey: pattern.patternKey, anchor: { holdOldIntuition: pattern.rule }, sources: { backtraceAttemptIds: ['a'] },
    });
  });

  it('records lateral_intuition independently in help-exposure without unlocking vertical spoilers', () => {
    const learner = learnerId(ref('1').id);
    const mount = { activityId: ref('2').id, issuance: ref('3'), item: { itemId: 'q1' } };
    const event = helpExposure({ kind: 'displayed', mount, alsoAppliesTo: [], content: ref('4'), step: { kind: 'lateral_intuition', order: 2 }, learnerRequested: true });
    expect(event.kind === 'displayed' && isLateralIntuitionKind(event.step.kind)).toBe(true);
    const projected=projectHelpExposure({submission:{ref:{learner,...ref('5')},target:mount,cutoff:'10'as Tick},coverage:null,events:[{ref:{learner,...ref('6')},admittedAt:'5'as Tick,value:event}],});
    expect(projected).toMatchObject({ kind: 'exposed', scaffoldTier: 'socratic_nudge' });
    expect(() => helpExposure({ kind: 'displayed', mount, alsoAppliesTo: [], content: ref('4'), step: { kind: 'lateral_intuition', order: 4 } })).toThrow('1 至 3');
  });

  it('gates conceptual-surgery on observed evidence and composes zero-spoiler lateral + Master First-30s craft', () => {
    const unknownComp = { state: 'unknown' as const, competing_models: [], camouflage_zone: false, low_load_passes: 0, high_load_passes: 0, relapse_state: 'unknown' as const, evidence_refs: [] };
    expect(shouldActivateConceptualSurgery(unknownComp)).toBe(false);
    expect(composeConceptualSurgeryPrompt({ conceptTitle: '惯性', competition: unknownComp })).toBeNull();

    const observedComp={...unknownComp,state:'observed'as const,relapse_state:'suppressed_low_load'as const,reason:'relapsed_under_load',competing_models:[{model_id:'aristotle',label:'力维持运动',sprt_state:'dominant'as const,log_likelihood_ratio:2.2,evidence_count:2}],};
    const surgery = composeConceptualSurgeryPrompt({ conceptTitle: '惯性', competition: observedComp });
    expect(surgery).toContain('绝不弹窗');
    expect(selectTeachingSkills({ hasCompetingModel: true }).primary?.id).toBe('conceptual-surgery');
    expect(selectTeachingSkills({ hasCompetingModel: true, sealedAssessment: true }).skills).toEqual([]);
    expect(selectTeachingSkills({ wantsLateralIntuition: true }).primary?.id).toBe('master-teacher-craft');

    const lateral = composeLateralIntuitionPrompt({ channel: 'life_analogy', conceptTitle: '导数', intuitionAnchors: [{ domain: '骑行/跑步配速', metaphor: '配速表读数' }] });
    expect(lateral).toContain('严禁写出本题具体算式');
    expect(lateral).toContain('mount_artifact');
    expect(lateral).toContain('配速表读数');

    const parsed = parseMasterFirst30s({ problem_eye: '看到对称区间立刻检查奇偶性', candidate_openings: ['先拆奇偶项', '再换元化简'], tempting_dead_end: { trap: '直接硬求原函数', retreat_signal: '展开超三行未见化简立即撤退' } });
    expect(parsed?.problemEye).toBe('看到对称区间立刻检查奇偶性');
    expect(buildFallbackMasterFirst30s({ explanation: '先看守恒量。再列能量方程。' })?.candidateOpenings.length).toBeGreaterThan(0);
  });
});
