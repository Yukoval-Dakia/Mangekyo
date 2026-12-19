import { teachingSkillSections } from './skill-content.ts';
import { sanitizeTextbookSections } from './skills/textbook-author-skill.ts';
import { deriveDialoguePacingMode } from '../../modules/learner/views/dialogue-pacing.ts';
import { detectSafetyFallback } from '../../modules/learner/views/autonomy-fading.ts';
import { selectTeachingSkills, stopCompanionQuestions } from './teaching-skills.ts';
import { createRecoveryGuard, ToolRegistry } from '@mangekyo/executor-agent-platform';
import { executeExternalSourceRead } from './external-source-read-tool.ts';
import { adaptWorkspaceResult } from './learning-tools.ts';
import { createMountGuard } from './mount-guard.ts';
import { runCompanionTurn } from './skills/companion-skill.ts';
import { deps, mockChat, stubCompanionPorts } from './test/chat.ts';
import { expect, it } from 'vitest';
import { goldenPassThreshold, runGoldenRegressions } from './golden-regression.ts';
import { companionScenarios } from './test/golden/companion.ts';
import { scoutScenarios } from './test/golden/scout.ts';
import { toolScenarios } from './test/golden/tools.ts';
import { validateJsonSchemaArgs } from '@mangekyo/contracts/agent-harness';
import { diagramSavePageTool, legacyWorkspaceDefinitions, workspaceDefinitions } from './workspace-tools.ts';
import { resolveSavePageWithCalcArtifacts } from './calc-artifacts.ts';

it('MAN-629 两种教材工具校验操作字段，旧回放保留四种编辑，移块后仍能插图', () => {
  const page = (defs: typeof workspaceDefinitions) => defs.find(d => d.function.name === 'save_page')!;
  const target = 'p', content = '段落';
  const old = [
    { op: 'replace_block', target, content }, { op: 'replace_anchor', target, anchor: '段', content },
    { op: 'insert_after', target, block_id: 'b', content }, { op: 'delete_block', target },
  ];
  const move = { op: 'move_block', target, parent_id: null, before_id: 'a' };
  const insert = { ...move, op: 'insert_block', before_id: null, content };
  const handle = '@calc_plot';
  const expanded = resolveSavePageWithCalcArtifacts({ patch: [move], insert_artifacts: [handle] }, new Map([
    [handle, {
      handle, artifactId: 'diagram1', artifactRev: 1, outputSha256: '0'.repeat(64),
      frozenAtIso: new Date(0).toISOString(),
      producer: 'python_calculation_sandbox', mediaKind: 'png_plot', mediaType: 'image/png', url: '/plot.png',
    }],
  ]));
  expect(expanded.patch).toMatchObject([move, { op: 'insert_after', target, block_id: 'calc-diagram1-0' }]);
  const legacy = page(legacyWorkspaceDefinitions);
  for (const def of [legacy, page(workspaceDefinitions), diagramSavePageTool]) {
    const accepts = (patch: unknown) =>
      validateJsonSchemaArgs(def.function.parameters, { ref: 'page', expected_rev: 1, patch }).ok;
    for (const op of old) expect(accepts([op])).toBe(true);
    for (const patch of [[move], [insert], expanded.patch]) expect(accepts(patch)).toBe(def !== legacy);
    for (const bad of [{ ...move, content }, { ...move, before_id: 0 }, { ...move, op: 'insert_block' }])
      expect(accepts([bad])).toBe(false);
  }
});

it('MAN-569 损坏图解最多一次无工具自修，失败回落文字', async () => {
  const fence = '```', diagram = (line: string) => [fence + 'mkx fallback="斜率变化"', '<State name="x" initial={2}/>', '<Stack><Stage viewBox="0 0 24 24"><Line ' + line + '/></Stage><Slider bind="x" min={0} max={5}/></Stack>', fence].join('\n');
  const bad = diagram('points="0,0 1,2"'), fixed = diagram('x1={0} y1={0} x2={1} y2={x}'), calls = mockChat(({ tools }, round) => round === 0 ? '原文\n' + bad : round === 1 ? (expect(tools ?? []).toHaveLength(0), '替换原文\n' + fixed) : '前言\n' + bad);
  const ok = await runCompanionTurn('给我一张斜率图', [], undefined, { ...deps, tools: { workspace: stubCompanionPorts().openWorkspace() } });
  expect([calls.mock.calls.length, ok.message]).toEqual([2, '原文\n' + fixed]);
  const failed = await runCompanionTurn('解释斜率', [], undefined, { ...deps, tools: { workspace: stubCompanionPorts().openWorkspace() } });
  expect([failed.message, /<Line/.test(failed.message)]).toEqual(['前言\n图解暂时无法显示。斜率变化', false]);
});

it('MAN-566 never resends an unconfirmed external refresh after resume', async () => {
  const args = { source_id: 'source', refresh: true };
  let reads = 0;
  const invoke = async () => {
    const result = await executeExternalSourceRead(args, {
      async read() {
        reads++;
        return { ok: false, kind: 'unconfirmed' };
      },
    }, { step: 1 });
    return { content: JSON.stringify(result) };
  };
  const guard = createRecoveryGuard();
  const first = JSON.parse((await guard.run('external_source_read', args, invoke)).content);
  expect(first).toMatchObject({ code: 'execution_failed', retryable: false });
  expect(first).not.toHaveProperty('next');
  const resumed = createRecoveryGuard(undefined, guard.snapshot());
  await resumed.run('external_source_read', { ...args, block_ids: ['other'] }, invoke);
  expect(reads).toBe(1);
});

it('MAN-566 keeps workspace error codes and permits one crop correction', async () => {
  const guard = createRecoveryGuard();
  const error = (code: string) => adaptWorkspaceResult(JSON.stringify({ ok: false, code, field: 'crop' }), 'open_learning');
  for (const code of ['ambiguous_ref', 'invalid_memory', 'image_unavailable'])
    expect(error(code)).toMatchObject({ code, field: 'crop' });
  const attempts: number[] = [];
  for (const width of [4000, 3000, 2000]) {
    await guard.run('open_learning', { refs: 'image', crop: { width } }, async () => {
      attempts.push(width);
      return { content: JSON.stringify(error('image_unavailable')) };
    });
  }
  expect(attempts).toEqual([4000, 3000]);
});

it('runs Scout, tool and companion golden regressions', async () => {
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
    const saved = guard.recovery.snapshot();
    guard = createMountGuard(new ToolRegistry(), 'current');
    guard.recovery.restore(saved);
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
