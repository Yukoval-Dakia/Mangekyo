import { teachingSkillSections } from './skill-content.ts';
import { sanitizeTextbookSections } from './skills/textbook-author-skill.ts';
import { deriveDialoguePacingMode } from '../../modules/learner/views/dialogue-pacing.ts';
import { detectSafetyFallback } from '../../modules/learner/views/autonomy-fading.ts';
import { selectTeachingSkills, stopCompanionQuestions } from './teaching-skills.ts';
import { ToolRegistry } from '@mangekyo/executor-agent-platform';
import { createMountGuard } from './mount-guard.ts';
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
  expect(stopCompanionQuestions(signals)).toBe(true);
  const sealedSignals = { ...signals, sealedAssessment: true };
  expect(selectTeachingSkills(sealedSignals)).toMatchObject({ mode: 'quiet', skills: [] });
  expect(stopCompanionQuestions({ sealedAssessment: true })).toBe(true);
});

it('MAN-381 只接受本轮可操作的挂载，拒绝旧回执和空结果，两个入口共用失败上限', () => {
  let guard = createMountGuard(new ToolRegistry(), 'current');
  const offered = ['ask_learner', 'mount_artifact'];
  const state = () => guard.capabilities(offered, false);
  const result = (data: unknown, name = 'mount_artifact') =>
    guard.transformToolResult(name, { action: 'mount_artifact' }, { content: JSON.stringify(data), summary: '' });
  expect(guard.capabilities([], false)).toMatchObject({ canAsk: false, canMount: false, latestMount: 'none', stopQuestions: false });
  const mounted = { turnId: 'current', state: 'done', mountId: 'm', actions: ['submit'] };
  result({ ok: true, data: mounted });
  expect(state()).toMatchObject({ latestMount: 'actionable', actions: ['submit'] });
  result({ ok: false, code: 'invalid_args' }, 'ask_learner');
  expect(state()).toMatchObject({ latestAsk: 'failed', latestMount: 'actionable', actions: ['submit'] });
  result({ ok: true, outcome: 'correct' }, 'ask_learner');
  expect(state()).toMatchObject({ latestAsk: 'answered', latestMount: 'unknown', actions: [] });
  result({ ...mounted, actions: [] });
  expect(state()).toMatchObject({ latestMount: 'display', actions: [] });
  const schemaRegistry = new ToolRegistry();
  schemaRegistry.register({
    name: 'mount_artifact', description: 'mount', access: 'serial', label: 'mount', async execute() { return { content: '{}' }; },
    parameters: { type: 'object', properties: { view: { type: 'object', required: ['version'], properties: { version: { const: 1 } } } } },
  });
  guard = createMountGuard(schemaRegistry, 'current');
  result({ ok: true, outcome: 'correct' }, 'ask_learner');
  expect(state()).toMatchObject({ latestAsk: 'answered', latestMount: 'unknown', actions: [] });
  const firstFail = guard.transformToolResult('mount_artifact', { view: { layout: 'secret-value' } }, {
    content: JSON.stringify({ ok: false, code: 'invalid_args', field: 'view.version' }), summary: '',
  });
  expect(firstFail.isError).toBe(true);
  expect(firstFail.content).not.toContain('secret-value');
  expect(JSON.parse(firstFail.content).corrections).toEqual([
    { field: 'view.version', expected: 1, missing: true },
    { field: 'view.layout', expected: { unexpected: true, allowed: ['version'] }, missing: false },
  ]);
  expect(state()).toMatchObject({ canMount: true, latestMount: 'failed' });
  const invalid = result({ ok: false, code: 'invalid_args', field: 'view.id' }, 'manage_activity');
  expect(JSON.parse(invalid.content)).toMatchObject({ ok: false, retryable: false, mountFailures: 2 });
  expect(state()).toMatchObject({ canMount: false, canAsk: true, latestMount: 'failed' });
  const blockedRetry = JSON.parse(result({ ok: false, code: 'access_revoked' }, 'manage_activity').content);
  expect(blockedRetry).toMatchObject({ code: 'limit_exceeded', retryable: false, mountFailures: 2 });
  expect(blockedRetry.selfHeal).toBeUndefined();
  for (const response of [
    { ok: false, code: 'access_revoked' }, { ok: true, data: { state: 'proposed' } },
    { ok: false, code: 'invalid_args', retryable: false }, { ok: false, code: 'partial_success' },
    { ...mounted, turnId: 'old' }, { ok: true, data: {} }, { ok: false, code: 'execution_failed' },
  ]) {
    guard = createMountGuard(new ToolRegistry(), 'current');
    result(mounted);
    expect(JSON.parse(result(response).content)).toMatchObject({ ok: false, retryable: false });
    expect(result(mounted, 'manage_activity').isError).toBe(true);
    expect(state()).toMatchObject({ canMount: false, actions: [] });
  }
  guard = createMountGuard(new ToolRegistry(), 'current');
  result({ ok: true, outcome: 'skipped' }, 'ask_learner');
  for (const name of ['mount_artifact', 'manage_activity']) {
    const blocked = JSON.parse(result({ ok: false, code: 'access_revoked' }, name).content);
    expect(blocked).toMatchObject({ ok: false, retryable: false, skippedBy: 'learner', questionClosed: true });
    expect(blocked.selfHeal).toBeUndefined();
    expect(state()).toMatchObject({ latestMount: 'unknown', actions: [], canMount: false });
  }
  expect(state()).toMatchObject({ canAsk: false, stopQuestions: true, latestAsk: 'skipped' });
});

it('MAN-355 accepts both live textbook examples verbatim, including English Sim callbacks', () => {
  const guide = teachingSkillSections('textbook-author-skill')('mkx');
  const examples = guide.match(/^<Stack measure="wide">[^]*?^<\/Stack>|^<Stage viewBox="0 0 480 240">[^]*?^<\/Stage>/gm)!;
  expect(examples).toHaveLength(2);
  const sections = examples.map(source => ({ heading: '条件变化', kind: 'interactive', mkx: { source, fallback: '比较前后变化。' } }));
  const result = sanitizeTextbookSections(sections, new Set(), { minBody: 1, cellMax: 200, sourceMax: 2 });
  expect(result?.map(section => section.mkx?.source)).toEqual(examples);
});
