import { deriveDialoguePacingMode } from '../../modules/learner/views/dialogue-pacing.ts';
import { detectSafetyFallback } from '../../modules/learner/views/autonomy-fading.ts';
import { composeCompanionDynamicPrompt, selectTeachingSkills } from './teaching-skills.ts';
import { expect, it } from 'vitest';
import { goldenPassThreshold, runGoldenRegressions } from './golden-regression.ts';
import { companionScenarios } from './test/golden/companion.ts';
import { scoutScenarios } from './test/golden/scout.ts';
import { toolScenarios } from './test/golden/tools.ts';

it('runs the 15 Scout, 10 tool and 3 companion golden regressions', async () => {
  expect(scoutScenarios).toHaveLength(15);
  expect(toolScenarios).toHaveLength(10);
  expect(companionScenarios).toHaveLength(3);
  const report = await runGoldenRegressions([...scoutScenarios, ...toolScenarios, ...companionScenarios]);
  const failures = report.results.filter(result => !result.passed);
  expect(failures.map(({ scenario, error }) => `${scenario.name}: ${String(error)}`)).toEqual([]);
  expect(report).toMatchObject({ total: 28, passed: 28, repairs: 7 });
  for (const rate of [report.passRate, report.triageRate, report.healingRate])
    expect(rate).toBeGreaterThanOrEqual(goldenPassThreshold);
}, 60_000);

it('连续受挫停追问切换直观锚点', () => {
  const safetyFallbackReason = detectSafetyFallback({ localHour: 14, consecutiveFailures: 2 });
  const decision = deriveDialoguePacingMode({ safetyFallbackReason, overriddenByLearner: false });
  expect(decision.mode).toBe('stop_grilling_anchor');
  const signals = { dialoguePacing: 'stop_grilling_anchor' as const, coldStartEmpty: true, hasOldMistake: true };
  expect(selectTeachingSkills(signals).skills.map(skill => skill.id)).toEqual(['master-teacher-craft']);
  const prompt = composeCompanionDynamicPrompt({ signals });
  expect(prompt).toContain('停止追问，只给 1 个直观锚点');
  expect(prompt).not.toMatch(/第四拍|轻钩子|微冲刺/);
  const sealed = composeCompanionDynamicPrompt({ signals: { ...signals, sealedAssessment: true } });
  expect(sealed).toContain('封卷评估期');
  expect(sealed).toContain('绝不泄露答案');
});
