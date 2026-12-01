import { expect } from 'vitest';
import { createCommandReadContext } from '../../../kernel/src/commands/reads.ts';
import { commandId, factId, type FactId, type Revision } from '../../../kernel/src/declarations/ids.ts';
import { intakeConceptId, intakeQuestionId } from '../../../modules/content/intake-question-bank.ts';
import { buildNodePracticeInput } from '../../../modules/activity/node-practice-candidates.ts';
import { checkQuestionTeachingSources, questionAsset, questionPrompt } from '../../../modules/content/asset.ts';
import { readAuthorizedKnowledgeGraph } from '../../../modules/content/knowledge-graph-overview.ts';
import { selectQuestionsForConceptNode } from '../../../modules/plan/node-practice.ts';
import { projectQuestionPrompt } from '../../../modules/content/question-verification.ts';
import { stableId, studioLearner } from '../identity.ts';
import { intakeWriteTargets } from '../intake.ts';
import { createKnowledgeGraphAccess } from '../knowledge-graph.ts';
import { isCanonicalEvidenceSlice } from '../../../executors/python-deriver/schema.ts';
import { openIqdb, selectionEvidenceRows } from '../iqdb.ts';
import { openWorkbook } from '../workbook.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { readVerificationContext, readyVerification, seedVerification } from './fixtures/question-verification.ts';
import { questionAssessmentContract, simpleQuestionAsset, studioPgTest } from './fixtures/studio-pg.ts';

studioPgTest('authorizes an intake suite stem and sources with each selected child', async store => {
    const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
    const hooks = createStudioCommandHooks();
    const { send } = studioTestCommands(store, [activity!, capture!, content!], stableId, 'storage', { hooks, crossModuleWrites: intakeWriteTargets });
    const materialId = factId(stableId('suite-material')), intakeId = factId(stableId('intake-document', materialId));
    await send('activity.captureIntake', 'activity.captureIntake', { materialId, intakeId, title: '拍卷',
      original: { name: 'a.txt', mediaType: 'text/plain', size: 4, sha256: 'a'.repeat(64) },
      extraction: { status: 'ok', method: 'utf8', text: '已知 x=2', error: null, warnings: [], pages: null, truncated: false, characterCount: 6 } });
    const parts = [
      { partId: 'a', label: '(1)', prompt: '求 x+1' }, { partId: 'b', label: '(2)', prompt: '求 x+2' },
      { partId: 'c', label: '(3)', prompt: '求 x+3' },
    ];
    await send('content.confirmIntakeQuestions', 'content.confirmIntakeQuestions', { confirmedByLearner: true, materialId, expectedMaterialRev: 1, purpose: 'storage',
      linkConcepts: true, items: ['suite', 'edited'].map(draftId => ({ draftId, title: '组合题', stem: '已知 x=2', parts, conceptTags: ['代入'] })) });
    const parentId = await intakeQuestionId(materialId, 'suite');
    const conceptId = await intakeConceptId('代入');
    const [first, second, editedChild] = await Promise.all(['a', 'b', 'c'].map(part => intakeQuestionId(materialId, 'suite', part)));
    const iqdb = openIqdb(store, false, openWorkbook(store, activity!).issueBank, content!, hooks, activity!, capture!);
    await expect(iqdb.setTeaching(first!, { requestId: 'suite-denied', expectedRev: 1, allowed: true })).rejects.toMatchObject({ status: 409 });
    await send('content.correctQuestion', 'content.correctQuestion', { id: await intakeQuestionId(materialId, 'edited'), expectedRev: 1,
      patch: { prompt: { block_id: 'prompt', anchor: 'x=2', replacement: 'x=4' } } });
    await expect(iqdb.setTeaching(await intakeQuestionId(materialId, 'edited', 'a'), {
      requestId: 'suite-stale-parent', expectedRev: 1, allowed: true, includeSourceMaterial: true,
    })).rejects.toMatchObject({ status: 409 });
    await store.snapshot({ learner: studioLearner }, async tx => {
      const read = createCommandReadContext(tx, 'storage');
      for (const id of [parentId, materialId, intakeId]) expect((await read.fact(id, { mode: 'following' })).purpose).toEqual(['storage']);
    });
    await send('content.correctQuestion', 'edit-child-prompt', { id: editedChild!, expectedRev: 1,
      patch: { prompt: { block_id: 'prompt', anchor: 'x+3', replacement: 'x^3' } } });
    for (const id of [first!, second!]) {
      const granted = await iqdb.setTeaching(id, { requestId: 'suite-grant', expectedRev: 1, allowed: true, includeSourceMaterial: true });
      expect(granted).toMatchObject({ teachingAuthorized: true, sourceMaterialAuthorized: true, changed: true });
      await store.snapshot({ learner: studioLearner }, async tx => {
        const read = createCommandReadContext(tx, 'teaching'), asset = questionAsset((await read.fact(id, { mode: 'following' })).value);
        await checkQuestionTeachingSources(read, asset);
        expect(await projectQuestionPrompt(read, asset)).toMatchObject({ kind: 'ready', content: {
          sharedMaterials: [{ source: { id: parentId }, pieces: [{ text: '已知 x=2' }] }],
        } });
        expect((await read.fact(materialId, { mode: 'following' })).purpose).toContain('teaching');
        expect((await read.fact(intakeId, { mode: 'following' })).purpose).toContain('teaching');
        const ids = id === first ? [first!] : [first!, second!];
        const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, 'teaching'));
        expect(graph.questionConceptLinks.map(link => link.questionId).sort()).toEqual([...ids].sort());
        expect(graph.questionConceptLinks.every(link => link.conceptId === conceptId)).toBe(true);
        expect(graph.edges.filter(edge => edge.kind === 'part_of').map(edge => edge.fromId).sort()).toEqual([...ids].sort());
        const readableQuestions = await Promise.all(ids.map(async questionId => {
          const fact = await read.fact(questionId, { mode: 'following' });
          return { id: questionId, rev: fact.ref.rev, kind: 'content.asset' as const, prompt: questionPrompt(questionAsset(fact.value)) };
        }));
        const practice = buildNodePracticeInput({ graph, nodeId: conceptId, masteryByConcept: new Map(), attempts: [], readableQuestions });
        expect(practice.candidates).toEqual(expect.arrayContaining(ids.map((questionRef, index) =>
          expect.objectContaining({ questionRef, parentQuestionRef: parentId, partOrder: index + 1 }))));
        expect(selectQuestionsForConceptNode(practice)).toMatchObject({ questionRefs: ids });
      });
    }
    await iqdb.setTeaching(editedChild!, { requestId: 'suite-edited-child', expectedRev: 2, allowed: true, includeSourceMaterial: true });
    await store.snapshot({ learner: studioLearner }, async tx => {
      const read = createCommandReadContext(tx, 'teaching');
      const graph = await readAuthorizedKnowledgeGraph(tx, createKnowledgeGraphAccess(tx, read, 'teaching'));
      expect(graph.questionConceptLinks.map(link => link.questionId)).not.toContain(editedChild);
      expect(graph.edges.map(edge => edge.fromId)).not.toContain(editedChild);
    });
});

