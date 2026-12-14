import { expect, it } from 'vitest';
import { factId, type Revision } from '../../../../kernel/src/declarations/ids.ts';
import { AuthoringError } from '../../../../executors/teaching/authoring-shared.ts';
import { TeachingError } from '@mangekyo/executor-llm-transport';
import type { ProviderSettings } from '@mangekyo/executor-llm-transport/settings';
import { livingMineTasks } from '../../research/research-maintenance.ts';
import { prepareBook } from '../../knowledge/textbook-publishing.ts';
import { questionMetaDraftId } from '@mangekyo/module-content/views/question-state';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openKnowledgeMaintenance } from '../../research/research-maintenance.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { mockProviderSettings } from './fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';

const provider: ProviderSettings = { ...mockProviderSettings({ id: 'mock', baseUrl: 'http://127.0.0.1:3425/v1', model: 'mock-model', reasoningEffort: 'low', apiKey: '' }), allowSearch: false };

studioPgTest('runs knowledge maintenance host end-to-end on PostgreSQL', async db => {
  const [activity, capture, companion, content, plan] = await loadStudioTestModules('activity', 'capture', 'companion', 'content', 'plan');
  const { sendAs: send } = studioTestCommands(db, [activity, capture, companion, content, plan], 'mt', 'teaching');
  const carePause = openCarePause(db, companion);
  let agentCalls = 0, gardenAttempts = 0, activeProvider = provider, nextAgentErr: Error | null = null, nextGardenErr: Error | null = null, lastFrom = '';
  let edgeSpec: { kind: 'related_to' | 'prereq_of'; swap?: boolean } = { kind: 'related_to' };
  let onAgentEnter: (() => void) | null = null, agentGate: Promise<void> | null = null;
  const gardenInputs: { questionId: string; explanation?: string | null; answer?: string | null }[] = [];
  const maintenance = openKnowledgeMaintenance(db, {
    content, activity, carePause,
    gardenMeta: async input => {
      gardenAttempts += 1; if (nextGardenErr) throw nextGardenErr; gardenInputs.push(input);
      return { draft: { questionId: input.questionId, rationale: '补齐', tags: [{ kind: 'target_skill', term: '极限', scope: 's', source_ref: input.sourceRef ?? '' }], solutions: [], hint_ladder: { l1: '先看定义。', l2: '代入。', l3: '夹逼。', source_ref: input.sourceRef ?? '' } }, usage: { model: 'mock-model', durationMs: 1 } };
    },
    verifyQuestion: async draft => draft.answer === '1'
      ? { status: 'verified', method: 'dual_solve', solverAnswers: ['1', '1'], pythonChecked: false, summary: '双解一致' }
      : { status: 'conflict', method: 'dual_solve', solverAnswers: ['1', '2'], pythonChecked: false },
    loadProvider: async () => activeProvider,
    agent: async ctx => {
      onAgentEnter?.(); if (agentGate) await agentGate; if (nextAgentErr) throw nextAgentErr; agentCalls += 1;
      const [a, b] = [ctx.concepts[0]?.id, ctx.concepts[1]?.id].filter(Boolean), [fromId, toId] = edgeSpec.swap ? [b, a] : [a, b]; lastFrom = fromId ?? '';
      const extra = agentCalls === 1 ? {
        suggestedTextbookUpdates: [{ pageId: factId(stableId('mt', 'tb1')), conceptIds: a ? [a] : [], changeSummary: '补易错点', rationale: '高错因率', suggestedAddition: '注意左右极限相等。' }],
        suggestedQuestions: a ? [{ conceptId: a, prompt: '求 x->0 时 sin(x)/x 的极限。', answer: '1', explanation: '重要极限。', rationale: '巩固极限' }, { conceptId: a, prompt: '未通过验算的独立题目？', answer: '待核', explanation: '不应入库。', rationale: '验算门禁' }] : [],
      } : {};
      return { proposal: { shouldAct: true, rationale: '发现孤立概念需要连接', suggestedEdges: fromId && toId ? [{ fromId, toId, kind: edgeSpec.kind, rationale: '同主题关联' }] : [], suggestedSummaryUpdates: [],
        ...(a ? { suggestedPrepNote: { title: '极限复习单', focusConceptIds: edgeSpec.swap && b ? [a, b] : [a], summary: '复习单' + agentCalls, actionSteps: ['打开概念', '练一道题'] } } : {}), ...extra },
      usage: { model: 'mock-model', reportedModel: 'served-model', inputTokens: 200, outputTokens: 80, durationMs: 42 } };
    },
    now: () => new Date('2026-11-24T08:00:00+08:00'),
  });
  const { origin, close } = await startStudioHttp(db, { transparency: openTransparency(db), maintenance, carePause });
  const call = studioJsonApi<Record<string, any>>(origin, { strict: true });
  try {
    const c1 = factId(stableId('mt', 'c1')), c2 = factId(stableId('mt', 'c2')), tb1 = factId(stableId('mt', 'tb1')), gq = factId(stableId('mt', 'gq'));
    await send('activity.saveWorkspaceEntry', 'c1', { id: c1, entry: { kind: 'concept', title: '极限', body: 'lim 定义与几何意义', tags: [], links: [] }, basis: [] });
    await send('activity.saveWorkspaceEntry', 'c2', { id: c2, entry: { kind: 'concept', title: '导数', body: 'f prime x 定义', tags: [], links: [] }, basis: [] });
    await send('content.createTextbookPage', 'tb1', { id: tb1, clientEditSeq: 0, purpose: ['storage', 'teaching'], page: { title: '极限讲义', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '极限定义正文' } }], basis: [{ id: c1, rev: 1, epoch: '0', type: 'activity.workspaceEntry' }] } });
    await send('content.createKnowledgeEdge', 'tb1-e', { id: factId(stableId('mt', 'tb1-e')), purpose: 'teaching', edge: { kind: 'explains', from: { kind: 'chapter', sourceUse: { id: tb1, rev: 1, accessEpoch: '0' } }, to: { kind: 'concept', sourceUse: { id: c1, rev: 1, accessEpoch: '0' } }, sourceUses: [{ id: tb1, rev: 1, accessEpoch: '0' }, { id: c1, rev: 1, accessEpoch: '0' }], scope: '讲义对应' } });
    await send('companion.configureResearch', 'research-enabled', { id: factId(stableId('research-settings', studioLearner)), revision: 0, enabled: true });
    await send('content.saveQuestion', 'gq', { id: gq, purpose: 'teaching', asset: { kind: 'question', title: '园艺题', promptBlockId: 'prompt', blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: '求极限。' } }, { id: 'sol', parentId: null, body: { kind: 'text', text: '答案：1\n解析：夹逼准则。' } }] } });

    const run = await call('POST', '/api/research/maintenance/run');
    expect(run).toMatchObject({ status: 200, body: { ran: true, proposedEdges: 1, proposedTextbookUpdates: 1, authoredQuestions: 1, gardenedQuestionMeta: 1, prepNoteId: expect.any(String) } });
    expect(agentCalls).toBe(1);
    expect(gardenInputs[0]).toMatchObject({ explanation: '夹逼准则。', answer: '1' });

    const ai = await call('GET', '/api/ai/activity');
    expect(ai.status).toBe(200);
    expect(ai.body.pendingProposals.map((p: { commandType: string }) => p.commandType)).toEqual(['content.reviseTextbookPage']);
    expect((await db.snapshot({ learner: studioLearner }, tx => tx.query<{ n: string }>(`SELECT count(*)::text AS n FROM commands WHERE learner_id=$1 AND type='content.createKnowledgeEdge'`, [tx.learner]))).rows[0]?.n).not.toBe('0');
    expect((ai.body.usage.recentCalls as any[]).some(c => c.label === 'knowledge-maintenance-v1')).toBe(true);
    const prepRow = (await db.snapshot({ learner: studioLearner }, tx => tx.query<{ type: string; basis: unknown }>(`SELECT f.type, r.data->'basis' AS basis FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) WHERE f.learner_id=$1 AND f.id=$2 AND f.retracted_rev IS NULL`, [tx.learner, run.body.prepNoteId]))).rows[0];
    expect(prepRow?.type).toBe('activity.workspaceEntry');
    expect((prepRow!.basis as any[]).length).toBeGreaterThan(0);

    const t2 = new Date('2026-11-24T10:00:00+08:00'); activeProvider = { ...provider, baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' }; edgeSpec = { kind: 'prereq_of' };
    expect(await maintenance.run({ now: () => t2 })).toMatchObject({ ran: true, proposedEdges: 1 });
    expect(agentCalls).toBe(2);
    expect(await maintenance.run({ now: () => new Date(t2.getTime() + 60_000) })).toMatchObject({ ran: false, reason: 'no_maintenance_needed' });
    const attemptsBefore = gardenAttempts;
    nextGardenErr = new AuthoringError('model_unavailable', '模型不可用');
    expect(await maintenance.run({ force: true })).toMatchObject({ ran: true, gardenedQuestionMeta: 0 });
    nextGardenErr = null;
    expect(gardenAttempts).toBeGreaterThan(attemptsBefore);

    await carePause.pause('test-pause', Date.now());
    expect(await call('POST', '/api/research/maintenance/run')).toMatchObject({ status: 200, body: { ran: false, reason: 'care_paused', proposedEdges: 0 } });
    await carePause.resume();

    activeProvider = { ...provider, baseUrl: '' };
    expect(await call('POST', '/api/research/maintenance/run')).toMatchObject({ status: 503, body: { code: 'model_unavailable', next: 'settings' } });
    activeProvider = provider; nextAgentErr = new TeachingError('provider_unavailable', '模型服务不可用');
    expect(await call('POST', '/api/research/maintenance/run')).toMatchObject({ status: 503, body: { code: 'model_unavailable', next: 'settings' } });
    nextAgentErr = new TeachingError('provider_timeout', '模型响应超时');
    expect(await call('POST', '/api/research/maintenance/run')).toMatchObject({ status: 502, body: { code: 'provider_timeout' } });

    await mutateFactAccess(db, c2, { purpose: ['storage'], bumpEpoch: true });
    nextAgentErr = null; activeProvider = provider; edgeSpec = { kind: 'prereq_of' };
    const enteredP = Promise.withResolvers<void>(), releaseP = Promise.withResolvers<void>();
    onAgentEnter = enteredP.resolve; agentGate = releaseP.promise;
    const running = maintenance.run({ force: true });
    await Promise.race([enteredP.promise, running.then(() => { throw new Error('Expected an actual agent call'); })]);
    expect(await maintenance.run({ force: true })).toMatchObject({ ran: false, reason: 'in_progress' });
    onAgentEnter = null; agentGate = null; releaseP.resolve();
    expect(await running).toMatchObject({ ran: true, proposedEdges: 0 });
    expect(lastFrom).toBe(c1);

    const metaCount = () => db.snapshot({ learner: studioLearner }, tx => tx.query<{ count: string }>(`SELECT count(*)::text AS count FROM commands WHERE learner_id=$1 AND type='content.proposeQuestionMeta' AND input->'input'->>'id'=$2`, [tx.learner, gq])).then(({ rows }) => rows[0]!.count);
    const beforeGarden = await metaCount(), metaId = await questionMetaDraftId({ learner: studioLearner, id: gq, rev: 1 as Revision });
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      const row = (await tx.query<Record<string, any> & { data: any }>('SELECT * FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=1', [tx.learner, metaId])).rows[0]!;
      await tx.query('INSERT INTO fact_revs (learner_id,fact_id,rev,data,purpose,sticky,kind,author,command_id,tick) VALUES ($1,$2,2,$3,$4,$5,$6,$7,$8,$9)',
        [tx.learner, metaId, { ...row.data, sticky: true, append_metadata: { tags: [{ kind: 'target_skill', term: '极限', scope: 's', source_ref: JSON.stringify({ v: 1, fact: { id: gq, rev: 1, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' } }) }], solutions: [] } }, row.purpose, row.sticky, row.kind, row.author, row.command_id, tick]);
      await tx.query('UPDATE facts SET current_rev=2 WHERE learner_id=$1 AND id=$2', [tx.learner, metaId]);
    }));
    await maintenance.run({ force: true });
    expect(await metaCount()).not.toBe(beforeGarden);
    const gqGardened = () => gardenInputs.filter(input => input.questionId === String(gq)).length, gardened = gqGardened();
    await db.tx({ learner: studioLearner }, async tx => {
      await tx.query(`UPDATE fact_revs SET purpose=ARRAY['storage'] WHERE learner_id=$1 AND fact_id=$2`, [tx.learner, metaId]);
      await tx.query(`UPDATE facts SET purpose=ARRAY['storage'] WHERE learner_id=$1 AND id=$2`, [tx.learner, metaId]);
    });
    await maintenance.run({ force: true });
    expect(gqGardened()).toBe(gardened);
  } finally { await close(); }
});

studioPgTest('publishes one grounded live chapter from a storage-scoped goal and fails closed after withdrawal', async db => {
  const [activity, companion, content, plan, capture] = await loadStudioTestModules('activity', 'companion', 'content', 'plan', 'capture');
  const { sendAs: send } = studioTestCommands(db, [activity, content, plan, capture], 'mt-bootstrap', 'teaching', {
    crossModuleWrites: { 'activity.captureTextMaterial': { create: ['activity.textMaterial'] },
      'activity.setWorkspaceTeaching': { set_purpose: ['activity.textMaterial', 'activity.intakeDocument', 'activity.studyGoal', 'plan.organizerTask'] } },
  });
  const carePause = openCarePause(db, companion), textbook = openTextbook(db, content, createStudioCommandHooks());
  const observer = openKnowledgeMaintenance(db, { activity, content, carePause });
  let seen: string[] = [];
  const maintenance = openKnowledgeMaintenance(db, {
    activity, content, carePause,
    loadProvider: async () => ({ ...provider, baseUrl: 'https://api.example.com/v1', apiKey: 'test' }),
    agent: async context => {
      seen = context.concepts.map(c => c.title);
      const target = context.textbookTarget;
      if (target?.reason === 'goal') expect((await observer.shelf(true)).preparing).toEqual({ title: target.title, reason: 'goal' });
      const page = target && { mode: 'full' as const, title: target.title, conceptIds: [...target.conceptIds], sourceIds: [...target.sourceIds], basis: '学习目标' };
      return { proposal: { shouldAct: Boolean(page), rationale: '教材起草', suggestedEdges: [], suggestedSummaryUpdates: [],
        ...(target?.pageId ? { suggestedTextbookUpdates: [{ pageId: target.pageId, changeSummary: '补充例题', rationale: '已获准的新材料', suggestedAddition: '在分段点分别求两个极限。' }] }
          : page ? { suggestedTextbookPages: [page, page] } : {}) }, usage: { model: provider.model, durationMs: 1 } };
    },
    authorTextbook: async context => ({ draft: { mode: 'full', title: context.topic, summary: '可读正文', tags: [], sourceIds: [], sections: [
      { kind: 'overview', heading: '要点', body: '在具体的例子中理解连续性。' }, { kind: 'pitfall', heading: '易错点', body: '分段点需要核对左右两侧。' },
    ] }, usage: { model: provider.model, durationMs: 1 } }),
  });
  await send('activity.setStudyGoal', 'goal', { id: factId(stableId('bootstrap-goal')), data: { text: '复习连续性' } }, 'learner', 'storage');
  const concept = async (title: string, purpose: string) => {
    const id = factId(stableId('bootstrap-concept', title));
    await send('activity.saveWorkspaceEntry', title, { id, purpose, entry: { kind: 'concept', title, body: `${title}的定义`, tags: [], links: [] }, basis: [] });
    return id;
  };
  const first = await concept('连续性', 'teaching');
  await concept('极限', 'teaching');
  await concept('禁止发出的存档主题', 'storage');
  await carePause.pause('bootstrap-paused');
  expect((await maintenance.run()).reason).toBe('care_paused');
  expect(seen).toEqual([]);
  await carePause.resume();
  expect(await maintenance.run()).toMatchObject({ ran: true, reason: 'empty_textbook_bootstrap', authoredTextbookPages: 1 });
  expect(seen).not.toContain('禁止发出的存档主题');
  const shelf = () => textbook.list({ learner: studioLearner, shelf: true });
  expect((await shelf()).pages).toMatchObject([{ title: '连续性', updateSource: 'goal', form: 'full' }]);
  expect((await maintenance.run()).authoredTextbookPages).toBe(0);
  expect((await db.query("SELECT id FROM commands WHERE state='proposed'")).rows).toEqual([]);
  expect((await db.query("SELECT id FROM facts WHERE type='content.knowledgeEdge'")).rows).toHaveLength(2);
  const addMaterial = async (title: string) => {
    const id = factId(stableId('bootstrap-material', title));
    await send('activity.captureTextMaterial', title, { id, data: { title, text: '包含跨越分段点的函数。' } }, 'learner', 'storage');
    await send('activity.setWorkspaceTeaching', `grant-${title}`, { id, expectedRev: 1, enabled: true }, 'learner', 'storage');
    return id;
  };
  const material = await addMaterial('连续性作业补充');
  expect(await maintenance.run({ now: () => new Date(Date.now() + 6 * 60_000) })).toMatchObject({ ran: true, proposedTextbookUpdates: 1, authoredTextbookPages: 0 });
  expect((await shelf()).pages).toMatchObject([{ title: '连续性', updateSource: 'material', rev: 2 }]);
  const pageId = (await shelf()).pages[0]!.id;
  await send('content.reviseTextbookPage', 'my-edit', { id: pageId, expectedRev: 2, clientEditSeq: 1,
    edits: [{ kind: 'insert', blockId: 'learner-note', parentId: null, beforeId: null, body: { kind: 'text', text: '我的理解' } }] });
  await addMaterial('连续性补充例题');
  expect(await maintenance.run({ now: () => new Date(Date.now() + 26 * 3_600_000) })).toMatchObject({ proposedTextbookUpdates: 1 });
  expect((await shelf()).pages[0]?.rev).toBe(3);
  expect((await db.query("SELECT id FROM commands WHERE state='proposed' AND type='content.reviseTextbookPage'")).rows).toHaveLength(1);
  expect((await openTransparency(db).aiActivity()).pendingProposals).toEqual([]);
  await send('activity.setWorkspaceTeaching', 'withdraw-material', { id: material, expectedRev: 2, enabled: false }, 'learner', 'storage');
  expect((await shelf()).pages).toEqual([]);
  await send('activity.setWorkspaceTeaching', 'withdraw-concept', { id: first, expectedRev: 1, enabled: false }, 'learner', 'storage');
  expect((await maintenance.run({ now: () => new Date(Date.now() + 40 * 60_000) })).authoredTextbookPages).toBe(0);
  const ac = new AbortController();
  ac.abort();
  expect(await maintenance.run({ signal: ac.signal })).toMatchObject({ ran: false, reason: 'yielded_to_foreground' });
});

studioPgTest('bootstraps fresh summary-less goal via subset proposal and trips circuit breaker on repeated failures', async db => {
  const [activity, companion, content, plan, capture] = await loadStudioTestModules('activity', 'companion', 'content', 'plan', 'capture');
  const { sendAs: send } = studioTestCommands(db, [activity, content, plan, capture], 'mt-deadlock', 'teaching');
  const carePause = openCarePause(db, companion);
  let failAuthor = true;
  const maintenance = openKnowledgeMaintenance(db, {
    activity, content, carePause,
    loadProvider: async () => ({ ...provider, baseUrl: 'https://api.example.com/v1', apiKey: 'test' }),
    agent: async ctx => ({
      proposal: { shouldAct: true, rationale: '子集起草', suggestedEdges: [], suggestedSummaryUpdates: [],
        suggestedTextbookPages: ctx.textbookTarget ? [{ mode: 'full', title: ctx.textbookTarget.title, conceptIds: [ctx.textbookTarget.conceptIds[0]!], sourceIds: [], basis: '目标骨架' }] : [] },
      usage: { model: provider.model, durationMs: 1 },
    }),
    authorTextbook: async ctx => {
      if (failAuthor) throw new AuthoringError('model_failed', '模拟失败');
      return { draft: { mode: 'full', title: ctx.topic, summary: '骨架首版', tags: [], sourceIds: [], sections: [
        { kind: 'overview', heading: '直觉', body: '从图像理解导数变化率。' }, { kind: 'pitfall', heading: '易错', body: '可导必连续但逆命题不成立。' },
      ] }, usage: { model: provider.model, durationMs: 1 } };
    },
  });
  await send('activity.setStudyGoal', 'g1', { id: factId(stableId('dl-goal')), data: { text: '攻克导数' } }, 'learner', 'storage');
  await send('activity.saveWorkspaceEntry', 'c1', { id: factId(stableId('dl-c1')), purpose: 'teaching', entry: { kind: 'concept', title: '导数', body: '导数初步概念', tags: [], links: [] }, basis: [] });
  await send('activity.saveWorkspaceEntry', 'c2', { id: factId(stableId('dl-c2')), purpose: 'teaching', entry: { kind: 'concept', title: '微分', body: '微分初步概念', tags: [], links: [] }, basis: [] });
  const t0 = Date.now();
  const r1 = await maintenance.run({ eventTrigger: 'goal_established', now: () => new Date(t0) });
  expect(r1).toMatchObject({ ran: true, authoredTextbookPages: 0, zeroOutputStreak: 1 });
  expect(r1.failureCodes?.length).toBeGreaterThan(0);
  await maintenance.run({ now: () => new Date(t0 + 11 * 60_000) });
  await maintenance.run({ now: () => new Date(t0 + 35 * 60_000) });
  expect(await maintenance.run({ now: () => new Date(t0 + 120 * 60_000) })).toMatchObject({ ran: false, reason: 'circuit_breaker_open' });
  failAuthor = false;
  await send('activity.setStudyGoal', 'g2', { id: factId(stableId('dl-goal-2')), data: { text: '攻克导数与微分' } }, 'learner', 'storage');
  expect(await maintenance.run({ eventTrigger: 'goal_established', now: () => new Date(t0 + 121 * 60_000) })).toMatchObject({ ran: true, authoredTextbookPages: 1, zeroOutputStreak: 0 });
});

studioPgTest('MAN-278 首批教材失败可见，显式重试穿过两层熔断并保留学科与暂停边界', async db => {
  const [activity, companion, content, plan] = await loadStudioTestModules('activity', 'companion', 'content', 'plan');
  const { sendAs: send } = studioTestCommands(db, [activity, content, plan], 'mt-bootstrap-retry', 'teaching');
  const carePause = openCarePause(db, companion);
  const goal = { id: factId(stableId('retry-goal')), data: { text: '复习动量守恒' } };
  await send('activity.setStudyGoal', 'goal', goal, 'learner', 'storage');
  for (const [title, subject] of [['动量守恒', '物理'], ['免疫调节', '生物'], ['氧化还原', '化学']] as const) {
    await send('activity.saveWorkspaceEntry', title, {
      id: factId(stableId('retry', title)), purpose: 'teaching', basis: [],
      entry: { kind: 'concept', title, body: title + '的定义', tags: ['学科：' + subject], links: [] },
    });
  }
  const observer = openKnowledgeMaintenance(db, { activity, content, carePause });
  const targets: string[][] = [];
  const shelves: Awaited<ReturnType<typeof observer.shelf>>[] = [];
  let attempts = 0;
  const maintenance = openKnowledgeMaintenance(db, {
    activity, content, carePause,
    loadProvider: async () => ({ ...provider, baseUrl: 'https://api.example.com/v1', apiKey: 'test' }),
    agent: async ctx => {
      targets.push([...(ctx.textbookTarget?.conceptIds ?? [])]);
      shelves.push(await observer.shelf(true));
      if (targets.length === 4) throw new AuthoringError('model_failed', '模拟规划失败');
      return {
        proposal: { shouldAct: false, rationale: '首批教材', suggestedEdges: [], suggestedSummaryUpdates: [] },
        usage: { model: provider.model, durationMs: 1 },
      };
    },
    authorTextbook: async ctx => {
      if (++attempts <= 3) throw new AuthoringError('model_failed', '模拟失败');
      return {
        draft: { mode: 'full', title: ctx.topic, summary: '碰撞前后', tags: [], sourceIds: [], sections: [
          { kind: 'overview', heading: '要点', body: '先选择研究对象。' },
          { kind: 'pitfall', heading: '易错', body: '注意动量的方向。' },
        ] },
        usage: { model: provider.model, durationMs: 1 },
      };
    },
  });
  const t = Date.now();
  const retry = (ms: number) => maintenance.run({ retryBootstrap: true, jobId: 'job-278', now: () => new Date(t + ms) });
  expect(await maintenance.run({ now: () => new Date(t) })).toMatchObject({
    reason: 'empty_textbook_bootstrap', failureCodes: ['model_failed'], authoredTextbookPages: 0,
  });
  expect((await observer.shelf(true)).bootstrapFailure).toEqual({ at: new Date(t).toISOString() });
  expect((await observer.shelf(false)).bootstrapFailure).toBeNull();
  expect(await maintenance.run()).toMatchObject({ ran: false, reason: 'no_maintenance_needed' });
  await carePause.pause('pause-retry');
  expect((await observer.shelf(true)).bootstrapFailure).toBeNull();
  expect(await retry(1)).toMatchObject({ ran: false, reason: 'care_paused' });
  await carePause.resume();
  await retry(2);
  await retry(3);
  expect((await observer.shelf(true)).bootstrapFailure).toEqual({ at: new Date(t + 3).toISOString() });
  expect(await maintenance.run()).toMatchObject({ ran: false, reason: 'circuit_breaker_open' });
  expect(await retry(4)).toMatchObject({ ran: false, reason: 'model_failed' });
  expect((await observer.shelf(true)).bootstrapFailure).toEqual({ at: new Date(t + 4).toISOString() });
  expect(await retry(5)).toMatchObject({ ran: true, reason: 'empty_textbook_bootstrap', authoredTextbookPages: 1 });
  expect(targets).toEqual(Array(5).fill([stableId('retry', '动量守恒')]));
  for (const shelf of shelves) expect(shelf).toMatchObject({ preparing: { title: '动量守恒' }, bootstrapFailure: null });
  expect(shelves.at(-1)?.preparing).toMatchObject({ jobId: 'job-278' });
  expect((await observer.shelf(false)).bootstrapFailure).toBeNull();
  expect((await observer.shelf(true)).bootstrapFailure).toBeNull();
  expect(await retry(6)).toMatchObject({ ran: false, reason: 'no_maintenance_needed' });
});

studioPgTest('replays knowledge maintenance idempotently for the same requestId', async db => {
  const [activity, companion, content, plan] = await loadStudioTestModules('activity', 'companion', 'content', 'plan');
  const { send } = studioTestCommands(db, [activity, companion, content, plan], 'mt-retry', 'teaching');
  const carePause = openCarePause(db, companion);
  let agentCalls = 0;
  const maintenance = openKnowledgeMaintenance(db, {
    activity, content, carePause,
    loadProvider: async () => ({ ...provider, baseUrl: 'https://api.example.com/v1', apiKey: 'test' }),
    agent: async ctx => {
      agentCalls += 1;
      const [from, to] = ctx.concepts.map(c => c.id);
      return {
        proposal: {
          shouldAct: Boolean(from && to), rationale: '重试幂等',
          suggestedEdges: from && to ? [{ fromId: from, toId: to, kind: 'related_to' as const, rationale: '同主题关联' }] : [],
          suggestedSummaryUpdates: [],
          ...(from ? { suggestedPrepNote: { title: '复习单', focusConceptIds: [from], summary: '后台维护', actionSteps: ['打开概念'] } } : {}),
        },
        usage: { model: provider.model, durationMs: 1 },
      };
    },
  });
  const c1 = factId(stableId('mt-retry', 'c1')), c2 = factId(stableId('mt-retry', 'c2'));
  await send('activity.saveWorkspaceEntry', 'c1', { id: c1, entry: { kind: 'concept', title: '极限', body: 'lim 定义', tags: [], links: [] }, basis: [] });
  await send('activity.saveWorkspaceEntry', 'c2', { id: c2, entry: { kind: 'concept', title: '导数', body: 'f prime 定义', tags: [], links: [] }, basis: [] });

  const requestId = 'maintenance-retry-1';
  const at = new Date('2026-12-11T08:00:00+08:00');
  const counts = () => db.snapshot({ learner: studioLearner }, async tx => {
    const count = async (sql: string) => Number((await tx.query<{ n: string }>(sql, [tx.learner])).rows[0]?.n);
    return {
      facts: await count('SELECT count(*)::text AS n FROM facts WHERE learner_id=$1'),
      effects: await count('SELECT count(*)::text AS n FROM effects WHERE learner_id=$1'),
      commands: await count('SELECT count(*)::text AS n FROM commands WHERE learner_id=$1'),
    };
  });

  const first = await maintenance.run({ force: true, requestId, now: () => at });
  expect(first).toMatchObject({ ran: true, proposedEdges: 1, prepNoteId: expect.any(String) });
  const afterFirst = await counts();

  const second = await maintenance.run({ force: true, requestId, now: () => at });
  if (second.ran) expect(second).toMatchObject({ proposedEdges: first.proposedEdges, prepNoteId: first.prepNoteId });
  expect(agentCalls).toBe(1);
  expect(await counts()).toEqual(afterFirst);
  const completed = (await db.snapshot({ learner: studioLearner }, tx => tx.query<{ owner_id: string; step_key: string; provider_effect_id: string }>(
    `SELECT owner_id, step_key, provider_effect_id FROM effects WHERE learner_id=$1 AND label='knowledge-maintenance-v1'`, [tx.learner]))).rows;
  expect(completed).toHaveLength(1);
  expect(completed[0]!.owner_id).toBe(completed[0]!.provider_effect_id);
  expect(completed[0]!.step_key).toBe('knowledge-maintenance-v1');
});

it('livingMineTasks respects sticky guardrails and compresses unlocked emergency cards', async () => {
  const id = (k: string) => factId(stableId('addons', k));
  const cS = id('cS'), c5 = id('c5');
  const snapshots = new Map<string, any>([
    [cS, { ref: { id: cS, rev: 1 }, type: 'content.asset', purpose: ['storage'], value: { kind: 'concept', title: '置顶概念' } }],
    [c5, { ref: { id: c5, rev: 1 }, type: 'content.asset', purpose: ['storage'], value: { kind: 'concept', title: '可压缩概念' } }],
    ...['n1', 'n2', 'n3'].map(k => [id(k), { ref: { id: id(k), rev: 1 }, type: 'activity.organizerNote', purpose: ['storage'], value: { title: k, markdown: k, source: { id: cS } } }] as const),
    ...['a1', 'a2', 'a3'].map(k => [id(k), { ref: { id: id(k), rev: 1 }, type: 'activity.workbookAttempt', purpose: ['storage'], value: { feedback: [{ result: 'incorrect', errorStage: 'concept' }] } }] as const),
  ]);
  const locked = livingMineTasks(snapshots, 'storage', new Set([cS, id('a1'), id('a2'), id('a3')]));
  expect(locked.card).toBeUndefined();
  expect(locked.overlay).toBeNull();
  const { card } = livingMineTasks(snapshots, 'storage', new Set());
  expect(card?.candidate.targetId).toBe(cS);
  const book = await prepareBook({
    requestId: card!.key, purpose: 'storage',
    context: {
      hasSufficientBasis: true, topic: card!.candidate.targetTitle,
      witnesses: [{ id: cS, rev: 1, accessEpoch: '0', type: 'content.asset', kind: 'concept', title: '置顶概念' }],
    },
    draft: { mode: 'cheatsheet', title: '考前急救卡', summary: '核心避坑摘要', sections: [
      { heading: '错因坑', kind: 'pitfall', body: '注意极限前提条件。' },
      { heading: '速查单', kind: 'checklist', body: '三步核查极限存在性。' },
    ] },
  });
  expect(book.summary.title).toBe('考前急救卡');
});

studioPgTest('再解读提议只新增分析，拒绝无教学授权、无关目标和改写作答，重放只写一次', async db => {
  const [companion] = await loadStudioTestModules('companion');
  const id = (key: string) => factId(stableId('reinterpret', key));
  const { sendAs } = studioTestCommands(db, [companion], 'reinterpret', 'teaching');
  const attempt = { answers: { q: '3' }, feedback: [{ result: 'incorrect' }] };
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, id('answer'), 'activity.workbookAttempt', attempt, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, id('private'), 'activity.workbookAttempt', attempt, ['storage']);
    await seedStudioFact(tx, tick, id('note'), 'activity.organizerNote', { title: '旧笔记' });
  }));
  const propose = (key: string, attemptId = id('answer'), targetSlot = 'derived_error_analysis') =>
    sendAs('companion.proposeLiveOverlay', key, {
      id: id('proposal'), data: {
        attemptId, targetSlot, content: '建议核对限制条件', rationale: '容易漏读', undo_token: 'undo-reinterp',
        targetLayer: 'live_overlay', provenance: 'system_inference', mutatesFrozenAttempt: false, preservesSticky: true,
        runKey: 'run', createdAt: '2026-12-11T12:00:00.000Z',
      },
    }, 'companion');
  await expect(propose('verdict', id('answer'), 'verdict')).rejects.toThrow('再解读');
  await expect(propose('note', id('note'))).rejects.toThrow('有效作答');
  await expect(propose('private', id('private'))).rejects.toThrow();
  for (let replay = 0; replay < 2; replay++)
    expect(await propose('ok')).toMatchObject({ state: 'done', wrote: [{ id: id('proposal'), rev: 1 }] });
  await expect(propose('overwrite')).rejects.toThrow();
  const { rows } = await db.query(
    `SELECT fact_id, rev, author, data FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2::text[]) ORDER BY author`,
    [studioLearner, [id('answer'), id('proposal')]]);
  expect(rows).toMatchObject([
    { fact_id: id('proposal'), author: 'companion', rev: 1, data: { attemptId: id('answer') } },
    { fact_id: id('answer'), author: 'learner', rev: 1, data: attempt },
  ]);
});
