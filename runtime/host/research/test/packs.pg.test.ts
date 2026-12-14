import { afterAll, expect, vi } from 'vitest';
import {
  factId, listEffectRows, listFactIds, listWorkRows, openDurableJobs, readWork, relayPending, type Revision,
} from '@mangekyo/kernel/host-api';
import { createConnectorRegistry, createCredentialVault, packSource } from '@mangekyo/executor-connectors';
import { openStudioExternalSourceHost } from '../../core/external-source-host.ts';
import { activePacks as catalog } from '@mangekyo/teaching/packs';
import { studioPgTest, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { MAINTENANCE_LABEL, openKnowledgeMaintenance } from '../research-maintenance.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { dispatchPackHooks, hookSlot, onLearningChanges, relayHook } from '../event-hooks.ts';
import { openFacultyBudget } from '../faculty-budget.ts';
import { openResearch } from '../research.ts';
import { schedule_agent_job } from '../schedule-agent-job.ts';

vi.hoisted(() => {
  vi.stubEnv('MANGEKYO_PACK_DIR', new URL('./fixtures/packs', import.meta.url).pathname);
  vi.stubEnv('MANGEKYO_PACK_DISCIPLINE', 'science');
});
afterAll(() => vi.unstubAllEnvs());

studioPgTest('MAN-304 真实事件工作单与冷却同事务，关怀和考前静音，禁止直接写事实', async db => {
  const host = studioHost(db);
  const [companion] = await loadStudioTestModules('companion');
  const care = openCarePause(db, companion);
  const now = Date.now();
  const emit = (at: number) => host.lockedTx(tx => tx.withLearnerWrite(tick =>
    dispatchPackHooks(tx, tick, { event: 'source.ingested', eventTrigger: 'material_ingested', sources: [] }, 1, at)));
  const work = () => host.snapshot(tx => listWorkRows(tx, { slotTypes: [hookSlot] }));
  await care.pause('man304-pause');
  await emit(Date.now());
  expect(await work()).toHaveLength(0);
  await care.resume();
  const facts = () => host.snapshot(tx => listFactIds(tx, {
    types: ['content.asset', 'content.knowledgeEdge', 'activity.workspaceEntry', 'capture.source', 'plan.rule'],
  }));
  const before = await facts();
  const id = factId(stableId('pack-material'));
  const ref = { learner: studioLearner, id, rev: 1 as Revision };
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, id, 'activity.textMaterial', { text: '仅教学的原件' });
    await onLearningChanges(tx, tick, [{ kind: 'create', ref, factType: 'activity.textMaterial' }]);
  }));
  await emit(now + 2 * 3600000);
  expect(await facts()).toEqual(before);
  const rows = await work();
  expect(rows.filter(row => row.slotKey.includes('packRecipe'))).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toContain('仅教学的原件');
  const jobs = openDurableJobs(db, {
    learner: studioLearner, handlers: { research_maintenance: { lane: 'bg-staff-speculative', run: async () => ({}) } },
  });
  const packRecipe = catalog.recipes[0]!.key;
  try {
    await relayPending(db, async (ref, id) => {
      const row = await readWork(db, ref);
      if (row?.slotType === hookSlot) await relayHook(db, jobs, row.slotKey, ref, id);
    });
    const queued = (await jobs.list()).filter(job => job.input?.packRecipe);
    expect(queued).toMatchObject([{ lane: 'bg-staff-speculative', input: { packRecipe, force: false, sources: [{ id }] } }]);
    const date = new Intl.DateTimeFormat('en-CA').format(now + 4 * 3600000);
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, stableId('man304-exam'), 'plan.rule', { kind: 'exam', date, scope: [], weights: [] }, ['storage'])));
    await emit(now + 4 * 3600000);
    expect((await work()).filter(row => row.state === 'ready')).toHaveLength(0);
  } finally {
    jobs.stop();
  }
});

studioPgTest('MAN-304 插件配方共享支出账本，同依据三击后禁止调用', async db => {
  const [activity, companion] = await loadStudioTestModules('activity', 'companion');
  await openResearch(db, activity, companion).configure({
    revision: 0, enabled: true, requestId: 'man304-config', dailyBudgetUsd: 0.1, confirmPaidResearch: true,
  });
  const step = { skillId: catalog.recipes[0]!.skillId, basisDigest: 'paper', signal: new AbortController().signal };
  const reserve = openFacultyBudget(db, 0).reserve;
  const invoke = vi.fn(async () => { await reserve(30000, false); return { proposal: { shouldAct: false } }; });
  for (let i = 0; i < 3; i++) await schedule_agent_job.execute(db, step, invoke);
  await expect(schedule_agent_job.execute(db, step, invoke)).rejects.toMatchObject({ responseCode: 'circuit_breaker_open' });
  expect(invoke).toHaveBeenCalledTimes(3);
  await expect(schedule_agent_job.execute(db, { ...step, basisDigest: 'other' }, invoke))
    .rejects.toMatchObject({ responseCode: 'faculty_budget_exhausted' });
});

