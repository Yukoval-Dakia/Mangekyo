import { expect, it, vi } from 'vitest';
import { listFactIds, openDurableJobs } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { studioLearner } from '../identity.ts';
import { openOnboarding } from '../onboarding.ts';

const concepts = [
  { key: 'c1', title: '牛顿第二定律', subject: '物理' },
  { key: 'c2', title: '受力图', subject: '物理' },
];
const internalError = '请说明学科评估方式与客观边界。';

it('validates the full generated plan before writing and rolls back an unexpected write failure', { timeout: 30_000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    let invalidConcepts = true;
    const model = 'mock-model';
    const server = await startMockServer((_req, res) => {
      const plan = {
        goalText: '先练会画受力图', campaign: 'sprint', dailyMinutes: 45, disciplines: [{ title: '物理' }],
        concepts: invalidConcepts ? [concepts[0], { ...concepts[1], key: concepts[0]!.key }] : concepts,
      };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const choice = { delta: { role: 'assistant', content: JSON.stringify(plan) }, finish_reason: 'stop' };
      res.end('data: ' + JSON.stringify({ model, choices: [{ index: 0, ...choice }] }) + '\n\ndata: [DONE]\n\n');
    });

    const [plan, content, companion] = await loadStudioTestModules('plan', 'content', 'companion');
    const onWrite = vi.fn();
    const hooks = createStudioCommandHooks({
      afterFactsChanged: async (_tx, _tick, changes) => {
        for (const change of changes) onWrite(change.factType);
        if (changes.some(change => change.factType === 'content.asset')) throw new Error(internalError);
      },
    });
    const loadProvider = async () => mockProviderSettings({ baseUrl: server.origin + '/v1', model, apiKey: 'test' });
    const onboarding = openOnboarding(db, { plan, content, companion }, { loadProvider, hooks });
    const jobs = openDurableJobs(db, { learner: studioLearner, handlers: { onboarding: onboarding.durableHandler() } });
    try {
      const run = async (requestId: string) => {
        const job = await jobs.start('onboarding', { requestId, profileText: '物理，每周日休整', mode: 'auto' });
        const result = await jobs.executeJob(job.id);
        expect(result).toMatchObject({
          status: 'failed', error: { message: '暂时没能准备好学习计划。可以再试一次。', stage: 'writing_workspace' },
        });
        expect(result?.error?.message).not.toContain(internalError);
        const facts = await db.snapshot({ learner: studioLearner }, tx =>
          listFactIds(tx, { types: ['activity.studyGoal', 'plan.rule', 'content.asset'] }));
        expect(facts).toEqual([]);
        expect(await onboarding.status()).toMatchObject({ hasGoal: false, disciplineCount: 0, conceptCount: 0 });
      };
      await run('man269-invalid-plan');
      expect(onWrite).not.toHaveBeenCalled();

      invalidConcepts = false;
      await run('man269-write-error');
      expect(onWrite).toHaveBeenCalledWith('activity.studyGoal');
      expect(onWrite).toHaveBeenCalledWith('plan.rule');
      expect(onWrite).toHaveBeenCalledWith('content.asset');
    } finally {
      jobs.stop();
      await server.close();
    }
  }, { postgres: false }));