studioPgTest('shows storage questions without weakening teaching admission', async db => {
    const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
    const { handle, send } = studioTestCommands(db, [activity!, capture!, content!], 'iqdb-visibility', 'storage', {
      crossModuleWrites: { ...intakeWriteTargets, 'activity.setWorkspaceTeaching': { set_purpose: ['activity.textMaterial', 'activity.intakeDocument'] } },
    });
    const materialId = factId(stableId('iqdb-material'));
    const intakeId = factId(stableId('intake-document', materialId));
    await send('activity.captureIntake', 'capture', { materialId, intakeId, title: '拍卷', original: { name: 'a.txt', mediaType: 'text/plain', size: 4, sha256: 'a'.repeat(64) }, extraction: { status: 'ok', method: 'utf8', text: 'storage 题干', error: null, warnings: [], pages: null, truncated: false, characterCount: 10 } });
    await send('content.confirmIntakeQuestions', 'question', { confirmedByLearner: true, materialId, expectedMaterialRev: 1, purpose: 'storage', items: [{ draftId: 'd1', title: '资产题', stem: 'storage 题干' }] });
    const questionId: FactId = await intakeQuestionId(materialId, 'd1');
    const wb = openWorkbook(db, activity!); let llmCalls = 0;
    const iqdb = openIqdb(db, false, wb.issueBank, content!, createStudioCommandHooks(), activity!, capture!, { savePaper: wb.save,
      loadProvider: async () => ({ baseUrl: 'http://127.0.0.1:3425/v1', model: 'm', protocol: 'openai', reasoningEffort: 'low', apiKey: '',
        activeProviderId: 'm', providers: [], mcpServers: [], exaApiKey: '', allowSearch: false }),
      authorQuestions: async () => (llmCalls += 1, { questions: [{ mode: 'mistake_variant', title: '变式',
        prompt: `若 f(x)=${llmCalls + 2}x，求 x->1 极限。`, answer: String(llmCalls + 2), explanation: '代入连续函数。', rubric: ['代入'], difficulty: 'standard',
        hints: ['看连续性', '代入 x=1', '计算得 3'], conceptIds: [], sourceIds: [],
        verification: { status: 'verified', method: 'dual_solve_and_python', pythonChecked: true, solverAnswers: ['3', '3'] } }],
      usage: { model: 'm', durationMs: 1 } }) });
    const { origin: base, close } = await startStudioHttp(db, { iqdb });
    const getQuestions = async () => await (await fetch(`${base}/api/iqdb/questions`)).json() as { questions: { id: string; rev: number; teachingAuthorized: boolean }[] };
    const api = studioJsonApi<Record<string, unknown>>(base, { strict: true });
    const post = (path: string, input: unknown) => api('POST', path, input);
    const putTeaching = (input: unknown) => api('PUT', `/api/iqdb/questions/${questionId}/teaching`, input);
    try {
      let listed = await getQuestions();
      expect(listed.questions).toContainEqual(expect.objectContaining({ id: questionId, rev: 1, teachingAuthorized: false }));
      const auto = await post('/api/iqdb/proposals', { requestId: 'auto-refs-0001', need: 'storage', durationMinutes: 10, coverage: [] });
      expect(auto.status).toBe(201);
      expect(auto.body).toMatchObject({ questionRefs: [], gaps: expect.arrayContaining(['no_matching_question']) });
      const explicit = await post('/api/iqdb/proposals', { requestId: 'explicit-refs01', need: 'storage', durationMinutes: 10, coverage: [], questionRefs: [{ id: questionId, rev: 1 }] });
      expect(explicit.status).toBe(201);
      expect(explicit.body).toMatchObject({ questionRefs: [], gaps: expect.arrayContaining(['question_unavailable']) });
      expect(await post('/api/iqdb/papers', { requestId: 'paper-source-001', sourceRef: { id: questionId, rev: 1 } })).toHaveProperty('status', 409);
      const denied = await putTeaching({ requestId: 'grant-00001', expectedRev: 1, allowed: true });
      expect(denied.status).toBe(409);
      expect((await putTeaching({ requestId: 'source-stale', expectedRev: 2, allowed: true, includeSourceMaterial: true })).status).toBe(409);
      expect(await db.snapshot({ learner: studioLearner }, tx => tx.query<{ purpose: string[] }>('SELECT purpose FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, materialId]))).toMatchObject({ rows: [{ purpose: ['storage'] }] });
      const linked = await putTeaching({ requestId: 'source-grant', expectedRev: 1, allowed: true, includeSourceMaterial: true });
      expect(linked.status).toBe(200);
      expect(linked.body).toMatchObject({ teachingAuthorized: true, changed: true, sourceMaterialAuthorized: true });
      const granted = await db.snapshot({ learner: studioLearner }, tx => tx.query<{ id: FactId; purpose: string[] }>('SELECT id, purpose FROM facts WHERE learner_id=$1 AND id=ANY($2)', [studioLearner, [materialId, intakeId]]));
      expect(granted.rows.map(row => row.purpose.includes('teaching'))).toEqual([true, true]);
      listed = await getQuestions();
      expect(listed.questions).toContainEqual(expect.objectContaining({ id: questionId, rev: 2, teachingAuthorized: true }));
      const taughtMaterial = await db.snapshot({ learner: studioLearner }, tx => tx.query<{ rev: number }>('SELECT current_rev AS rev FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, materialId])).then(({ rows }) => rows[0]!.rev);
      await send('content.saveQuestion', 'taught-question', { id: factId(stableId('iqdb-taught')), purpose: 'storage', asset: {
        ...simpleQuestionAsset('授权题', '可授权题干'), basis: [{ id: materialId, rev: taughtMaterial, epoch: '1', type: 'activity.textMaterial' }] } });
      const taughtId = factId(stableId('iqdb-taught'));
      const grant = await api('PUT', `/api/iqdb/questions/${taughtId}/teaching`, { requestId: 'grant-00002', expectedRev: 1, allowed: true });
      expect(grant.status).toBe(200);
      expect(grant.body).toMatchObject({ id: taughtId, rev: 2, teachingAuthorized: true, changed: true });
      listed = await getQuestions();
      expect(listed.questions).toContainEqual(expect.objectContaining({ id: taughtId, rev: 2, teachingAuthorized: true }));
      const q2 = factId(stableId('iqdb-src2'));
      await send('content.saveQuestion', 'src2-q', { id: q2, purpose: 'teaching', asset: {
        ...simpleQuestionAsset('原题二', '若 f(x)=2x，求 x->1 极限。'), ...questionAssessmentContract('2') } }, 'teaching');
      const q2Epoch = (await db.snapshot({ learner: studioLearner }, tx => tx.query<{ access_epoch: string }>('SELECT access_epoch::text FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, q2]))).rows[0]!.access_epoch;
      const { tick, recheck } = await readVerificationContext(db, studioLearner, q2);
      const q2Ref = { id: q2, rev: 1 as Revision, accessEpoch: q2Epoch, recheck };
      await send('content.createKnowledgeEdge', 'vp-edge', { id: factId(stableId('vp-edge')), purpose: 'teaching', edge: { kind: 'variant_of',
        from: { kind: 'question', sourceUse: { id: taughtId, rev: 2, accessEpoch: '1' } },
        to: { kind: 'question', sourceUse: { id: q2, rev: 1, accessEpoch: q2Epoch } },
        sourceUses: [{ id: taughtId, rev: 2, accessEpoch: '1' }, { id: q2, rev: 1, accessEpoch: q2Epoch }], scope: '同条件',
        variant: { familyId: q2, relation: 'single_condition', preserved: ['p'], changed: ['c'], spoilsNext: 'none' } } }, 'teaching');
      const draftPoolRes = await post('/api/iqdb/author', {
        requestId: 'auth-pool-0001', mode: 'mistake_variant', sourceQuestionId: taughtId, issuePaper: true });
      expect(draftPoolRes.body).toMatchObject({
        source: 'ai_authored', questions: [{ verification: { status: 'verified' } }], paperId: expect.any(String) });
      await seedVerification(db, studioLearner, q2Ref, tick, 'content/question-verification', readyVerification(q2Ref, '2'), true);
      // 无概念映射的题库题按关键词兼容召回；同请求标识重放原子一致；发卷后进入未交卷曝光锁不再重复召回。
      const unmapped = await post('/api/iqdb/proposals', { requestId: 'unmapped-kw-01', need: '极限', durationMinutes: 10, coverage: [] });
      expect(unmapped.body).toMatchObject({ questionRefs: expect.arrayContaining([expect.objectContaining({ id: q2 })]) });
      expect(await post('/api/iqdb/proposals', { requestId: 'unmapped-kw-01', need: '极限', durationMinutes: 10, coverage: [] })
        .then(result => result.body)).toMatchObject({ questionRefs: expect.arrayContaining([expect.objectContaining({ id: q2 })]) });
      const readyPoolRes = await post('/api/iqdb/author', {
        requestId: 'auth-pool-ready', mode: 'mistake_variant', sourceQuestionId: taughtId, issuePaper: true });
      expect(readyPoolRes.body).toMatchObject({
        source: 'variant_pool', questions: [{ id: q2 }], paperId: expect.any(String), paperHref: expect.stringMatching(/^\/papers\//) });
      const afterPaper = await post('/api/iqdb/proposals', { requestId: 'unmapped-kw-02', need: '极限', durationMinutes: 10, coverage: [] });
      expect((afterPaper.body as { questionRefs: { id: string }[] }).questionRefs.map(r => r.id)).not.toContain(q2);
      const aiRes = await post('/api/iqdb/author', {
        requestId: 'auth-ai-00001', mode: 'mistake_variant', sourceQuestionId: q2, forceGenerate: true, issuePaper: true });
      const aiBody = aiRes.body as { questions: { id: string }[] };
      expect(aiBody).toMatchObject({
        source: 'ai_authored', questions: [{ verification: { status: 'verified', pythonChecked: true } }], paperId: expect.any(String) });
      // AI 自主命题的 sticky 元信息只能以伴学身份挂起，绝不绕过学习者审阅直写。
      const pendingMeta = await db.snapshot({ learner: studioLearner }, tx => tx.query<{ command_id: string }>(
        `SELECT p.command_id FROM proposals p JOIN commands c ON (c.learner_id,c.id)=(p.learner_id,p.command_id)
         WHERE p.learner_id=$1 AND p.state='pending' AND c.type='content.proposeQuestionMeta' AND c.input->'input'->>'id'=$2`,
        [studioLearner, aiBody.questions[0]!.id]));
      expect(pendingMeta.rows.length).toBe(1);
      const metaDecision = handle.decideProposal({ learner: studioLearner, purpose: 'teaching',
        id: commandId(stableId('accept-meta', aiBody.questions[0]!.id)), type: 'content.proposeQuestionMeta',
        proposalId: commandId(pendingMeta.rows[0]!.command_id), selection: 'accept' }, async (_tx, input) => input);
      await expect(metaDecision).resolves.toMatchObject({ state: 'done' });
      const meta = await db.snapshot({ learner: studioLearner }, tx => tx.query<{ data: any }>(
        `SELECT r.data FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         WHERE f.learner_id=$1 AND f.type='content.questionMetaDraft' AND r.data->>'id'=$2`, [studioLearner, aiBody.questions[0]!.id]));
      expect(meta.rows[0]?.data.append_metadata).toMatchObject({ hint_ladder: { l1: '看连续性' },
        solutions: [{ explanation: expect.stringContaining('独立验算') }], tags: expect.any(Array) });
      expect(llmCalls).toBe(2);
      const interactive = await post('/api/iqdb/author', { requestId: 'auth-inter-001', mode: 'mistake_variant', sourceQuestionId: q2, format: 'interactive' });
      expect(llmCalls).toBe(3);
      await send('activity.setWorkspaceTeaching', 'source-revoke', { id: materialId, expectedRev: 2, enabled: false });
      listed = await getQuestions();
      expect(listed.questions).toContainEqual(expect.objectContaining({ id: taughtId, rev: 2, teachingAuthorized: false }));
      const revokedSource = await post('/api/iqdb/proposals', { requestId: 'source-revoked', need: '可授权', durationMinutes: 10, coverage: [], questionRefs: [{ id: taughtId, rev: 2 }] });
      expect(revokedSource.status).toBe(201);
      expect(revokedSource.body).toMatchObject({ questionRefs: [], gaps: expect.arrayContaining(['question_unavailable']) });
      const revoke = await api('PUT', `/api/iqdb/questions/${taughtId}/teaching`, { requestId: 'revoke-0001', expectedRev: 2, allowed: false });
      expect(revoke.status).toBe(200);
      expect(revoke.body).toMatchObject({ id: taughtId, rev: 3, teachingAuthorized: false, changed: true });
      const materialRev = await db.snapshot({ learner: studioLearner }, tx => tx.query<{ rev: number }>('SELECT current_rev AS rev FROM facts WHERE learner_id=$1 AND id=$2', [studioLearner, materialId])).then(({ rows }) => rows[0]!.rev);
      await send('activity.setWorkspaceTeaching', 'material-unlearn', { id: materialId, expectedRev: materialRev, enabled: false });
      listed = await getQuestions();
      expect(listed.questions).toContainEqual(expect.objectContaining({ id: taughtId, rev: 3, teachingAuthorized: false }));
      const ev = (q: string) => ({ conceptId: factId(stableId('iqdb-c')), submission: { id: questionId, rev: 1, type: 'x' }, questionId: factId(stableId(q)), questionRev: 1, occurredAt: '2026-01-01T00:00:00.000Z', recordedTick: '0', outcome: 'unknown', exposure: 'unknown', helpLevel: 'unknown', basisRefs: [] }) as never; // 普通作答 helpLevel unknown 折叠为 omission。
      const rows = selectionEvidenceRows([ev('qa'), ev('qb')]); expect(rows.omissions).toEqual([{ ref: { id: questionId, rev: 1 }, reason: 'unwitnessed-independence' }]);
      expect(isCanonicalEvidenceSlice({ clock_watermark: '0', as_of_at: '2026-01-02T00:00:00.000Z', events: [], omissions: rows.omissions, constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [] })).toBe(true);
    } finally {
      await close();
    }
});
