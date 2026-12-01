import { expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { factId } from '../../../kernel/src/declarations/ids.ts';
import { AuthoringError } from '../../../executors/teaching/background-llm.ts';
import { TeachingError } from '../../../executors/teaching/provider.ts';
import type { ProviderSettings } from '../../../executors/teaching/provider-settings.ts';
import { questionMetaDraftId, questionStateId } from '../../../modules/content/question-state.ts';
import { stableId, studioLearner } from '../identity.ts';
import { openTransparency } from '../transparency.ts';
import { openKnowledgeMaintenance } from '../research-maintenance.ts';
import { openCarePause } from '../care-pause.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { openTextbook } from '../textbook.ts';
import { loadStudioTestModule, studioTestCommands } from './modules.ts';
import { jsonBody, startStudioHttp } from './fixtures/studio-http.ts';
const provider: ProviderSettings = { baseUrl: 'http://127.0.0.1:3425/v1', model: 'mock-model', protocol: 'openai',
  reasoningEffort: 'low', apiKey: '', activeProviderId: 'mock', providers: [], mcpServers: [], exaApiKey: '', allowSearch: false };

it.skipIf(!testDatabaseUrl)('runs knowledge maintenance host end-to-end on PostgreSQL', () =>
  withLearnerDatabase(studioLearner, async db => {
    const [activity, capture, companion, content, plan] = await Promise.all(['activity', 'capture', 'companion', 'content', 'plan'].map(loadStudioTestModule));
    const { sendAs: send } = studioTestCommands(db, [activity!, capture!, companion!, content!, plan!], 'mt', 'teaching');
    const carePause = openCarePause(db, companion!);
    let agentCalls = 0, gardenAttempts = 0, activeProvider = provider, nextAgentErr: Error | null = null, nextGardenErr: Error | null = null, lastFrom = '';
    let edgeSpec: { kind: 'related_to' | 'prereq_of'; swap?: boolean } = { kind: 'related_to' };
    let onAgentEnter: (() => void) | null = null, agentGate: Promise<void> | null = null;
    const gardenInputs: { questionId: string; explanation?: string | null; answer?: string | null }[] = [];
    const maintenance = openKnowledgeMaintenance(db, { content: content!, activity: activity!, carePause,
      gardenMeta: async input => {
        gardenAttempts += 1;
        if (nextGardenErr) throw nextGardenErr;
        gardenInputs.push(input);
        return { draft: { questionId: input.questionId, rationale: '补齐',
          tags: [{ kind: 'target_skill', term: '极限', scope: 's', source_ref: input.sourceRef ?? '' }], solutions: [],
          hint_ladder: { l1: '先看定义。', l2: '代入。', l3: '夹逼。', source_ref: input.sourceRef ?? '' } },
          usage: { model: 'mock-model', durationMs: 1 } };
      },
      verifyQuestion: async draft => draft.answer === '1'
        ? { status: 'verified', method: 'dual_solve', solverAnswers: ['1', '1'], pythonChecked: false, summary: '双解一致' }
        : { status: 'unverified', method: 'none', solverAnswers: [], pythonChecked: false },
      loadProvider: async () => activeProvider, agent: async (ctx) => {
        onAgentEnter?.(); if (agentGate) await agentGate; if (nextAgentErr) throw nextAgentErr;
        agentCalls += 1;
        const [a, b] = [ctx.concepts[0]?.id, ctx.concepts[1]?.id].filter(Boolean), [fromId, toId] = edgeSpec.swap ? [b, a] : [a, b];
        lastFrom = fromId ?? '';
        const extra = agentCalls === 1 ? { suggestedTextbookUpdates: [{ pageId: factId(stableId('mt', 'tb1')),
            conceptIds: a ? [a] : [], changeSummary: '补易错点', rationale: '高错因率', suggestedAddition: '注意左右极限相等。' }],
          suggestedQuestions: a ? [{ conceptId: a, prompt: '求 x->0 时 sin(x)/x 的极限。', answer: '1',
            explanation: '重要极限。', rationale: '巩固极限' }, { conceptId: a, prompt: '未通过验算的独立题目？',
            answer: '待核', explanation: '不应入库。', rationale: '验算门禁' }] : [] } : {};
        return { proposal: { shouldAct: true, rationale: '发现孤立概念需要连接',
            suggestedEdges: fromId && toId ? [{ fromId, toId, kind: edgeSpec.kind, rationale: '同主题关联' }] : [], suggestedSummaryUpdates: [],
            ...(a ? { suggestedPrepNote: { title: '极限复习单', focusConceptIds: edgeSpec.swap && b ? [a, b] : [a],
              summary: '复习单' + agentCalls, actionSteps: ['打开概念', '练一道题'] } } : {}), ...extra },
          usage: { model: 'mock-model', reportedModel: 'served-model', inputTokens: 200, outputTokens: 80, durationMs: 42 } };
      }, now: () => new Date('2026-11-24T08:00:00+08:00') });
    const { origin, close } = await startStudioHttp(db, { transparency: openTransparency(db), maintenance, carePause });
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(origin + path, body === undefined ? { method } : { method, ...jsonBody(body) });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    try {
      const c1 = factId(stableId('mt', 'c1')), c2 = factId(stableId('mt', 'c2')), tb1 = factId(stableId('mt', 'tb1'));
      await send('activity.saveWorkspaceEntry', 'c1', { id: c1, entry: { kind: 'concept', title: '极限', body: 'lim 定义与几何意义', tags: [], links: [] }, basis: [] });
      await send('activity.saveWorkspaceEntry', 'c2', { id: c2, entry: { kind: 'concept', title: '导数', body: 'f prime x 定义', tags: [], links: [] }, basis: [] });
      await send('content.createTextbookPage', 'tb1', { id: tb1, clientEditSeq: 0, purpose: ['storage', 'teaching'],
        page: { title: '极限讲义', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: '极限定义正文' } }],
          basis: [{ id: c1, rev: 1, epoch: '0', type: 'activity.workspaceEntry' }] } });
      await send('content.createKnowledgeEdge', 'tb1-e', { id: factId(stableId('mt', 'tb1-e')), purpose: 'teaching', edge: { kind: 'explains',
        from: { kind: 'chapter', sourceUse: { id: tb1, rev: 1, accessEpoch: '0' } },
        to: { kind: 'concept', sourceUse: { id: c1, rev: 1, accessEpoch: '0' } },
        sourceUses: [{ id: tb1, rev: 1, accessEpoch: '0' }, { id: c1, rev: 1, accessEpoch: '0' }], scope: '讲义对应' } });
      const settingsId = factId(stableId('research-settings', studioLearner));
      await send('companion.configureResearch', 'research-enabled', { id: settingsId, revision: 0, enabled: true });
      // 园艺回归：rubric 映射 explanation、metaRev 递增二次园艺换新 commandId、读拒 sticky 保护绝不盲调模型。
      const gq = factId(stableId('mt', 'gq'));
      await send('content.saveQuestion', 'gq', { id: gq, purpose: 'teaching', asset: { kind: 'question', title: '园艺题', promptBlockId: 'prompt',
        blocks: [{ id: 'prompt', parentId: null, body: { kind: 'text', text: '求极限。' } },
          { id: 'sol', parentId: null, body: { kind: 'text', text: '答案：1\n解析：夹逼准则。' } }] } });

      const run = await call('POST', '/api/research/maintenance/run');
      expect(run.status).toBe(200);
      expect(run.body).toMatchObject({ ran: true, proposedEdges: 1, proposedTextbookUpdates: 1, authoredQuestions: 1 });
      expect(run.body.prepNoteId).toBeTruthy();
      expect(agentCalls).toBe(1);
      expect(run.body.gardenedQuestionMeta).toBe(1);
      expect(gardenInputs[0]).toMatchObject({ explanation: '夹逼准则。', answer: '1' });

      const ai = await call('GET', '/api/ai/activity');
      expect(ai.status).toBe(200);
      expect((ai.body.pendingProposals as any[]).find(p => p.commandType === 'content.createKnowledgeEdge')).toBeTruthy();
      expect((ai.body.pendingProposals as any[]).find(p => p.commandType === 'content.reviseTextbookPage')).toBeTruthy();
      expect((ai.body.pendingProposals as any[]).find(p => p.commandType === 'content.proposeQuestionMeta')).toBeTruthy();
      expect((ai.body.usage.recentCalls as any[]).some(c => c.label === 'knowledge-maintenance-v1')).toBe(true);
      const prepRow = await db.snapshot({ learner: studioLearner }, async tx => (await tx.query<{ type: string; basis: unknown }>(
        `SELECT f.type, r.data->'basis' AS basis FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         WHERE f.learner_id=$1 AND f.id=$2 AND f.retracted_rev IS NULL`, [tx.learner, run.body.prepNoteId])).rows[0]);
      expect(prepRow?.type).toBe('activity.workspaceEntry');
      expect((prepRow!.basis as any[]).length).toBeGreaterThan(0);

      const t2 = new Date('2026-11-24T10:00:00+08:00');
      activeProvider = { ...provider, baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' };
      edgeSpec = { kind: 'prereq_of' };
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

      // S12: 缺模型/TeachingError 诚实映射到 503/502（非 500）
      activeProvider = { ...provider, baseUrl: '' };
      expect(await call('POST', '/api/research/maintenance/run')).toMatchObject({ status: 503, body: { code: 'model_unavailable', next: 'settings' } });
      activeProvider = provider;
      nextAgentErr = new TeachingError('provider_unavailable', '模型服务不可用');
      expect(await call('POST', '/api/research/maintenance/run')).toMatchObject({ status: 503, body: { code: 'model_unavailable', next: 'settings' } });
      nextAgentErr = new TeachingError('provider_timeout', '模型响应超时');
      expect(await call('POST', '/api/research/maintenance/run')).toMatchObject({ status: 502, body: { code: 'provider_timeout' } });

      await db.query(`UPDATE facts SET purpose=ARRAY['storage'], access_epoch=access_epoch+1 WHERE learner_id=$1 AND id=$2`, [studioLearner, c2]);
      nextAgentErr = null; activeProvider = provider; edgeSpec = { kind: 'prereq_of' };
      let release!: () => void, entered!: () => void;
      const enteredP = new Promise<void>(resolve => { entered = resolve; });
      onAgentEnter = entered; agentGate = new Promise<void>(resolve => { release = resolve; });
      const running = maintenance.run({ force: true });
      await Promise.race([enteredP, running.then(() => { throw new Error('Expected an actual agent call'); })]);
      expect(await maintenance.run({ force: true })).toMatchObject({ ran: false, reason: 'in_progress' });
      onAgentEnter = null; agentGate = null; release();
      expect(await running).toMatchObject({ ran: true, proposedEdges: 0 });
      expect(lastFrom).toBe(c1);
      // metaRev 递增后二次园艺换新 commandId；meta 草稿读拒时 sticky 保护跳过候选。
      const metaCount = () => db.snapshot({ learner: studioLearner }, tx => tx.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM commands WHERE learner_id=$1 AND type='content.proposeQuestionMeta' AND input->'input'->>'id'=$2`,
        [tx.learner, gq])).then(({ rows }) => rows[0]!.count);
      const beforeGarden = await metaCount(), metaId = await questionMetaDraftId({ learner: studioLearner, id: gq, rev: 1 as never });
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
        const row = (await tx.query<Record<string, any>&{data:any}>('SELECT * FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=1', [tx.learner, metaId])).rows[0]!;
        await tx.query('INSERT INTO fact_revs (learner_id,fact_id,rev,data,purpose,sticky,kind,author,command_id,tick) VALUES ($1,$2,2,$3,$4,$5,$6,$7,$8,$9)',
          [tx.learner, metaId, { ...row.data, sticky: true, append_metadata: { tags: [{ kind: 'target_skill', term: '极限', scope: 's',
            source_ref: JSON.stringify({ v: 1, fact: { id: gq, rev: 1, type: 'content.asset' }, anchor: { kind: 'block', blockId: 'prompt' } }) }], solutions: [] } },
          row.purpose, row.sticky, row.kind, row.author, row.command_id, tick]);
        await tx.query('UPDATE facts SET current_rev=2 WHERE learner_id=$1 AND id=$2', [tx.learner, metaId]);
      }));
      await maintenance.run({ force: true });
      expect(await metaCount()).not.toBe(beforeGarden);
      const gqGardened = () => gardenInputs.filter(input => input.questionId === String(gq)).length;
      const gardened = gqGardened();
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async () => {
        await tx.query(`UPDATE fact_revs SET purpose=ARRAY['storage'] WHERE learner_id=$1 AND fact_id=$2`, [tx.learner, metaId]);
        await tx.query(`UPDATE facts SET purpose=ARRAY['storage'] WHERE learner_id=$1 AND id=$2`, [tx.learner, metaId]);
      }));
      await maintenance.run({ force: true });
      expect(gqGardened()).toBe(gardened);
    } finally {
      await close();
    }
  }));

it.skipIf(!testDatabaseUrl)('publishes one grounded live chapter from a storage-scoped goal and fails closed after withdrawal', () =>
  withLearnerDatabase(studioLearner, async db => {
    const [activity, companion, content, plan, capture] = await Promise.all(['activity', 'companion', 'content', 'plan', 'capture'].map(loadStudioTestModule));
    const { sendAs: send } = studioTestCommands(db, [activity!, content!, plan!, capture!], 'mt-bootstrap', 'teaching',
      { crossModuleWrites: {
        'activity.captureTextMaterial': { create: ['activity.textMaterial'] },
        'activity.setWorkspaceTeaching': { set_purpose: ['activity.textMaterial', 'activity.intakeDocument', 'activity.studyGoal', 'plan.organizerTask'] },
      } });
    const carePause = openCarePause(db, companion!);
    const textbook = openTextbook(db, content!, createStudioCommandHooks());
    const observer = openKnowledgeMaintenance(db, { activity: activity!, content: content!, carePause });
    let seen: string[] = [];
    const maintenance = openKnowledgeMaintenance(db, { activity: activity!, content: content!, carePause,
      loadProvider: async () => ({ ...provider, baseUrl: 'https://api.example.com/v1', apiKey: 'test' }),
      agent: async context => {
        seen = context.concepts.map(concept => concept.title);
        const target = context.textbookTarget;
        if (target?.reason === 'goal') expect((await observer.shelf(true)).preparing).toEqual({ title: target.title, reason: 'goal' });
        const page = target && { mode: 'full' as const, title: target.title, conceptIds: [...target.conceptIds],
          sourceIds: [...target.sourceIds], basis: '学习目标' };
        return { proposal: { shouldAct: Boolean(page), rationale: '教材起草', suggestedEdges: [], suggestedSummaryUpdates: [],
          ...(target?.pageId ? { suggestedTextbookUpdates: [{ pageId: target.pageId, changeSummary: '补充例题',
            rationale: '已获准的新材料', suggestedAddition: '在分段点分别求两个极限。' }] } :
            page ? { suggestedTextbookPages: [page, page] } : {}) }, usage: { model: provider.model, durationMs: 1 } };
      },
      authorTextbook: async context => ({
        draft: { mode: 'full', title: context.topic, summary: '可读正文', tags: [], sourceIds: [], sections: [
          { kind: 'overview', heading: '要点', body: '在具体的例子中理解连续性。' },
          { kind: 'pitfall', heading: '易错点', body: '分段点需要核对左右两侧。' },
        ] }, usage: { model: provider.model, durationMs: 1 },
      }),
    });
    const goal = factId(stableId('bootstrap-goal'));
    await send('activity.setStudyGoal', 'goal', { id: goal, data: { text: '复习连续性' } }, 'learner', 'storage');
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
  }));
