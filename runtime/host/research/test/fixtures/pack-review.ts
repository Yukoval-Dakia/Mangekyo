import { expect, vi } from 'vitest';
import { factId, listEffectRows, listFactIds, type Db } from '@mangekyo/kernel/host-api';
import type { MaintenanceEventTrigger } from '@mangekyo/module-plan/views/maintenance-policy';
import { mockProviderSettings } from '../../../companion/test/fixtures/studio-config.ts';
import { loadStudioTestModules, studioTestCommands } from '../../../companion/test/modules.ts';
import { openCarePause } from '../../../core/care-pause.ts';
import { stableId, studioHost } from '../../../core/identity.ts';
import { MAINTENANCE_LABEL, openKnowledgeMaintenance } from '../../research-maintenance.ts';
import type { AgentSource } from '../../schedule-agent-job.ts';

export async function verifyPackReview(db: Db, trigger: {
  packRecipe: string; eventTrigger: MaintenanceEventTrigger; sources?: readonly AgentSource[];
}) {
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
  const { packRecipe } = trigger;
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
  const run = { ...trigger, requestId: 'recipe-1' };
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
}
