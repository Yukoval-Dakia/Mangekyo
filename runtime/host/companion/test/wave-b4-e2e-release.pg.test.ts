import { expect, vi } from 'vitest';
import {
  acknowledgeStartedWork, commandId, eraseOriginal, factId, readLearnerClock, relayPending,
  type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { workbookPaper, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { createKnowledgeEdgeCommand } from '@mangekyo/module-content/views/knowledge-edge';
import { verificationSteps } from '@mangekyo/module-content/views/question-effects';
import {
  evaluateQuestionVerification, questionVerificationMethodVersion,
} from '@mangekyo/module-content/views/question-state';
import type { WorkspaceWriteView } from '@mangekyo/teaching/workspace-tools';
import { localVerificationExecution, numericQuestion } from '../../../../modules/content/samples/fixtures/question.ts';
import { toolCall } from '../../../../executors/teaching/test/chat.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { learningToolsMethod, stableId, storageRead, studioHost, studioLearner } from '../../core/identity.ts';
import { saveQuestionCommand } from '../../knowledge/authoring.ts';
import { openRelationReview } from '../../knowledge/organizer-relations.ts';
import { openTransparency } from '../../research/index.ts';
import { executeManageActivityExtended, readActivitySurface, undoActivityAction } from '../activity-management.ts';
import {
  executeEvolveGraph, executeRefreshLivingSlots, executeSaveEdge, readGraphAdjacency, readLivingSlot,
} from '../graph-evolution.ts';
import { currentPrompt } from '../interactions.ts';
import {
  readCompanionReconciliation, readCompanionSessionReconciliation, type CompanionReconciliation,
} from '../reconciliation.ts';
import { openStudio } from '../sessions.ts';
import { prepareSessionEvents } from '../stream.ts';
import { readTakeawaySurface } from '../takeaway-tools.ts';
import { issueTargetedAction, readSurfaceTargetedActions, readTargetedActionStatus } from '../targeted-actions.ts';
import { teach } from '../teach.ts';
import { seedStudio } from './companion-test-helpers.ts';
import { readVerificationContext, seedVerification } from './fixtures/question-verification.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { startMockServer, startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import {
  localTeachingModel, mutateFactAccess, seedStudioBatch, seedStudioFact, startTeachingClock, studioPgTest,
} from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

type CallTuple = readonly [string, Record<string, unknown>];
type MockStep = Readonly<{ calls?: readonly CallTuple[]; text?: string; tokens: readonly [number, number] }>;
type ToolLog = Map<string, { name: string; content: string }>;

const step = (tokens: readonly [number, number], ...calls: CallTuple[]): MockStep => ({ tokens, calls });
const say = (tokens: readonly [number, number], text: string): MockStep => ({ tokens, text });
const find = (...names: string[]): CallTuple[] => names.map(query => ['find_tools', { query }]);
const scope = (turn: string) => ({ turn, maySend: () => true, authorize: async () => {} });
const concept = (title: string, tags?: string[]) =>
  ({ kind: 'concept', title, aliases: [], blocks: [], merged_into: null, ...(tags ? { tags } : {}) });
const propId = (ws: readonly WorkspaceWriteView[], k: 'takeaway' | 'relation') =>
  (ws.find(x => x[k]?.status === 'proposed')?.[k] as { proposalId: string }).proposalId;
const toolOut = (log: ToolLog, name: string) =>
  [...log.values()].filter(v => v.name === name).map(v => JSON.parse(v.content) as Record<string, unknown>);
const todoArg = (title: string, date: string) => ({ action: 'create_todo', title, date, learnerAuthorized: true });
const idOf = (k: string) => factId(stableId('b4', k));

studioPgTest('MAN-633 Wave B-4 六大跨面路径（成功/拒绝/撤回/并发过版/失权暂缓擦除/无解）与六维费用写入对账', async db => {
  startTeachingClock();
  const [content, activity, companion] = await loadStudioTestModules('content', 'activity', 'companion');
  const hooks = createStudioCommandHooks();
  const cCmd = studioTestCommands(db, [content], 'b4-c', 'storage', { hooks });
  const aCmd = studioTestCommands(db, [activity], 'b4-a', 'storage', { hooks });
  const clock = () => studioHost(db).snapshot(tx => readLearnerClock(tx));
  const hold = (key: string, target: string) =>
    seedStudio(db, seed => seed(stableId(key), memoryHoldType, { target, held: true }, ['storage']));
  const use = async (id: ReturnType<typeof factId>) => {
    const f = await studioHost(db).snapshot(tx => storageRead(tx).fact(id, { mode: 'following' }));
    return { id, rev: f.ref.rev, accessEpoch: f.accessEpoch };
  };
  const mkQ = async (k: string, title: string, prompt: string, ans: number) => {
    const id = idOf(k);
    await cCmd.send(saveQuestionCommand, k, {
      id, purpose: 'teaching', asset: numericQuestion(title, prompt, 'ans', ans, [
        { id: 'solution', parentId: null, body: { kind: 'text', text: `PRIVATE_SPOILER_${ans}` } },
      ]),
    });
    const [u, ctx] = await Promise.all([use(id), readVerificationContext(db, studioLearner, id)]);
    const ref = { ...u, recheck: ctx.recheck };
    const checks = verificationSteps.map(({ stepKey }, i) => ({
      invocationId: `${id}:${stepKey}`, execution: localVerificationExecution((i + 1).toString(16)),
      result: { answerKey: String(ans), conditionKey: title, reasoning: 'PRIVATE', eligible: true },
    }));
    await seedVerification(db, studioLearner, ref, ctx.tick, 'content/question-verification',
      evaluateQuestionVerification({ ...ref, methodVersion: questionVerificationMethodVersion }, checks));
    return u;
  };
  const [srcQ, varQ] = [await mkQ('src', '速度源题', '2秒走10米求速度', 5), await mkQ('var', '速度变式', '3秒走18米求速度', 6)];
  const [cA, cB, eAB, pg, p, a, sec, cur, er, p6p, p6a, to] =
    (['cA', 'cB', 'e', 'pg', 'p', 'a', 'sec', 'cur', 'er', 'p6p', 'p6a', 'to'] as const).map(idOf) as
      [ReturnType<typeof factId>, ...ReturnType<typeof factId>[]];
  const pgBlk = [
    { id: 'b-intro', parentId: null, body: { kind: 'text', text: '外力合为零时总动量不变。' } },
    { id: 'b-note', parentId: null, body: { kind: 'text', text: '本人手写批注严禁改写。' } },
  ];
  const mkPaper = (title: string, prompt: string, answer: number, extra?: Record<string, unknown>) => workbookPaper({
    title, materialId: null, savedAt: '2026-06-15T08:00:00.000Z',
    questions: [{ id: 'q1', kind: 'numeric', prompt, answer, tolerance: 0, unit: null, explanation: null, ...extra }],
  });
  await seedStudio(db, async (seed, tx, tick) => {
    const t = ['storage', 'teaching'];
    const ex = Array.from({ length: 8 }, (_, i) => ({ id: idOf(`ex${i}`), data: concept(`分页-${i}`, ['b4p5']) }));
    await seedStudioBatch(tx, tick, 'content.asset', [
      { id: cA, data: concept('动量守恒') }, { id: cB!, data: concept('角动量守恒') }, ...ex,
    ], t);
    await seedStudioFact(tx, tick, pg!, 'content.textbookPage',
      { title: '力学讲义页', basis: [], blocks: pgBlk }, t, { sticky: true, author: 'learner' });
    await seedStudioFact(tx, tick, to!, 'activity.studyTurn', {
      caseId: 'companion', sessionId: to!, parentId: null, answer: '仅本轮', turnOnly: true,
      model: 'm', providerId: 'p', protocol: 'openai', baseUrl: 'http://localhost',
    }, t, { author: 'learner' });
    for (const [id, type, data, purp] of [
      [sec!, 'activity.textMaterial', { title: '机密私有材料', text: 'TOP_SECRET' }, ['storage']],
      [cur!, 'content.asset', concept('旷野漫游概念'), [...t, 'curiosity']],
      [er!, 'activity.textMaterial', { title: 'ERASE_MARK', text: 'ERASE_BODY' }, t],
      [p!, workbookPaperType, mkPaper('力学诊断卷', '2秒走10米求速度', 5, {
        conceptIds: [cA], sourceQuestionRef: { id: srcQ.id, rev: srcQ.rev },
      }), t],
      [p6p!, workbookPaperType, mkPaper('空证据卷', '无映射题', 42), t],
    ] as const) await seed(id, type, data, [...purp]);
  });
  const [uA, uB] = await Promise.all([use(cA), use(cB!)]);
  const mkEdge = (
    kind: string, fk: string, f: typeof uA, tk: string, t: typeof uA, sc: string, extra?: Record<string, unknown>,
  ) => ({
    kind, from: { kind: fk, sourceUse: f }, to: { kind: tk, sourceUse: t }, sourceUses: [f, t], scope: sc, ...extra,
  });
  for (const [k, id, edge] of [
    ['ab', eAB!, mkEdge('contrasts_with', 'concept', uA, 'concept', uB, '守恒初版')],
    ['tc', idOf('tc'), mkEdge('targets_concept', 'question', varQ, 'concept', uA, '变式')],
    ['vs', idOf('vs'), mkEdge('variant_of', 'question', varQ, 'question', srcQ, '同构', {
      variant: {
        familyId: 'speed', relation: 'numbers_only', preserved: ['路程时间'], changed: ['数值'], spoilsNext: 'none',
      },
    })],
  ] as const) await cCmd.send(createKnowledgeEdgeCommand, k, { id, purpose: 'teaching', edge });
  for (const [pid, aid, req, ans] of [[p!, a!, 'b4-att-0001', '9'], [p6p!, p6a!, 'b4-p6att-01', '0']] as const) {
    await aCmd.send('activity.submitWorkbookAttempt', req, {
      id: aid, data: { paperId: pid, requestId: req, submittedAt: '2026-06-15T08:10:00.000Z', answers: { q1: ans } },
    });
    await aCmd.send('activity.setWorkspaceTeaching', `${req}-grant`, { id: aid, expectedRev: 1, enabled: true });
  }

  let [names, toolLog, round, activeTurn] = [new Map<string, string>(), new Map() as ToolLog, 0, ''];
  let planFn: (r: number, log: ToolLog, tid: string) => MockStep = () => say([10, 5], 'ok');
  const llm = await startMockServer((_req, res, body) => {
    const req = JSON.parse(body) as {
      model: string; messages: { role: string; tool_call_id?: string; content: string }[];
    };
    for (const m of req.messages) {
      if (m.role === 'tool' && m.tool_call_id && !toolLog.has(m.tool_call_id)) {
        toolLog.set(m.tool_call_id, { name: names.get(m.tool_call_id) ?? 'unknown', content: m.content });
      }
    }
    const { tokens: [pt, ct], calls, text } = planFn(round, toolLog, activeTurn);
    calls?.forEach(([n], i) => names.set(`b4-${round}-${i}`, n));
    const delta = calls
      ? { tool_calls: calls.map(([n, a], i) => ({ index: i, ...toolCall(`b4-${round}-${i}`, n, a) })) }
      : { content: text ?? 'ok' };
    const frame = JSON.stringify({
      id: `m-${round++}`, model: req.model,
      usage: { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct },
      choices: [{ index: 0, delta, finish_reason: calls ? 'tool_calls' : 'stop' }],
    });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      .end(`data: ${frame}\r\n\r\ndata: [DONE]\r\n\r\n`);
  });
  const config = openStudioTestConfig('man-633-b4-');
  const { route, configure } = localTeachingModel('b4-m', '11111111-2222-4333-8444-555555555555', `${llm.origin}/v1`);
  configure(config, 'B4', 'r1', 'route');
  await prepareSessionEvents(db);
  const carePause = openCarePause(db, companion);
  const http = await startStudioHttp(db, {
    carePause, relationReview: openRelationReview(db, content),
    transparency: openTransparency(db, undefined, undefined, { carePaused: carePause.paused }),
  }, { sessions: await openStudio(db, activity, { enableJit: false }) });
  const api = studioJsonApi<Record<string, unknown>>(http.origin);
  const recApi = studioJsonApi<CompanionReconciliation>(http.origin);
  const runWorker = () => relayPending(db, async (_, intent) => {
    const ref = await acknowledgeStartedWork(db, intent, { deriver: learningToolsMethod });
    if (ref) await teach(db, ref, undefined, [], undefined, carePause);
  }, { deriver: learningToolsMethod });
  const runTurn = async (reqId: string, q: string, plan: (r: number, log: ToolLog, tid: string) => MockStep) => {
    [round, toolLog, names, planFn] = [0, new Map(), new Map(), plan];
    const afterTick = await clock();
    const started = await api('POST', '/api/sessions', { caseId: 'companion', requestId: reqId, question: q, route });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    activeTurn = String(started.body.id);
    await runWorker();
    return { sessionId: activeTurn, afterTick, toolLog };
  };
  const acceptBoth = async (ws: readonly WorkspaceWriteView[]) => (await Promise.all([
    api('POST', `/api/proposals/${propId(ws, 'takeaway')}/accept`, {}),
    api('POST', `/api/proposals/${propId(ws, 'relation')}/accept`, {}),
  ])).map(r => r.status);
  const recHttp = (id: string) => recApi('GET', `/api/sessions/${id}/reconciliation`);
  const rec = (turnId: string, afterTick: Tick) => readCompanionReconciliation(db, { turnIds: [turnId], afterTick });
  const turnWrites = async (id: string) =>
    ((await api('GET', `/api/sessions/${id}`)).body.turns as { writes?: readonly WorkspaceWriteView[] }[])[0]
      ?.writes ?? [];

  try {
    const anchor = { paperId: p!, paperRev: 1, attemptId: a!, attemptRev: 2, itemId: 'q1' };
    const slots = [{ kind: 'concept' as const, id: cA }, { kind: 'textbook_page' as const, id: pg! }];
    const edgeUpd = (expectedRev: number, scopeText: string) => ({
      action: 'update_edge', edgeId: eAB!, expectedRev, expectedAccessEpoch: '0',
      kind: 'contrasts_with', from: cA, to: cB!, scope: scopeText, reason: '细化',
    });
    const edgeWdr = (expectedRev: number) =>
      ({ action: 'withdraw_edge', edgeId: eAB!, expectedRev, expectedAccessEpoch: '0', reason: '撤边' });
    const explains = { kind: 'explains', from: pg!, fromBlockId: 'b-intro', to: cA, scope: '加边' };
    const takeCall = (tid: string, excerpt: string, start: number): CallTuple => ['propose_takeaway', {
      kind: 'own_words_takeaway', ...anchor,
      quote: { sourceId: tid, sourceRev: 1, start, end: start + excerpt.length, excerpt },
    }];
    const allSlotsLive = () => Promise.all(slots.map(t => readLivingSlot(db, t))).then(xs => xs.every(Boolean));
    const expectZero = async (
      tid: string, afterTick: Tick, proposed = 0,
      extra: { dim?: Record<string, unknown>; usage?: Record<string, unknown> } = {},
    ) => expect(await rec(tid, afterTick)).toMatchObject({
      dimensions: { proposed: { count: proposed }, accepted: { count: 0 }, undone: { count: 0 }, ...extra.dim },
      writes: { actionFactWrites: 0, totalFactWrites: 0, livingSlotRefreshes: 0 },
      ...(extra.usage ? { usage: extra.usage } : {}),
    });

    // 路径 2：拒绝边界（carePause / turn_only / curiosity / 仅存储 / L3 考期与目标）
    await carePause.pause('b4-p2-care');
    const care = await runTurn('b4-p2-care', '关怀暂停尝试写入', r => [
      step([50, 15], ...find('manage_activity', 'evolve_graph')),
      step([60, 20], ['read_context', { intent: 'tutoring' }], ['manage_activity', todoArg('越权', '2026-06-20')],
        ['evolve_graph', edgeWdr(1)], ['refresh_living_slots', { targets: [slots[0]!] }]),
      say([30, 10], '关怀暂停中，未做写入。'),
    ][r]!);
    const careEdge = await executeSaveEdge(db, scope(care.sessionId), explains, 1);
    expect(careEdge).toMatchObject({ ok: false, code: 'access_revoked' });
    await expectZero(care.sessionId, care.afterTick, 0, { usage: { modelCalls: 3, totalTokens: 185 } });
    await carePause.resume();

    const tickTo = await clock();
    for (const res of await Promise.all([
      executeManageActivityExtended(db, 'create_todo', todoArg('仅本轮', '2026-06-21'),
        { ...scope(to!), step: 1, known: () => false, track() {} }),
      executeEvolveGraph(db, scope(to!), edgeWdr(1), 2), executeSaveEdge(db, scope(to!), explains, 3),
    ])) expect(res).toMatchObject({ ok: false, code: 'access_revoked' });
    expect(await executeRefreshLivingSlots(db, scope(to!), { targets: [slots[0]!] }, 4))
      .toMatchObject({ ok: true, data: { status: 'skipped', reason: 'turn_only', touchedFacts: 0 } });
    await expectZero(to!, tickTo);

    const l3 = await runTurn('b4-p2-l3', '读取私有并设考期和目标', r => [
      step([40, 15], ...find('manage_activity')),
      step([70, 25], ['open_learning', { refs: [sec!, cur!] }],
        ['manage_activity', { action: 'draft_exam', date: '2026-07-01', scope: ['力学'], learnerAuthorized: true }],
        ['manage_activity', { action: 'draft_goal', goalText: '攻克动量', learnerAuthorized: true }]),
      say([30, 10], '已起草考期与目标，待确认。'),
    ][r]!);
    const l3Dump = JSON.stringify([...l3.toolLog.values()]);
    for (const s of ['机密私有材料', 'TOP_SECRET', '旷野漫游概念']) expect(l3Dump).not.toContain(s);
    expect(toolOut(l3.toolLog, 'manage_activity')).toMatchObject([
      { ok: true, data: { status: 'proposed', level: 3 } }, { ok: true, data: { status: 'proposed', level: 3 } },
    ]);
    expect(await readActivitySurface(db)).toMatchObject({ rules: [], goal: { state: 'empty' } });
    await expectZero(l3.sessionId, l3.afterTick, 2);
    // S4 + C1: L3 红灯提议缺显式确认被拒(409)，带确认通过，重复采纳映射 409，accessEpoch 漂移拦截
    const l3W = await turnWrites(l3.sessionId);
    const l3Exam = l3W.find(x => x.activity?.status === 'proposed' && x.activity.action === 'draft_exam')!;
    const l3ExamPid = (l3Exam.activity as { proposalId: string }).proposalId;
    expect(await api('POST', `/api/proposals/${l3ExamPid}/accept`, {}))
      .toMatchObject({ status: 409, body: { code: 'red_light_confirmation_required' } });
    expect((await api('POST', `/api/proposals/${l3ExamPid}/accept`, { confirmRedLight: true })).status).toBe(200);
    expect(await api('POST', `/api/proposals/${l3ExamPid}/reject`, {}))
      .toMatchObject({ status: 409, body: { code: 'proposal_decided' } });
    const examUpd = await executeManageActivityExtended(db, 'draft_exam', {
      ruleId: l3Exam.id, expectedRev: 1, date: '2026-07-02', scope: ['力学'], learnerAuthorized: true,
    }, { ...scope(l3.sessionId), step: 9, known: () => true, track() {} });
    expect(examUpd.ok).toBe(true);
    await mutateFactAccess(db, factId(l3Exam.id), { bumpEpoch: true });
    const updPid = examUpd.ok ? (examUpd.data as { proposal_id: string }).proposal_id : '';
    expect(await api('POST', `/api/proposals/${updPid}/accept`, { confirmed: true }))
      .toMatchObject({ status: 409, body: { code: 'revision_conflict' } });

    // 路径 1：真实跨面成功（B1 → ask_learner → B2 微卷/口诀/待办 → B3 图谱/活槽 → 全表面重读）
    const quote = '先画受力再列式';
    const qPrompt = `查错题，按我的口诀「${quote}」安排微卷和待办`;
    const p1 = await runTurn('b4-p1-main', qPrompt, (r, _log, tid) => [
      step([120, 40], ['search_learning', { kind: 'attempt' }],
        ...find('prepare_targeted_action', 'propose_takeaway', 'manage_activity', 'evolve_graph')),
      step([140, 35], ['open_learning', { refs: [p!, a!, cA, cB!, pg!] }]),
      step([110, 30], ['ask_learner', {
        kind: 'numeric_with_unit', prompt: '2秒走10米速度？', unit: 'm/s', acceptedUnits: ['m/s'],
        expectedValue: 5, tolerance: 0.1, intent: 'micro_check', conceptIds: [cA],
      }]),
      step([160, 50], ['prepare_targeted_action', { kind: 'micro_paper', count: 1, anchor }],
        takeCall(tid, quote, qPrompt.indexOf(quote)), ['manage_activity', todoArg('复练微卷', '2026-06-16')]),
      step([150, 45], ['evolve_graph', edgeUpd(1, '守恒条件辨析')], ['refresh_living_slots', { targets: slots }]),
      say([100, 20], '已查清错题并备好微卷、口诀、待办与图谱更新建议。'),
    ][r]!);
    const pending = (await studioHost(db).snapshot(tx => currentPrompt(tx, p1.sessionId)))!;
    expect((await api('POST', `/api/interactions/${pending.checkId}/respond`, {
      requestId: 'b4-ask-1',
      answers: [{ slotId: 'answer', path: '', value: { kind: 'numeric', value: 5, unit: 'm/s' } }],
    })).status).toBe(202);
    await runWorker();

    const w1 = await turnWrites(p1.sessionId);
    const targetW = w1.find(x => x.targeted?.status === 'candidate')!;
    const todoW = w1.find(x => x.activity?.status === 'saved')!;
    const todoUndo = (todoW.activity as { undo_token: string }).undo_token;
    expect(await allSlotsLive()).toBe(true);
    expect(await acceptBoth(w1)).toEqual([200, 200]);
    expect((await issueTargetedAction(db, { candidateId: targetW.id, expectedRev: 1, requestId: 'b4-issue-01' }))
      .accounting).toMatchObject({ prepared: true, issued: true, answered: false });
    expect((await readSurfaceTargetedActions(db, { kind: 'paper', id: p! })).items).toHaveLength(1);
    expect(await readTakeawaySurface(db, { kind: 'own_words', paperId: p!, attemptId: a!, itemId: 'q1' }))
      .toMatchObject({ text: quote, sticky: true });
    expect((await readActivitySurface(db)).tasks.some(t => t.id === todoW.id)).toBe(true);
    const gq = { conceptId: cA, hops: 1, direction: 'both' as const, edgeKinds: ['contrasts_with' as const] };
    expect((await readGraphAdjacency(db, gq)).graph?.edges.find(e => e.id === eAB!)?.scope).toBe('守恒条件辨析');
    expect(await executeRefreshLivingSlots(db, scope(p1.sessionId), { targets: [slots[0]!] }, 9))
      .toMatchObject({ ok: true, data: { status: 'refreshed', touchedFacts: 0 } });
    expect(await allSlotsLive()).toBe(true);
    const [origAtt, stickyPage] = await studioHost(db).snapshot(tx => Promise.all([
      storageRead(tx).fact(a!, { mode: 'following' }), storageRead(tx).fact(pg!, { mode: 'following' }),
    ]));
    expect([(origAtt.value as { answers: Record<string, unknown> }).answers.q1, stickyPage.ref.rev,
      (stickyPage.value as { blocks: unknown }).blocks]).toEqual([9, 1, pgBlk]);

    const rec1 = (await recHttp(p1.sessionId)).body;
    expect(rec1.dimensions.candidates.ids).toContain(a!);
    expect([rec1.dimensions.read.count >= 5, rec1.dimensions.used.count >= 5]).toEqual([true, true]);
    expect(rec1).toMatchObject({
      dimensions: { proposed: { count: 3 }, accepted: { count: 3 }, undone: { count: 0 } },
      usage: {
        modelCalls: 6, promptTokens: 780, completionTokens: 220, totalTokens: 1000,
        settledMicros: '0', heldMicros: '0',
      },
      writes: { livingSlotRefreshes: 2, undoFactWrites: 0 },
    });
    expect([typeof rec1.usage.settledMicros, typeof rec1.usage.heldMicros]).toEqual(['string', 'string']);
    expect(await api('POST', `/api/proposals/${propId(w1, 'takeaway')}/reject`, {}))
      .toMatchObject({ status: 409, body: { code: 'proposal_decided' } });
    expect(rec1.writes.actionFactWrites).toBeGreaterThanOrEqual(7);
    const recent = ((await api('GET', '/api/ai/activity')).body.usage as {
      recentCalls: { ownerId: string; totalTokens: number }[];
    }).recentCalls;
    expect(recent.filter(c => c.ownerId === p1.sessionId).reduce((s, c) => s + (c.totalTokens ?? 0), 0)).toBe(1000);

    // 路径 3：L1 撤回恢复原表面 + 撤回对账 + 二次重复撤回幂等安全
    expect(await undoActivityAction(db, todoUndo)).toMatchObject({ state: 'done', replayed: false });
    expect((await readActivitySurface(db)).tasks.some(t => t.id === todoW.id)).toBe(false);
    expect((await turnWrites(p1.sessionId)).find(x => x.id === todoW.id)?.activity).toEqual({ status: 'withdrawn' });
    expect(await rec(p1.sessionId, p1.afterTick)).toMatchObject({
      dimensions: { undone: { count: 1, ids: [todoUndo] } }, writes: { undoFactWrites: 1 },
    });
    expect(await undoActivityAction(db, todoUndo)).toMatchObject({ state: 'done', replayed: true });
    await expect(undoActivityAction(db, todoUndo, 'req-2')).rejects.toMatchObject({ kind: 'command_already_undone' });
    expect((await rec(p1.sessionId, p1.afterTick)).writes.undoFactWrites).toBe(1);

    // S2 + S3: 独立会话 B 的写入/撤回/活槽刷新不漏入 p1；擦除非根回合不进 turnIds；非法 ULID 404
    const pB = await runTurn('b4-s2-iso', '独立会话写入并刷新活槽', r => [
      step([30, 10], ...find('manage_activity', 'refresh_living_slots')),
      step([40, 10], ['manage_activity', todoArg('会话B待办', '2026-06-19')],
        ['refresh_living_slots', { targets: [{ kind: 'concept', id: cB! }] }]),
      say([20, 5], '会话B完成。'),
    ][r]!);
    const todoUndoB = ((await turnWrites(pB.sessionId)).find(x => x.activity?.status === 'saved')?.activity as
      { undo_token: string }).undo_token;
    await undoActivityAction(db, todoUndoB);
    const recP1AfterB = (await recHttp(p1.sessionId)).body;
    expect(recP1AfterB).toMatchObject({
      dimensions: { undone: { count: 1, ids: [todoUndo] } },
      writes: { undoFactWrites: 1, livingSlotRefreshes: 2 },
    });
    expect(recP1AfterB.writes.commands.some(c => c.id === todoUndoB)).toBe(false);
    const nonRoot = idOf('s3-sub');
    await seedStudio(db, async (_s, tx, tick) => {
      await seedStudioFact(tx, tick, nonRoot, 'activity.studyTurn', {
        caseId: 'companion', sessionId: pB.sessionId, parentId: pB.sessionId, answer: '待擦除追问',
        model: 'm', providerId: 'p', protocol: 'openai', baseUrl: 'http://localhost',
      }, ['storage', 'teaching'], { author: 'learner' });
    });
    await eraseOriginal(db, { learner: studioLearner }, {
      root: nonRoot, expectedRev: 1 as Revision, requestId: commandId(stableId('b4-er-sub')),
      actor: 'learner', confirmed: true,
    }, async () => ({ ids: [nonRoot], commandTypes: [] }), async () => {});
    expect((await recHttp(pB.sessionId)).body).toMatchObject({
      turnIds: [pB.sessionId], dimensions: { undone: { count: 1, ids: [todoUndoB] } },
      writes: { undoFactWrites: 1, livingSlotRefreshes: 1 },
    });
    await expect(readCompanionSessionReconciliation(db, 'not-a-ulid')).rejects.toMatchObject({ status: 404 });

    // 路径 4：并发过版（rev/epoch 漂移后写入、L2 采纳与发放安全 409，零半落盘）
    const p4 = await runTurn('b4-p4-stale', '记下「并发过版口诀」并改边', (r, _log, tid) => [
      step([50, 15], ...find('propose_takeaway', 'evolve_graph')),
      step([60, 15], ['open_learning', { refs: [p!, a!, cA, cB!] }]),
      step([70, 20], takeCall(tid, '并发过版口诀', 3), ['evolve_graph', edgeUpd(2, '过版边')]),
      say([30, 10], '已起草待审。'),
    ][r]!);
    const w4 = await turnWrites(p4.sessionId);
    await mutateFactAccess(db, [eAB!, p!], { bumpEpoch: true });
    const tickDrift = await clock();
    expect(await acceptBoth(w4)).toEqual([409, 409]);
    expect(await executeEvolveGraph(db, scope(p4.sessionId), edgeWdr(2), 9))
      .toMatchObject({ ok: false, code: 'version_conflict' });
    await expectZero(p4.sessionId, tickDrift, 2);
    expect(await readTargetedActionStatus(db, targetW.id)).toBeNull();

    // 路径 5：执行中途撤权 / memoryHold / 擦除 → 游标失效、活槽清空、零泄漏
    let savedCursor = '';
    const p5a = await runTurn('b4-p5a-cur', '分页检索并读取资料', (r, log) => {
      if (r === 1) {
        const hit = toolOut(log, 'search_learning')[0] as { data?: { nextCursor?: string } } | undefined;
        savedCursor = String(hit?.data?.nextCursor ?? '');
      }
      return [
        step([55, 15], ['search_learning', { kind: 'concept', tags: ['b4p5'], pageSize: 5 }],
          ['open_learning', { refs: [cA, pg!, er!] }]),
        say([30, 10], '首轮完成。'),
      ][r]!;
    });
    expect(savedCursor.length).toBeGreaterThan(8);
    await mutateFactAccess(db, cA, { purpose: ['storage'], bumpEpoch: true });
    await hold('b4-hold-p', pg!);
    await eraseOriginal(db, { learner: studioLearner }, {
      root: er!, expectedRev: 1 as Revision, requestId: commandId(stableId('b4-er')),
      actor: 'learner', confirmed: true,
    }, async () => ({ ids: [er!], commandTypes: [] }), async () => {});
    const p5b = await runTurn('b4-p5b-rev', '失权暂缓擦除后复查', r => [
      step([45, 15], ...find('refresh_living_slots')),
      step([65, 20], ['search_learning', { kind: 'concept', tags: ['b4p5'], pageSize: 5, cursor: savedCursor }],
        ['open_learning', { refs: [cA, pg!, er!] }], ['refresh_living_slots', { targets: slots }]),
      say([25, 10], '已停止读取。'),
    ][r]!);
    const dump5 = JSON.stringify([...p5b.toolLog.values()]);
    expect(dump5).toContain('basis_stale');
    for (const s of ['动量守恒', '力学讲义页', 'ERASE_MARK', 'ERASE_BODY']) expect(dump5).not.toContain(s);
    expect(await readLivingSlot(db, { kind: 'concept', id: cA })).toBeNull();
    const r5a = (await recHttp(p5a.sessionId)).body.dimensions;
    for (const dim of [r5a.read.ids, r5a.candidates.ids, r5a.used.ids]) {
      expect([dim.includes(cA), dim.includes(pg!), dim.includes(er!)]).toEqual([false, false, false]);
    }
    const rP1Rev = (await recHttp(p1.sessionId)).body;
    for (const dim of [rP1Rev.dimensions.read.ids, rP1Rev.dimensions.candidates.ids, rP1Rev.dimensions.used.ids]) {
      expect(dim.includes(cA)).toBe(false);
    }
    for (const dim of [rP1Rev.dimensions.proposed.ids, rP1Rev.dimensions.accepted.ids]) {
      expect([dim.includes(targetW.id), dim.includes(propId(w1, 'takeaway')), dim.includes(propId(w1, 'relation'))])
        .toEqual([false, false, false]);
    }
    expect(rP1Rev.writes.livingSlotRefreshes).toBe(0);
    await hold('b4-hold-s', p5a.sessionId);
    expect((await recHttp(p5a.sessionId)).status).toBe(404);

    // 路径 6：无解路径（无合格题位/无概念锚点）→ 不编造、返回 not_found、0 写入
    const anc6 = { paperId: p6p!, paperRev: 1, attemptId: p6a!, attemptRev: 2, itemId: 'q1' };
    const p6 = await runTurn('b4-p6-empty', '无题库映射错题出微卷或变式', r => [
      step([55, 15], ['open_learning', { refs: [p6p!, p6a!] }], ...find('prepare_targeted_action')),
      step([75, 25], ['prepare_targeted_action', { kind: 'micro_paper', anchor: anc6, count: 1 }],
        ['prepare_targeted_action', { kind: 'isomorphic_variant', anchor: anc6, count: 1 }],
        ['prepare_targeted_action', { kind: 'targeted_classroom', anchor: anc6 }]),
      say([40, 10], '无合格题位，未补造题目。'),
    ][r]!);
    expect(toolOut(p6.toolLog, 'prepare_targeted_action')).toMatchObject([
      { ok: false, code: 'not_found' }, { ok: false, code: 'not_found' }, { ok: false, code: 'not_found' },
    ]);
    await expectZero(p6.sessionId, p6.afterTick, 0, {
      dim: { read: { ids: expect.arrayContaining([p6p!, p6a!]) } },
      usage: { modelCalls: 3, promptTokens: 170, completionTokens: 50, totalTokens: 220 },
    });
  } finally {
    await Promise.all([http.close(), llm.close()]);
    config.close();
    vi.useRealTimers();
  }
});
