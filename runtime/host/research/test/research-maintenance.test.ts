import { expect, it, vi } from 'vitest';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { gatherReinterpretationEvidence, openKnowledgeMaintenance } from '../research-maintenance.ts';

it('MAN-243 用中文权威短名输出重复错因，跳过无效阶段', () => {
  const snapshots = (stages: readonly unknown[]) => new Map(stages.map((errorStage, index) => {
    const id = `attempt-${index}`;
    return [id, {
      ref: { id, rev: 1 }, type: 'activity.workbookAttempt', purpose: ['teaching'],
      value: { feedback: [{ result: 'incorrect', errorStage }] },
    }];
  }));
  const invalid = ['unknown_slug', 'unknown_slug', 'unknown_slug', 'unknown_slug', '', undefined, 'constructor', {}];
  expect(gatherReinterpretationEvidence(snapshots(invalid), 'teaching')).toBeNull();
  const result = gatherReinterpretationEvidence(snapshots([...invalid, 'execution', ' EXECUTION ', 'execution']), 'teaching');
  expect(result?.pattern).toEqual({
    id: 'error-stage:execution', errorStage: 'execution', label: '高频错因阶段：计算与执行', errorStageLabel: '计算与执行',
  });
  expect(result?.attempts.map(row => row.attemptId)).toEqual(['attempt-8', 'attempt-9', 'attempt-10']);
  expect(gatherReinterpretationEvidence(snapshots(['comprehension', 'reading', 'reading']), 'teaching')?.pattern)
    .toMatchObject({ errorStage: 'reading', errorStageLabel: '审题漏条件' });
});

it('同一维护请求只调用一次模型，连续空结果计数不受重放影响，暂停优先于强制执行', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const [activity, content] = await loadStudioTestModules('activity', 'content');
    const { send } = studioTestCommands(db, [activity, content], 'maintenance-empty', 'teaching');
    await send('activity.saveWorkspaceEntry', 'concept', {
      id: stableId('maintenance-topic'), basis: [],
      entry: { kind: 'concept', title: '速度', body: '位移与时间的比值', links: [], tags: [] },
    });
    let paused = false;
    const agent = vi.fn(async () => ({
      proposal: { shouldAct: false, rationale: '无需更新', suggestedEdges: [], suggestedSummaryUpdates: [] },
      usage: { model: 'mock-model', durationMs: 1 },
    }));
    const maintenance = openKnowledgeMaintenance(db, {
      activity, content, agent, carePause: { paused: async () => paused },
      loadProvider: async () => mockProviderSettings({
        id: 'mock', baseUrl: 'http://127.0.0.1:3425/v1', model: 'mock-model', reasoningEffort: 'low', apiKey: '',
      }),
    });
    const run = (requestId: string) => maintenance.run({ requestId, force: true });
    expect(await run('first-run')).toMatchObject({ ran: true, zeroOutputStreak: 1 });
    await run('first-run');
    expect(await run('next-run')).toMatchObject({ ran: true, zeroOutputStreak: 2 });
    paused = true;
    expect(await run('paused-run')).toMatchObject({ ran: false, reason: 'care_paused' });
    expect(agent).toHaveBeenCalledTimes(2);
  }, { postgres: false });
}, 30_000);
