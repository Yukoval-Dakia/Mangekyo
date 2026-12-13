import { describe, expect, it, vi } from 'vitest';
import { listFactIds, listLiveFactRows, openDurableJobs, type Db } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer } from '../../companion/test/fixtures/studio-http.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { assetType, parseAsset } from '@mangekyo/module-content/views/asset-contract';
import { studioLearner } from '../identity.ts';
import { openOnboarding } from '../onboarding.ts';

const profileText = '高二下冲刺期中，主攻物理力学和化学平衡，每天 60 分钟。';
const loaded = loadStudioTestModules('plan', 'content', 'companion', 'learner');
const offline = mockProviderSettings({ baseUrl: '', apiKey: '' });

async function setup(db: Db, loadProvider: () => Promise<ReturnType<typeof mockProviderSettings>>) {
  const [plan, content, companion, learner] = await loaded;
  const authorizeModel = vi.fn(async () => {});
  const onboarding = openOnboarding(db, { plan, content, companion, learner }, { loadProvider, authorizeModel });
  return { onboarding, authorizeModel, handler: onboarding.durableHandler() };
}

describe('MAN-115 一句话目标', () => {
  it('无模型时自动生成起步题，重试复用同一作业，偏好只用于教学且可重复撤回', { timeout: 30_000 }, () =>
    withLearnerDatabase(studioLearner, async db => {
      const { onboarding, authorizeModel, handler } = await setup(db, async () => offline);
      const jobs = openDurableJobs(db, { learner: studioLearner, handlers: { onboarding: handler } });
      const input = { requestId: 'man115-offline', mode: 'auto', profileText, quickPrefs: { subjects: ['物理', '化学'] }, research: true, apiKey: 'ignored' };
      try {
        const job = await jobs.start('onboarding', input);
        expect(job.input).toMatchObject({ profileText, mode: 'offline_manual' });
        expect(job.input).not.toHaveProperty('apiKey');
        expect(job.input).not.toHaveProperty('research');
        const done = await jobs.executeJob(job.id);
        const undo = { undoToken: 'undo-ob-man115-offline' };
        expect(done).toMatchObject({
          status: 'done', result: { ...undo, applied: { disciplineCount: 2, conceptCount: 2, questionCount: 2 } },
        });
        await expect(jobs.start('onboarding', input)).resolves.toMatchObject({ id: job.id, status: 'done', result: done?.result });
        expect(authorizeModel).not.toHaveBeenCalled();
        expect(await onboarding.status()).toMatchObject({ goalText: profileText, hasMemory: true, hasModel: false });
        const preferences = (purpose: string) => db.snapshot({ learner: studioLearner }, tx =>
          listFactIds(tx, { types: ['learner.preference'], purpose }));
        expect(await preferences('teaching')).toHaveLength(1);
        expect(await preferences('background-research')).toEqual([]);
        const undone = await onboarding.undo(undo);
        await expect(onboarding.undo(undo)).resolves.toEqual(undone);
        expect(await onboarding.status()).toMatchObject({ completed: false, hasMemory: false, questionCount: 0 });
      } finally {
        jobs.stop();
      }
    }, { postgres: false }));

  it('有模型时使用真实智能流程，配置在排队后撤销则安全回退', { timeout: 30_000 }, () =>
    withLearnerDatabase(studioLearner, async db => {
      const response = {
        goalText: '物理期中前复习受力分析', disciplines: [{ title: '物理', learningScope: '受力分析', calculatorAllowed: false }],
        concepts: [{ title: '牛顿第二定律', subject: '物理' }], companionMemo: '先画受力图',
      };
      const server = await startMockServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const delta = { role: 'assistant', content: JSON.stringify(response) };
        for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
          res.write('data: ' + JSON.stringify({ model: 'mock-model', choices: [{ index: 0, ...choice }] }) + '\n\n');
        }
        res.end('data: [DONE]\n\n');
      });
      let provider = mockProviderSettings({ baseUrl: server.origin + '/v1', model: 'mock-model', apiKey: 'test' });
      const { onboarding, handler, authorizeModel } = await setup(db, async () => provider);
      const jobs = openDurableJobs(db, { learner: studioLearner, handlers: { onboarding: handler } });
      try {
        const first = await jobs.start('onboarding', { requestId: 'man115-smart', profileText, mode: 'auto' });
        expect(first.input.mode).toBe('llm');
        await expect(jobs.executeJob(first.id)).resolves.toMatchObject({ status: 'done', error: null });
        expect(await onboarding.status()).toMatchObject({
          goalText: response.goalText, disciplineCount: 1, conceptCount: 1, questionCount: 1,
        });
        const assets = await db.snapshot({ learner: studioLearner }, tx => listLiveFactRows(tx, { types: [assetType] }));
        const questions = assets.map(row => parseAsset(row.data)).filter(asset => asset.kind === 'question');
        expect(questions.map(q => q.title)).toEqual(['物理起步摸底']);
        const discipline = assets.map(row => parseAsset(row.data)).find(asset => asset.kind === 'discipline');
        expect(discipline?.discipline_context).toMatchObject({
          learningScope: '受力分析', calculatorAllowed: false,
          assessment: [expect.stringContaining('物理')], boundaries: [expect.stringContaining('物理')],
        });
        await onboarding.undo({ undoToken: 'undo-ob-man115-smart' });
        const queued = await jobs.start('onboarding', { requestId: 'man115-queued', profileText, mode: 'auto' });
        provider = offline;
        await expect(jobs.executeJob(queued.id)).resolves.toMatchObject({ status: 'done', result: { applied: { disciplineCount: 1 } } });
        expect((await onboarding.status()).goalText).toBe(profileText);
        expect(authorizeModel).toHaveBeenCalledTimes(1);
      } finally {
        jobs.stop();
        await server.close();
      }
    }, { postgres: false }));

  it('省略模式时自动选择，显式旧模式不改变语义', async () => {
    let provider = offline;
    const { handler } = await setup({} as Db, async () => provider);
    const prepare = (mode?: string) => handler.prepare!({ profileText, mode });
    expect((await prepare()).input.mode).toBe('offline_manual');
    for (const mode of ['llm', 'smart']) {
      await expect(prepare(mode)).rejects.toMatchObject({ status: 503, responseCode: 'model_unavailable' });
    }
    provider = mockProviderSettings();
    for (const mode of ['llm', 'smart']) expect((await prepare(mode)).input.mode).toBe('llm');
    for (const mode of ['offline_manual', 'manual']) expect((await prepare(mode)).input.mode).toBe('offline_manual');
  });
});