studioPgTest('MAN-304 经外源授权、标准 capture.source 命令和撤回链，只保留 storage', async db => {
  const [capture] = await loadStudioTestModules('capture');
  const registry = createConnectorRegistry();
  const declaration = catalog.connectors[0]!;
  const connector = packSource(declaration, createCredentialVault());
  const { root } = await connector.getAuthStatus();
  const verify = vi.fn(async () => 'authorized' as const);
  registry.register({
    ...connector, confirmResourceAccess: verify,
    async fetchSelectionResources({ root, authorize }) {
      await authorize();
      return [{
        resourceId: root.id, title: 'Notes', lastEditedTime: '2026-06-15T12:00:00Z',
        blocks: [{ id: 'body', parentId: null, text: 'Measurements', body: { format: 'text' } }],
      }];
    },
  });
  const external = openStudioExternalSourceHost(db, capture, { registry });
  const mutate = (action: string, input: object) => external.mutate!(declaration.id, action, {
    selectionId: 'pack-docs', deletionWatermark: '0', expectedEpoch: '1', requestId: 'man304-' + action, ...input,
  });
  const grant = { root, recipients: [], expectedEpoch: '0' };
  await expect(mutate('grant', { ...grant, preset: 'learning' })).rejects.toThrow();
  await mutate('grant', { ...grant, preset: 'storage' });
  await mutate('sync', {});
  const [id] = await studioHost(db).snapshot(tx => listFactIds(tx, { types: ['capture.source'], purpose: 'storage' }));
  expect(id).toBeTruthy();
  expect(await external.settings(declaration.id)).toMatchObject({
    selections: [{ sources: [{ id, purpose: ['storage'] }] }],
  });
  const send = vi.fn();
  await external.read!(declaration.id, id!, null, send);
  expect(verify).toHaveBeenCalled();
  await mutate('revoke', {});
  await expect(external.read!(declaration.id, id!, null, send)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});

studioPgTest('MAN-304 后台配方只见教学授权的概念标题，只能待审，不能另写原件或触发园艺', async db => {
  const modules = await loadStudioTestModules('activity', 'companion', 'content', 'plan');
  const [activity, companion, content] = modules;
  const { send } = studioTestCommands(db, modules, 'pack', 'teaching');
  const ids = ['测量', '单位', '仅保存'].map(key => factId(stableId('pack', key)));
  for (const [i, id] of ids.entries()) {
    await send('activity.saveWorkspaceEntry', 'entry-' + i, {
      id, purpose: i < 2 ? 'teaching' : 'storage',
      entry: { kind: 'concept', title: '概念' + i, body: '记录测量结果', tags: [], links: [] }, basis: [],
    });
  }
  const packRecipe = catalog.recipes[0]!.key;
  const gardening = vi.fn(async () => undefined);
  const seen: string[] = [];
  const maintenance = openKnowledgeMaintenance(db, {
    activity, content, carePause: openCarePause(db, companion), silentGardening: gardening,
    loadProvider: async () => mockProviderSettings({ baseUrl: 'https://api.example.com/v1' }),
    agent: async (ctx, options) => {
      seen.push(...ctx.concepts.map(c => c.id));
      for (const concept of ctx.concepts) expect(Object.keys(concept).sort()).toEqual(['id', 'title']);
      expect(JSON.stringify(ctx)).not.toContain('记录测量结果');
      expect(options?.packRecipe).toBe(packRecipe);
      return {
        proposal: {
          shouldAct: true, rationale: '量纲关联', suggestedSummaryUpdates: [],
          suggestedEdges: [{ fromId: ids[0]!, toId: ids[1]!, kind: 'related_to', rationale: '量纲关联' }],
          suggestedPrepNote: { title: '额外写入', focusConceptIds: [ids[0]!], summary: '越权', actionSteps: ['写入'] },
        },
        usage: { model: 'mock-model', durationMs: 1, inputTokens: 80, outputTokens: 24 },
      };
    },
  });
  const run = { packRecipe, eventTrigger: 'material_ingested' as const, requestId: 'recipe-1' };
  expect(await maintenance.run({ ...run, force: true })).toMatchObject({ ran: false, reason: 'basis_stale' });
  expect(await maintenance.run({ ...run, packRecipe: 'stale' })).toMatchObject({ ran: false, reason: 'basis_stale' });
  const result = await maintenance.run(run);
  expect(result).toMatchObject({ ran: true, proposedEdges: 1 });
  expect(seen.sort()).toEqual(ids.slice(0, 2).sort());
  expect(gardening).not.toHaveBeenCalled();
  const history = await studioHost(db).snapshot(tx => listEffectRows(tx, { label: MAINTENANCE_LABEL, state: 'done' }));
  expect(history).toMatchObject([{ result: {
    proposedEdges: 1, zeroOutputStreak: 0, inputTokens: 80, outputTokens: 24, ranAtMs: expect.any(Number),
  } }]);
  expect(await maintenance.run({ ...run, requestId: 'recipe-2' })).toMatchObject({ ran: false, reason: 'no_maintenance_needed' });
  const facts = await studioHost(db).snapshot(tx => listFactIds(tx, { types: ['activity.workspaceEntry', 'content.knowledgeEdge'] }));
  expect([...facts].sort()).toEqual([...ids].sort());
});
