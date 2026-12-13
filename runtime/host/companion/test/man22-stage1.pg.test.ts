import { expect, it } from 'vitest';
import { ToolRegistry } from '../../../../executors/agent-platform/tool-registry.ts';
import { firstTurnJitMessages } from '../../../../executors/teaching/first-turn-jit.ts';
import { residentTaskHints } from '../../../../executors/teaching/learning-tools.ts';
import { applyFactWrites } from '../../../../kernel/src/commands/writes.ts';
import { lockLearner } from '../../../../kernel/src/db/learner.ts';
import { commandId, factId, type Json, type Revision } from '@mangekyo/kernel/host-api';
import { deletionWatermark } from '../../../../kernel/src/lifecycle.ts';
import { ensureRoutedTodoTrigger } from '../../../../kernel/src/work/index.ts';
import { emitTodo } from '../../../../kernel/src/work/todos.ts';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { researchDecisionWithMode } from '@mangekyo/module-companion/views/research-triage-policy';
import { questionMetaDraftId, questionMetaDraftType } from '@mangekyo/module-content/views/question-state';
import { workbookAttemptType, workbookPaperType, workbookRubricGradingVersion } from '@mangekyo/module-activity/views/workbook-values';
import { persistTurnCalcArtifacts, readCalcArtifactById, resolveSavePageWithCalcArtifacts } from '../../classroom-workbook/presentation-store.ts';
import { loadPaperHintsAndTakeaways } from '../../classroom-workbook/takeaway.ts';
import { openWorkbookAppealHost } from '../../classroom-workbook/workbook-appeal.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { listErasureRequests } from '../../core/intake-lifecycle.ts';
import { openOnboarding } from '../../core/onboarding.ts';
import { createLearnerContextAssembler, previewLearnerContext } from '../../knowledge/learner-context.ts';
import { prepareFirstTurnJit, studioJitCounter } from '../../knowledge/learner-context.ts';
import { getSession } from '../sessions.ts';
import { seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, saveTurnDirective, studioTestCommands } from './modules.ts';

it('find_tools never hijacks exa_search or external_source_read with resident hints', async () => {
  const reg = new ToolRegistry({ residentHints: residentTaskHints });
  reg.register({ name: 'search_learning', label: '站内检索', description: '站内检索', access: 'read', parameters: {}, execute: async () => ({ content: '{}' }) });
  reg.register({ name: 'save_page', label: '保存教材', description: '保存教材', access: 'serial', parameters: {}, execute: async () => ({ content: '{}' }) });
  reg.register({ name: 'exa_search', label: '公开搜索', description: '公开搜索', access: 'read', discoverable: true, parameters: {}, execute: async () => ({ content: '{}' }) });
  reg.register({ name: 'external_source_read', label: '读取外部笔记', description: '读取外部笔记页面', access: 'read', discoverable: true, parameters: {}, execute: async () => ({ content: '{}' }) });
  expect((await reg.findTools('exa_search')).matchedNames).toContain('exa_search');
  expect((await reg.findTools('读取外部笔记')).matchedNames).toContain('external_source_read');
  expect(researchDecisionWithMode({ snapshot: { facts: {}, events: {}, todos: {}, inventory: {}, forecasts: {}, work: {}, memos: {}, chain: null, budget: null, signals: {} }, action: undefined }).triageMode).toBe('deterministic_scoring');
});

