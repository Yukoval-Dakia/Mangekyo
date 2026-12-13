import { expect } from 'vitest';
import { commandId, listLiveFactRows, openDurableJobs, stableId } from '@mangekyo/kernel/host-api';
import { assetType, parseAsset } from '@mangekyo/module-content/views/asset-contract';
import { configureResearch, researchPurpose } from '@mangekyo/module-companion/views/research';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { openOnboarding } from '../../core/onboarding.ts';
import { settingsId as researchSettingsId } from '../../knowledge/research-settings.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { openWorkspaceAccess } from '../workspace-access.ts';
import { purpose, studioHost, studioLearner } from '../../core/identity.ts';
import { loadStudioTestModules } from './modules.ts';
import { startMockServer, startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { mockProviderSettings } from './fixtures/studio-config.ts';
import { studioPgTest } from './fixtures/studio-pg.ts';

const llmPlan = {
  goalText: '期中进入年级前 15%', campaign: 'sprint', dailyMinutes: 60, companionMemo: '高二物理冲刺力学',
  disciplines: [{ key: '物理', title: '物理', learningScope: '高中物理', mastery: '中档题稳定', assessment: ['限时测'], boundaries: ['不超纲'] }],
  concepts: [
    { key: 'c1', subject: '物理', title: '牛顿第二定律', summary: 'F=ma', semesterTag: '高二下' },
    { key: 'c2', subject: '物理', title: '动能定理', summary: 'W=ΔEk', semesterTag: '高二下' },
  ],
  edges: [{ fromKey: 'c1', toKey: 'c2', kind: 'prereq_of', rationale: '先受力再能量' }],
  starterQuestions: [{
    key: 'q1', subject: '物理', title: '斜面受力', prompt: '求光滑斜面加速度', answer: '$a=g\\sin\\theta$',
    rubric: '受力分解', conceptKeys: ['c1'], difficulty: 'core', rigor: { experiment: null, decimal: null, premises: [] },
  }],
  honestyNote: '常规校历估算。',
};

function mockPlan(response: object) {
  return startMockServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const model = 'mock-model-v2';
    const delta = { role: 'assistant', content: JSON.stringify(response) };
    const usage = { prompt_tokens: 120, completion_tokens: 80 };
    res.write(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
}

studioPgTest('MAN-320 浙江物化生建档后，九张概念卡各自只引用本科的学科资产', async db => {
  const [plan, content, companion, learner] = await loadStudioTestModules('plan', 'content', 'companion', 'learner');
  const curriculum = [
    { key: 'phy', subject: '物理', titles: ['受力分析', '牛顿第二定律', '动能定理'] },
    { key: 'chem', subject: '化学', titles: ['电荷守恒', '物料守恒', '质子守恒'] },
    { key: 'bio', subject: '生物', titles: ['对照实验变量控制', '结果与结论区分', '胰岛素反馈调节'] },
  ];
  const disciplines = curriculum.map(({ key, subject }) => ({ key, title: `高中${subject}（浙江选考）` }));
  const concepts = curriculum.flatMap(({ subject, titles }) => titles.map(title => ({ subject, title })));
  const server = await mockPlan({ disciplines, concepts });
  const onboarding = openOnboarding(db, { plan, content, companion, learner }, {
    loadProvider: async () => mockProviderSettings({ baseUrl: server.origin + '/v1', model: 'mock-model', apiKey: 'test' }),
    authorizeModel: async () => {},
  });
  const jobs = openDurableJobs(db, { learner: studioLearner, handlers: { onboarding: onboarding.durableHandler() } });
  try {
    const job = await jobs.start('onboarding', { requestId: 'man320-sciences', profileText: '浙江高二选考物理、化学、生物', mode: 'llm' });
    await expect(jobs.executeJob(job.id)).resolves.toMatchObject({
      status: 'done', result: { applied: { disciplineCount: 3, conceptCount: 9 } },
    });
    const rows = await db.snapshot({ learner: studioLearner }, tx => listLiveFactRows(tx, { types: [assetType] }));
    const assets = rows.map(row => ({ id: row.id, asset: parseAsset(row.data) }));
    const cards = assets.filter(({ asset }) => asset.kind === 'concept');
    expect(cards).toHaveLength(9);
    for (const { subject, titles } of curriculum) {
      const source = assets.find(({ asset }) => asset.kind === 'discipline' && asset.title === `高中${subject}（浙江选考）`);
      expect(source).toBeDefined();
      for (const title of titles) {
        const card = cards.find(({ asset }) => asset.title === title);
        expect(card?.asset.basis?.map(ref => ref.id), title).toEqual([source!.id]);
      }
    }
  } finally {
    jobs.stop();
    await server.close();
  }
});

studioPgTest('runs onboarding durable job silently, supports 10s idempotent undo, and expires after 10s', async db => {
  const [activity, capture, plan, content, companion, learner] =
    await loadStudioTestModules('activity', 'capture', 'plan', 'content', 'companion', 'learner');
  const mockLlm = await mockPlan(llmPlan);
  let modelEnabled = true, authorizedCalls = 0, nowMs = Date.parse('2026-11-24T08:00:00+08:00');
  const onboarding = openOnboarding(db, { plan, content, companion, learner }, {
    loadProvider: async () => ({ ...mockProviderSettings({ id: 'mock', baseUrl: modelEnabled ? `${mockLlm.origin}/v1` : '', model: 'mock-model', reasoningEffort: 'low', apiKey: 'test' }), allowSearch: false }),
    now: () => new Date(nowMs),
    authorizeModel: async () => { authorizedCalls += 1; },
  });
  let jobs!: ReturnType<typeof openDurableJobs>;
  jobs = openDurableJobs(db, {
    learner: studioLearner,
    handlers: { onboarding: onboarding.durableHandler() },
    dispatcher: {
      dispatch: job => {
        void jobs.executeJob(job.id);
        return Promise.resolve();
      },
    },
  });
  const { origin, close } = await startStudioHttp(db, {
    onboarding, jobs, workbook: openWorkbook(db, activity), transparency: openTransparency(db),
    workspace: openWorkspaceAccess(db, activity, content, capture, plan),
  });
  const api = studioJsonApi<Record<string, any>>(origin, { strict: true });
  const waitJob = async (jobId: string) => {
    let last: unknown;
    for (let i = 0; i < 120; i++) {
      const r = await api('GET', `/api/jobs/${jobId}`);
      const job = r.body.job ?? r.body;
      last = job;
      if (job.status === 'done' || job.status === 'failed') return job;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('job timeout: ' + JSON.stringify(last));
  };
  try {
    expect((await api('GET', '/api/onboarding/status')).body).toMatchObject({ needsOnboarding: true, completed: false, hasModel: true, disciplineCount: 0 });
    modelEnabled = false;
    expect((await api('POST', '/api/jobs', { kind: 'onboarding', requestId: 'ob-503', input: { profileText: '高二物理冲刺', timeZone: 'Asia/Shanghai', mode: 'llm' } }))).toMatchObject({ status: 503, body: { code: 'model_unavailable', next: 'settings' } });
    modelEnabled = true;

    const started = await api('POST', '/api/jobs', { kind: 'onboarding', requestId: 'ob-llm-1', input: { profileText: '高二物理冲刺', timeZone: 'Asia/Shanghai', mode: 'llm' } });
    expect(started.status).toBe(202);
    const done = await waitJob(String(started.body.job.id));
    expect({ status: done.status, error: done.error }).toEqual({ status: 'done', error: null });
    expect(done.result).toMatchObject({ applied: { disciplineCount: 1, conceptCount: 2, questionCount: 1 }, links: { today: '/today' } });
    expect(authorizedCalls).toBe(1);
    expect((await api('GET', '/api/onboarding/status')).body).toMatchObject({ completed: true, needsOnboarding: false, goalText: '期中进入年级前 15%', disciplineCount: 1, conceptCount: 2, questionCount: 1, hasMemory: true });
    await expect(openTransparency(db).aiActivity()).resolves.toMatchObject({ usage: { recentCalls: [expect.objectContaining({ label: 'onboarding-setup', model: 'mock-model-v2' })] } });

    const undoToken = done.result.undoToken as string;
    expect(await api('POST', '/api/onboarding/undo', { undoToken })).toMatchObject({ status: 200, body: { ok: true, status: 'undone' } });
    expect(await api('POST', '/api/onboarding/undo', { undoToken })).toMatchObject({ status: 200, body: { ok: true, status: 'undone' } });
    expect((await api('GET', '/api/onboarding/status')).body).toMatchObject({ completed: false, disciplineCount: 0, conceptCount: 0, questionCount: 0, hasMemory: false });
    const prefRows = (await db.query<{ text: string }>(`SELECT r.data->>'text' AS text FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) WHERE f.learner_id=$1 AND f.type='learner.preference' AND f.retracted_rev IS NULL`, [studioLearner])).rows;
    expect(prefRows).toEqual([]);

    const rerun = await waitJob(String((await api('POST', '/api/jobs', { kind: 'onboarding', requestId: 'ob-llm-2', input: { profileText: '高二物理冲刺', timeZone: 'Asia/Shanghai', mode: 'llm' } })).body.job.id));
    expect({ status: rerun.status, error: rerun.error }).toEqual({ status: 'done', error: null });
    expect((await api('GET', '/api/onboarding/status')).body).toMatchObject({ completed: true, disciplineCount: 1, conceptCount: 2, hasMemory: true });
    expect(await api('POST', '/api/onboarding/undo', { undoToken: rerun.result.undoToken })).toMatchObject({ status: 200, body: { ok: true, status: 'undone' } });
    expect((await api('GET', '/api/onboarding/status')).body).toMatchObject({ completed: false, disciplineCount: 0, conceptCount: 0, hasMemory: false });
    const sendCompanion = studioHost(db).boundHandler([companion], createStudioCommandHooks());
    await expect(sendCompanion({ purpose: researchPurpose, type: configureResearch, id: commandId(stableId('ob-test-res', '1')), input: { id: researchSettingsId, revision: 0, enabled: false } })).resolves.toMatchObject({ wrote: [expect.objectContaining({ id: researchSettingsId, rev: 5 })] });

    const third = await api('POST', '/api/jobs', { kind: 'onboarding', requestId: 'ob-llm-3', input: { profileText: '高二物理冲刺', timeZone: 'Asia/Shanghai', mode: 'llm' } });
    const done3 = await waitJob(String(third.body.job.id));
    expect({ status: done3.status, error: done3.error }).toEqual({ status: 'done', error: null });
    expect((await api('GET', '/api/onboarding/status')).body).toMatchObject({ completed: true, disciplineCount: 1, conceptCount: 2, hasMemory: true });

    const runMath = await waitJob(String((await api('POST', '/api/jobs', { kind: 'onboarding', requestId: 'ob-man-4', input: { profileText: '高二数学', timeZone: 'Asia/Shanghai', mode: 'offline_manual' } })).body.job.id));
    expect({ status: runMath.status, error: runMath.error }).toEqual({ status: 'done', error: null });
    expect(await api('POST', '/api/onboarding/undo', { undoToken: runMath.result.undoToken })).toMatchObject({ status: 200, body: { ok: true, status: 'undone' } });
    const afterUndoPrefs = (await db.query<{ text: string }>(`SELECT r.data->>'text' AS text FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) WHERE f.learner_id=$1 AND f.type='learner.preference' AND f.retracted_rev IS NULL`, [studioLearner])).rows;
    expect(afterUndoPrefs.some(r => r.text === '高二物理冲刺力学')).toBe(true);

    const runChem = await waitJob(String((await api('POST', '/api/jobs', { kind: 'onboarding', requestId: 'ob-man-5', input: { profileText: '高二化学', timeZone: 'Asia/Shanghai', mode: 'offline_manual' } })).body.job.id));
    expect({ status: runChem.status, error: runChem.error }).toEqual({ status: 'done', error: null });

    const dupRun = await waitJob(String((await api('POST', '/api/jobs', { kind: 'onboarding', requestId: 'ob-llm-dup', input: { profileText: '高二物理冲刺', timeZone: 'Asia/Shanghai', mode: 'llm' } })).body.job.id));
    expect({ status: dupRun.status, error: dupRun.error }).toEqual({ status: 'done', error: null });
    expect(await api('POST', '/api/onboarding/undo', { undoToken: dupRun.result.undoToken })).toMatchObject({ status: 200, body: { ok: true, status: 'undone' } });
    expect((await api('GET', '/api/onboarding/status')).body.conceptCount).toBeGreaterThanOrEqual(2);

    nowMs += 11_000;
    expect(await api('POST', '/api/onboarding/undo', { undoToken: done3.result.undoToken })).toMatchObject({ status: 409, body: { code: 'undo_expired' } });
  } finally {
    await close();
    await mockLlm.close();
  }
});
