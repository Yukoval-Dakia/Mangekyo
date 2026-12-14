import { teachingSkillSections } from './skill-content.ts';
import { sanitizeTextbookSections } from './skills/textbook-author-skill.ts';
import { deriveDialoguePacingMode } from '../../modules/learner/views/dialogue-pacing.ts';
import { detectSafetyFallback } from '../../modules/learner/views/autonomy-fading.ts';
import { companionText, composeCompanionDynamicPrompt, selectTeachingSkills } from './teaching-skills.ts';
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

it('连续受挫停追问切换直观锚点，封卷期叠加静默止损分支', () => {
  const safetyFallbackReason = detectSafetyFallback({ localHour: 14, consecutiveFailures: 2 });
  const decision = deriveDialoguePacingMode({ safetyFallbackReason, overriddenByLearner: false });
  expect(decision.mode).toBe('stop_grilling_anchor');
  const signals = { dialoguePacing: 'stop_grilling_anchor' as const, coldStartEmpty: true, hasOldMistake: true };
  expect(selectTeachingSkills(signals).skills.map(skill => skill.id)).toEqual(['master-teacher-craft']);
  const prompt = composeCompanionDynamicPrompt({ signals });
  expect(prompt).toBe([companionText('stop'), companionText('stop-anchor')].join('\n'));
  expect(prompt).not.toContain(companionText('navigator-route'));
  const sealedSignals = { ...signals, sealedAssessment: true };
  expect(selectTeachingSkills(sealedSignals)).toMatchObject({ mode: 'quiet', skills: [] });
  expect(composeCompanionDynamicPrompt({ signals: sealedSignals })).toBe(
    [companionText('stop-sealed'), companionText('stop'), companionText('stop-anchor')].join('\n'),
  );
});

it('MAN-355 accepts both live textbook examples verbatim, including English Sim callbacks', () => {
  const guide = teachingSkillSections('textbook-author-skill')('mkx');
  const examples = guide.match(/^<Stack measure="wide">[^]*?^<\/Stack>|^<Stage viewBox="0 0 480 240">[^]*?^<\/Stage>/gm)!;
  expect(examples).toHaveLength(2);
  const sections = examples.map(source => ({ heading: '条件变化', kind: 'interactive', mkx: { source, fallback: '比较前后变化。' } }));
  const result = sanitizeTextbookSections(sections, new Set(), { minBody: 1, cellMax: 200, sourceMax: 2 });
  expect(result?.map(section => section.mkx?.source)).toEqual(examples);
});