studioPgTest('C5 LearnerContextAssembler enforces memoryHold, surface masks, turn_only, N1 onboarding, N3 cascade cancel, and calc persistence on PG18', async db => {
  await ensureRoutedTodoTrigger(db);
  const [plan, content, companion, learnerMod, activity] = await loadStudioTestModules('plan', 'content', 'companion', 'learner', 'activity');
  const id = (k: string) => factId(stableId('man22-pg', k));
  const heldPrefId = id('held-pref'), openPrefId = id('open-pref'), refusalId = id('refusal'), personaId = id('persona'), pbId = id('playbook'), srcId = id('n3-src'), settingsId = id('n3-set');

  const { sendAs } = studioTestCommands(db, [activity, companion], 'man22-directive', 'teaching');
  await saveTurnDirective(sendAs, refusalId, '不要布置限时冲刺', { kind: 'learner_request' });
  await db.tx({ learner: studioLearner }, async tx => {
    await lockLearner(tx, studioLearner);
    await tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, heldPrefId, 'learner.preference', { text: '隐私偏好不应泄漏', tags: [], scope: {} }, ['storage', 'teaching', 'background-research']);
      await seedStudioFact(tx, tick, openPrefId, 'learner.preference', { text: '讲解多举反例', tags: [], scope: {} }, ['storage', 'teaching', 'background-research']);
      await seedStudioFact(tx, tick, id('hold-1'), memoryHoldType, { target: heldPrefId, held: true }, ['storage']);
      await seedStudioFact(tx, tick, id('hold-refusal'), memoryHoldType, { target: refusalId, held: true }, ['storage']);
      await seedStudioFact(tx, tick, personaId, 'companion.persona', { voice: '温和克制导师' }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, pbId, 'learner.playbook', { strategyId: 'check-units', strategy_steps: ['先核对量纲'], counterexamples: ['勿忘单位换算'] }, ['storage', 'teaching', 'background-research']);
      await seedStudioFact(tx, tick, srcId, 'learner.preference', { text: 'N3来源事实', tags: [], scope: {} }, ['storage', 'teaching', 'background-research']);
      await seedStudioFact(tx, tick, settingsId, 'companion.researchSettings', { enabled: true }, ['storage', 'background-research']);
      await emitTodo(tx, tick, {
        dedupKey: 'man22-n3-cancel', goal: 'N3 cascade test', workerProfile: 'deterministic_compute',
        trigger: { kind: 'scheduled', fireAtMs: Date.now() + 60_000 },
        sourceFactRev: { id: srcId, revision: 1, accessEpoch: '0' },
        refs: [], autonomyTier: 1, budgetCap: 0, settingsRevision: 1, expiresAtMs: Date.now() + 120_000,
      }, Date.now(), async () => false, { deriver: 'studio/test-routed', erasureBasis: [srcId], settingsFactId: settingsId });
    });
  });

  // 1. C5 memoryHold 0-leak + non-holdable B0 + blind_rehearsal strips B1 + today 0 tokens + turn_only sandbox
  const copilot = await previewLearnerContext(db, 'copilot');
  const copilotText = copilot.blocks.map(b => b.renderedText).join('\n');
  expect(copilotText).not.toContain('隐私偏好不应泄漏');
  expect(copilotText).toContain('讲解多举反例');
  expect(copilotText).toContain('不要布置限时冲刺');
  expect(copilot.omissions.some(o => o.cause === 'held' && o.blockId === 'B2')).toBe(true);

  const blind = await previewLearnerContext(db, 'blind_rehearsal');
  expect(blind.blocks.some(b => b.id === 'B1')).toBe(false);
  expect(blind.blocks.some(b => b.id === 'B5')).toBe(true);

  const today = await previewLearnerContext(db, 'today');
  expect(today.totalEstimatedTokens).toBe(0);
  expect(today.blocks.some(b => b.id === 'B2' && b.items.length > 0)).toBe(true);

  const turnOnlyCtx = await previewLearnerContext(db, 'copilot', { privacyProfile: 'turn_only' });
  expect(turnOnlyCtx.blocks.some(b => b.id === 'B5')).toBe(false);
  expect(turnOnlyCtx.omissions.some(o => o.cause === 'turn_only')).toBe(true);

  // 2. N1 onboarding persists structured learner.preference reachable by C5 B2
  const onboarding = openOnboarding(db, { plan, content, companion, learner: learnerMod });
  await onboarding.durableHandler().run({
    id: 'job-man22-n1', kind: 'onboarding', requestId: 'req-man22-n1', checkpoint: null,
    signal: new AbortController().signal, emit: async () => {}, setStage: async () => {}, saveCheckpoint: async () => {},
    input: { profileText: '高二数学数列复习', timeZone: 'Asia/Shanghai', mode: 'offline_manual', requestId: 'req-man22-n1' },
  });
  const afterOb = await db.snapshot({ learner: studioLearner }, tx =>
    createLearnerContextAssembler(tx).assemble({
      surface: 'classroom_advance', privacyProfile: 'standard', purposeMask: ['teaching'],
      recipientCheck: async () => true, now: new Date().toISOString(), timeZone: 'Asia/Shanghai',
    }),
  );
  expect(afterOb.blocks.find(b => b.id === 'B2')?.items.some(i => i.sourceLabel === '引导偏好')).toBe(true);

  // 3. N3 narrowing background-research out of purpose atomically cancels in-flight routed_todo
  await db.tx({ learner: studioLearner }, async tx => {
    await lockLearner(tx, studioLearner);
    await tx.withLearnerWrite(tick => applyFactWrites(
      tx, tick, [{ kind: 'set_purpose', id: srcId, expectedRev: 1 as Revision, purpose: ['storage', 'teaching'] }],
      { actor: 'learner', purpose: 'storage', commandId: commandId(stableId('n3-narrow', '1')) },
      type => ({ type, schema: { parse: (v: Json) => v } }),
    ));
  });
  const { rows: [workRow] } = await db.query<{ state: string }>(`SELECT state FROM work WHERE learner_id=$1 AND dedup_key='man22-n3-cancel'`, [studioLearner]);
  expect(workRow?.state).toBe('cancelled');

  // 4. @calc_* PG persistence & readback + save_page content/blocks/patch + erasure requests list
  const savedCalc = await persistTurnCalcArtifacts(db, 'turn-calc-1', 1, [{ name: 'plot.png', value: Buffer.from('pngbytes').toString('base64'), mediaType: 'image/png' }]);
  expect(savedCalc).toHaveLength(1);
  const retry = await persistTurnCalcArtifacts(db, 'turn-calc-1', 1, [{ name: 'plot.png', value: Buffer.from('pngbytes').toString('base64'), mediaType: 'image/png' }]);
  expect(retry[0]?.artifactId).toBe(savedCalc[0]!.artifactId);
  expect((await db.query(
    `SELECT c.type,r.author FROM fact_revs r JOIN commands c ON (c.learner_id,c.id)=(r.learner_id,r.command_id)
     WHERE r.learner_id=$1 AND r.fact_id=$2`, [studioLearner, savedCalc[0]!.artifactId],
  )).rows).toEqual([{ type: 'activity.recordCalcArtifact', author: 'companion' }]);
  const readBack = await readCalcArtifactById(db, savedCalc[0]!.artifactId);
  expect(readBack.mediaType).toBe('image/png');
  expect(readBack.outputSha256).toBe(savedCalc[0]!.outputSha256);
  const byHandle = new Map(savedCalc.map(a => [a.handle, a]));
  const handle = savedCalc[0]!.handle;
  expect(resolveSavePageWithCalcArtifacts({ title: 'T', content: '正文', insert_artifacts: [handle] }, byHandle).content).toContain(savedCalc[0]!.url);
  expect((resolveSavePageWithCalcArtifacts({ title: 'T', blocks: [{ id: 'b1', parentId: null, body: { kind: 'text', text: 'x' } }], insert_artifacts: [handle] }, byHandle).blocks as unknown[]).length).toBe(2);
  expect((resolveSavePageWithCalcArtifacts({ ref: 'p1', expected_rev: 1, patch: [{ op: 'replace_block', target: 'b1', content: 'x' }], insert_artifacts: [handle] }, byHandle).patch as unknown[]).length).toBe(2);
  expect((await listErasureRequests(db)).items).toEqual([]);

  // 5. R2 F-02: holding onboarding learner.preference leaks 0 memo text via companion.memory; held playbooks don't consume 5-cap
  const obPref = afterOb.blocks.find(b => b.id === 'B2')?.items.find(i => i.sourceLabel === '引导偏好');
  expect(obPref?.factId).toBeTruthy();
  const qSrcId = id('hint-src-q'), draftId = await questionMetaDraftId({ learner: studioLearner, id: qSrcId, rev: 1 as Revision });
  const paperId = id('code-paper'), attemptId = id('code-attempt'), turnOnlyTurnId = id('turn-only-turn');
  await db.tx({ learner: studioLearner }, async tx => {
    await lockLearner(tx, studioLearner);
    await tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, id('hold-ob-pref'), memoryHoldType, { target: obPref!.factId!, held: true }, ['storage']);
      await seedStudioFact(tx, tick, id('pb-held'), 'learner.playbook', { strategyId: 'held-pb', strategy_steps: ['被冻结学法'] }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, id('hold-pb'), memoryHoldType, { target: id('pb-held'), held: true }, ['storage']);
      for (let i = 1; i <= 4; i++) {
        await seedStudioFact(tx, tick, id(`pb-extra-${i}`), 'learner.playbook', { strategyId: `extra-${i}`, strategy_steps: [`学法步骤${i}`] }, ['storage', 'teaching']);
      }
      await seedStudioFact(tx, tick, qSrcId, 'content.asset', {
        kind: 'question', title: '求导', promptBlockId: 'p',
        blocks: [{ id: 'p', parentId: null, body: { kind: 'text', text: '求导' } }],
      }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, draftId, questionMetaDraftType, {
        id: qSrcId, expectedRev: 1, basis: [{ id: qSrcId, rev: 1, epoch: '0', type: 'content.asset' }], sticky: true,
        append_metadata: { tags: [], solutions: [], hint_ladder: { l1: '一级提示', l2: '二级提示', l3: '完整思路', source_ref: qSrcId } },
      }, ['storage', 'teaching']);
      const turnOnlySessionId = id('turn-only-sess');
      await seedStudioFact(tx, tick, turnOnlyTurnId, 'activity.studyTurn', {
        sessionId: turnOnlySessionId, caseId: 'companion', parentId: null, answer: '仅本轮提问', turnOnly: true,
        accountRevision: '00000000-0000-4000-8000-000000000001', accountConfirmation: 1,
        attachment: { id: id('turn-only-att'), title: 'doc.txt', text: '临时内容', mode: 'ask' },
        attachmentBasis: 'a'.repeat(64), model: 'fixture-model', baseUrl: 'http://127.0.0.1:1/v1',
      }, ['storage']);
      const codePaper={title:'代码卷',savedAt:new Date().toISOString(),materialId:null,questions:[{id:'q1',kind:'bank',prompt:'输出输入两倍',explanation:null,sourceQuestionRef:{id:qSrcId,rev:1},sourceAccessEpoch:'0',sourceBasis:[],verification:{},sharedMaterials:[]}],assessmentRelease:{releaseRef:{id:paperId,rev:1},items:[{itemId:'q1',slots:[{slotId:'code',schemaVersion:'1',fields:[{path:'',kind:'text'}]}],criteria:[{criterionId:'c-code',evaluator:{id:'code-test-suite',version:'1'},maximum:10,source:{kind:'product-rubric',ref:{id:qSrcId,rev:1}},missingEvidence:'insufficient-evidence',inputs:[{slotId:'code',path:''}],parameters:{language:'python',limits:{timeoutMs:1000,memoryMb:64,maxOutputBytes:1024},cases:[{caseId:'t1',input:'5',expectedOutput:'10',weight:1,hidden:false}]},}],}],},};
      await seedStudioFact(tx, tick, paperId, workbookPaperType, codePaper, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, attemptId, workbookAttemptType, {
        paperId, requestId: 'req-code-att', submittedAt: new Date().toISOString(), gradingVersion: workbookRubricGradingVersion, paper: codePaper,
        answers: { q1: 'print(int(input()) * 2)' },
        feedback: [{ questionId: 'q1', kind: 'bank', prompt: '输出输入两倍', answer: 'print(int(input()) * 2)', expected: null, result: 'pending', explanation: null }],
      }, ['storage', 'teaching']);
    });
  });

  const afterHoldOb = await previewLearnerContext(db, 'copilot');
  const afterHoldText = afterHoldOb.blocks.map(b => b.renderedText).join('\n');
  expect(afterHoldText).not.toContain('高二数学数列复习');
  expect(afterHoldOb.blocks.find(b => b.id === 'B5')?.items.length).toBe(5);

  // 6. R2 Fix #3: loadPaperHintsAndTakeaways resolves content.questionMetaDraft by sourceQuestionRef -> paper question.id
  const hints = await db.snapshot({ learner: studioLearner }, tx =>
    loadPaperHintsAndTakeaways(tx, paperId, [{ id: 'q1', sourceQuestionRef: { id: qSrcId, rev: 1 } }], new Set(['q1'])),
  );
  expect(hints.hintLadders.q1).toEqual({ l1: '一级提示', l2: '二级提示', solution: '完整思路' });

  // 7. R2 F-03: GET /api/sessions/:id emits privacyProfile: 'turn_only'
  const turnOnlySession = await getSession(db, id('turn-only-sess'));
  expect(turnOnlySession?.privacyProfile).toBe('turn_only');

  // 8. R2 F-04: offline code-test-suite appeal resolves via code-sandbox without LLM route
  const appealHost = openWorkbookAppealHost(db, undefined, {
    runCodeSandbox: async () => ({
      executorKind: 'isolated-code-sandbox', language: 'python', timedOut: false, durationMs: 5,
      results: [{ caseId: 't1', status: 'passed', actualOutput: '10\n', durationMs: 5, exitCode: 0 }],
    }),
  });
  const wm = await db.snapshot({ learner: studioLearner }, tx => deletionWatermark(tx));
  const appealed = await appealHost.write(
    paperId, attemptId, { itemId: 'q1', reason: '代码逻辑正确，请用沙箱重跑' }, 'appeal-code-offline-1', wm, 'appeal',
  );
  expect(appealed).toMatchObject({ status: 'resolved', resolution: { verdict: 'correct', model: 'code-sandbox', score: { earned: 10, maximum: 10 } } });

  // 9. R3/R4 regression (R2-01 & R3-01): prepareFirstTurnJit accepts 5 max-length CJK playbooks + refusal + 48-char combined rules while filtering held ones
  await saveTurnDirective(sendAs, id('long-dir-r4'), '每次推导先给出反例直觉再补齐严谨证明并标出易错临界边界条件不要跳步');
  const heldPbId = id('pb-held-1'), jitTurnId = id('jit-turn-5pb');
  await db.tx({ learner: studioLearner }, async tx => {
    await lockLearner(tx, studioLearner);
    await tx.withLearnerWrite(async tick => {
      for (let i = 1; i <= 5; i++) {
        await seedStudioFact(tx, tick, id(`pb-cjk-${i}`), 'learner.playbook', { strategyId: `教法${i}`, strategy_steps: [`先画受力分析图再列正交分解方程检查边界条件与量纲一致性步骤${i}`] }, ['storage', 'teaching']);
      }
      await seedStudioFact(tx, tick, heldPbId, 'learner.playbook', { strategyId: 'held-pb', strategy_steps: ['不应泄漏的已暂停教法'] }, ['storage', 'teaching']);
      await seedStudioFact(tx, tick, id('hold-pb-1'), memoryHoldType, { target: heldPbId, held: true }, ['storage']);
    });
    await tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, jitTurnId, 'activity.studyTurn', {
        sessionId: id('jit-sess'), caseId: 'companion', parentId: null, answer: '请讲等差数列',
        accountRevision: '00000000-0000-4000-8000-000000000001', accountConfirmation: 1,
        model: 'fixture-model', baseUrl: 'http://127.0.0.1:1/v1',
      }, ['storage', 'teaching']);
    });
  });
  const jitRoute = { activeProviderId: 'p1', protocol: 'openai' as const, model: 'fixture-model', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k' };
  const jitCounter = studioJitCounter([], jitRoute);
  expect(jitCounter).toBeDefined();
  const jitRes = await prepareFirstTurnJit(
    db, studioLearner, jitTurnId,
    { sessionId: id('jit-sess'), caseId: 'companion', parentId: null, answer: '请讲等差数列', workspaceRevision: '00000000-0000-4000-8000-000000000002', accountRevision: '00000000-0000-4000-8000-000000000001', accountConfirmation: 1, model: 'fixture-model', baseUrl: 'http://127.0.0.1:1/v1' },
    jitRoute, jitCounter!,
    { maySend: () => true, authorize: async () => {} },
  );
  expect(jitRes?.context.slots.pedagogy?.playbooks?.length).toBe(5);
  const jitText = firstTurnJitMessages(jitRes!.context, jitRoute).map(m => m.content).join('\n');
  expect(jitText).toContain('教法5');
  expect(jitText).toContain('不要布置限时冲刺');
  expect(jitText).toContain('每次推导先给出反例');
  expect(jitText).not.toContain('不应泄漏的已暂停教法');
});
