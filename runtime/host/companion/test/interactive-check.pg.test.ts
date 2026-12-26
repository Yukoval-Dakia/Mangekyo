import { openCapturePapers } from '../../classroom-workbook/capture-papers.ts';
import { openClassrooms } from '../../classroom-workbook/classroom.ts';
import { readCognitionEvents } from '../../classroom-workbook/test/workbook-evidence.ts';
import { openTextbook } from '../../knowledge/textbook.ts';
import { expect, vi } from 'vitest';
import { createToolResultArchive, globalTurnSteeringRegistry } from '@mangekyo/executor-agent-platform';
import { currentPrompt, learnerInteraction } from '../interactions.ts';
import { blockWorkForSlot, createAgentCheckpointStore, openDurableJobs, readLearnerClock, requestWork } from '@mangekyo/kernel/host-api';
import { responseFrame, sseResponse, toolCall } from '../../../../executors/teaching/test/chat.ts';
import { recallLearnerMemory } from '../../knowledge/learner-context.ts';
import {
  confirmedTeachingMethod, learningToolsMethod, slotType, stableId, studioHost, studioLearner,
} from '../../core/identity.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { registerActiveTurn } from '../../core/session-effects.ts';
import { getSession, loadHistory, sessionMountPermissions, unavailableReplyMessage } from '../sessions.ts';
import { jsonBody, startStudioHttp } from './fixtures/studio-http.ts';
import {
  mutateFactAccess, seedMemoryHold, seedStudioFacts, startTeachingClock, studioPgTest,
} from './fixtures/studio-pg.ts';
import { loadStudioTestModules, saveTurnDirective, studioTestCommands } from './modules.ts';
import { validateJsonSchemaArgs } from '@mangekyo/contracts/agent-harness';
import { displayArtifactSchema, mountArtifact } from '../../classroom-workbook/presentation-store.ts';
import { openCarePause } from '../../core/care-pause.ts';
import {
  answers, checks, controls, demo, genuiRows, invalidMarkup, openInteraction, prompt, readPrompt,
  setInteractionHour, slider, snapshot, task, vectors,
} from './interactive-harness.ts';

type Interaction = Awaited<ReturnType<typeof openInteraction>>;

async function postAnswer(
  { api, route }: Interaction, session: string, requestId: string, answer: string, parentId = session,
) {
  const response = await api('POST', '/api/sessions/' + session + '/answers', { requestId, parentId, answer, route });
  expect(response.status, JSON.stringify(response.body)).toBe(202);
  return response.body.currentTurnId;
}

const classroomChat = ({ api, runWorker }: Interaction, room: string) =>
  async (requestId: string, message: string, blockId?: string) => {
    const res = await api('POST', '/api/classrooms/' + room + '/chat', { requestId, message, blockId });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    await runWorker('pending');
    return (res.body as unknown as { turnId: string }).turnId;
  };

studioPgTest('MAN-345 不存在、教学未授权、已合并或暂缓的知识点均不可挂起，诊断不泄露具体状态', async db => {
  startTeachingClock();
  try {
    const id = (key: string) => stableId('man-345', key);
    const concept = { kind: 'concept', title: '私有样本' };
    await seedStudioFacts(db, [
      [id('denied'), 'activity.workspaceEntry', concept, ['storage']],
      [id('merged'), 'activity.workspaceEntry', { ...concept, mergedInto: id('target') }],
      [id('held'), 'activity.workspaceEntry', concept],
      [id('hold'), 'companion.memoryHold', { target: id('held'), held: true }, ['storage']],
    ]);
    const { tool } = learnerInteraction(db, id('session'), id('turn'), false, false);
    const messages = new Set<string>();
    for (const key of ['missing', 'denied', 'merged', 'held']) {
      const result = await tool.execute({ ...prompt, conceptIds: [id(key)] }, {
        round: 0, step: 1, callId: key, priorRead: Promise.resolve(), archive: createToolResultArchive(),
      });
      if (typeof result === 'string' || !('content' in result)) throw Error('Expected invalid_args');
      expect(JSON.parse(result.content)).toMatchObject({ code: 'invalid_args', field: 'conceptIds', retryable: false });
      expect(result.content).not.toContain(id(key));       expect(result.content).not.toContain('私有样本');
      messages.add(result.content);
    }
    expect(messages.size).toBe(1);
  } finally { vi.useRealTimers(); }
});

for (const scope of ['complete', 'partial', 'unsupported', 'unsupported-cited', 'edit']) {
  studioPgTest(`MAN-457 笔记同版首轮取证、引用与撤权（${scope}）`, async db => {
    const partial = scope !== 'complete';
    const id = stableId('man-457-note'), title = '观测日志', quote = '复测编号为琥珀七九。';
    const tail = '尾部校验码', markdown = quote + (partial ? '复核风向🍀。'.repeat(80) + tail : '');
    const reply = (scope === 'unsupported-cited' ? tail : quote) + '[[cite:' + id + ']]';
    const requests: string[] = [];
    await using interaction = await openInteraction(db, (_, __, messages) => {
      const input = JSON.stringify(messages);       requests.push(input);       if (scope === 'unsupported') return tail;
      return input.includes(quote) ? reply : undefined;
    }, true, true);
    const { activity, api, route, runWorker, session } = interaction;
    const { send } = studioTestCommands(db, [activity], 'man457', 'storage', { hooks: createStudioCommandHooks() });
    await send('activity.organizerCreateNote', 'create', { id, title, markdown, materialId: null });
    const ask = (rev: number) => api('POST', '/api/sessions', {
      requestId: 'ask-457-' + rev, caseId: 'companion', route, question: '请引用正文中的复测编号。', currentObject: { kind: 'page', id, rev },
    });
    const label = (rev: number) => api('GET', `/api/workspace/records/${id}/title?kind=page&rev=${rev}`);
    expect(await ask(1)).toMatchObject({ status: 403, body: { code: 'current_record_unavailable' } });
    expect((await label(1)).body).toBeNull();
    await send('activity.setWorkspaceTeaching', 'grant', { id, expectedRev: 1, enabled: true });
    expect((await label(2)).body).toEqual({ id, kind: 'page', rev: 2, title });
    const start = await ask(2);
    expect(start.status).toBe(202);
    await runWorker();
    const turn = (await session(start.body.id)).turns[0]!;
    expect(turn).toMatchObject({ reads: [{ id, rev: 2, truncated: partial }],
      workspaceBasis: [{ id, rev: 2, mode: 'pinned', type: 'activity.organizerNote' }] });
    expect(requests).toHaveLength(1);
    expect(turn.reads[0]!.text).toContain(quote);
    expect(requests[0]).toContain(turn.reads[0]!.text);
    expect(requests[0]).not.toContain(tail);
    if (scope.startsWith('unsupported')) expect(turn.message).not.toContain(tail);
    else expect(turn.message).toContain(reply);
    if (scope === 'edit')
      await send('activity.organizerSaveNote', 'edit', { id, title, expectedRev: 2, markdown: tail, materialId: null });
    else await send('activity.setWorkspaceTeaching', 'revoke', { id, expectedRev: 2, enabled: false });
    expect((await label(2)).body).toBeNull();
    expect(JSON.stringify(await session(start.body.id))).not.toContain(quote);
  });
}

studioPgTest('MAN-400 演练建议只读，夜间与照护暂停不启动会话，直接求助仍能收到回复', async db => {
  await using interaction = await openInteraction(db, round => '分步答复' + round);
  const { api, start, canAsk } = interaction;
  const clock = () => studioHost(db).snapshot(tx => readLearnerClock(tx));
  const check = async (zone: string, blockedReason: string | null, overriddenByLearner = false) => {
    const before = await clock();
    const path = '/api/learner/autonomy-readiness?timeZone=' + zone + '&hour=12&override=full_support';
    expect(await api('GET', path)).toMatchObject({ status: 200, body: {
      decision: { safetyFallbackReason: overriddenByLearner ? 'learner_override' : blockedReason, overriddenByLearner },
      soloFlight: { state: blockedReason ? 'blocked' : 'candidate', blockedReason,
        active: false, assistantMuted: false, startedAt: null } } });
    expect(await clock()).toEqual(before);
  };
  vi.setSystemTime(new Date('2026-06-15T13:15:00Z'));
  await check('UTC', null), await check('UTC', null), await check('Asia/Tokyo', 'tired_night');
  expect(canAsk).toHaveLength(0);
  const ask = async (index: number) => {
    const id = await start('direct-help-' + index, '请帮我看看下一步怎么做');
    expect(await getSession(db, id)).toMatchObject({ status: 'ready', turns: [{ message: '分步答复' + index }] });
  };
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  vi.setSystemTime(new Date(2026, 5, 15, 22, 15));
  await check(local, 'tired_night');
  await ask(0);
  vi.setSystemTime(new Date(2026, 5, 16, 12));
  const [companion] = await loadStudioTestModules('companion');
  const gate = openCarePause(db, companion);
  await gate.pause('pause-400');
  await check('UTC', 'care_paused');
  await check('Asia/Tokyo', 'care_paused');
  await ask(1);
  await gate.resume();
  const support = await api('PUT', '/api/me/persona', { temporaryFullSupport: true });
  expect(support.body).toMatchObject({ temporaryFullSupportActive: true });
  await check(local, null, true);
  expect((await api('GET', '/api/me/persona')).body).toMatchObject({ revision: 1, temporaryFullSupportActive: true });
  await ask(2);
  expect(canAsk).toHaveLength(3);
});

studioPgTest('MAN-377 历史和事件流区分截断、未确认调用和关闭工作区', async db => {
  let length = true, continued = false;
  await using interaction = await openInteraction(db, (round, _, messages) => {
    if (round === 2) {
      config.writeAccess({ version: 1, routes: {} });
      return '失效后不可见';
    }
    continued = messages.some(m => m.role === 'assistant' && m.content === '先看 $Q');
    if (!length) return sseResponse(responseFrame({}, 'm-context', 'stop') + responseFrame({ content: 'private-key 上游错误' }, 'm-context', 'stop'));
    return sseResponse(responseFrame({ content: '先看 $Q' }, 'm-context', 'length') + 'data: [DONE]\n\n');
  }, true);
  const { api, origin, start, canAsk, route, config, runWorker } = interaction;
  const id = await start('length-377'), path = '/api/sessions/' + id;
  for (const [status, failureKind] of [['failed', 'length'], ['unknown', 'transport'], ['failed', 'workspace']]) {
    const { body } = await api('GET', path);
    expect(body).toMatchObject({ status, failureKind });
    expect((await sessionMountPermissions(db, id)).unavailableTurnIds).toContain(body.currentTurnId);
    const frame = await (await fetch(origin + path + '/events', { signal: AbortSignal.timeout(3000) })).text();
    const terminal = JSON.parse(frame.match(/data: (.+)/)![1]!).session;
    expect(terminal).toMatchObject({ status, failureKind });
    if (length) {
      for (const view of [body, terminal, (await api('GET', path)).body]) expect(view).toMatchObject({ interruptedReply: '先看 $Q' });
      config.writeAccess({ version: 1, routes: {} });
      expect((await api('GET', path)).body).toMatchObject({ interruptedReply: null });
      config.writeAccess({ version: 1, routes: { default: {
        enabled: true, baseUrl: route.baseUrl, protocol: route.protocol, revision: 'r1', credentialRevision: route.accountRevision,
      } } });
    } else expect(continued).toBe(true);
    expect(JSON.stringify(body) + frame).not.toMatch(/private-key|test-key|上游错误|失效后不可见/);
    if (failureKind === 'workspace') break;
    length = false;
    await postAnswer(interaction, id, 'retry-' + failureKind, '继续', body.currentTurnId);
    await runWorker();
  }
  expect(canAsk.length).toBe(3);
}, { timeout: 20000 });

studioPgTest('MAN-377 附件失效后刷新和事件流同时撤回截断草稿', async db => {
  await using interaction = await openInteraction(db, () =>
    sseResponse(responseFrame({ content: '附件中的片段' }, 'm-context', 'length') + 'data: [DONE]\n\n'));
  const { api, origin, route, runWorker } = interaction;
  const id = stableId('material', 'attachment-377');
  await seedStudioFacts(db, [[id, 'activity.textMaterial', { title: '材料', text: '附件中的片段' }, ['storage', 'teaching']]]);
  const start = await api('POST', '/api/sessions', { caseId: 'companion', requestId: 'attachment-377',
    question: '请讲解', attachment: { id, mode: 'ask' }, route });
  expect(start.status, JSON.stringify(start.body)).toBe(202);
  await runWorker({ deriver: confirmedTeachingMethod });
  const path = '/api/sessions/' + start.body.id;
  expect((await api('GET', path)).body).toMatchObject({ interruptedReply: '附件中的片段', attachment: { id } });
  await mutateFactAccess(db, id, { purpose: ['storage'], bumpEpoch: true });
  const frame = await (await fetch(origin + path + '/events', { signal: AbortSignal.timeout(3000) })).text();
  for (const view of [JSON.parse(frame.match(/data: (.+)/)![1]!).session, (await api('GET', path)).body])
    expect(view).toMatchObject({ interruptedReply: null });
});

studioPgTest('MAN-372 a withdrawn workbook basis ends the turn without replaying it on refresh', async db => {
  await using interaction = await openInteraction(db, round =>
    ['早先的回复', prompt, '仅限原卷的讲解'][round], true);
  const { activity, api, origin, runWorker, start, respond, canAsk, route } = interaction;
  const { send } = studioTestCommands(db, [activity], 'man372', 'storage', { hooks: createStudioCommandHooks() });
  const id = await start('first-372'), path = '/api/sessions/' + id;
  const reload = () => interaction.session(id);
  const paperId = stableId('man372-paper'), attemptId = stableId('man372-attempt');
  const question = { id: 'q1', kind: 'numeric', prompt: '试卷计算题', answer: 4, tolerance: 0, unit: null, explanation: null };
  await send('activity.saveWorkbookPaper', 'paper', { id: paperId, data: {
    title: '独立小测', materialId: null, savedAt: new Date().toISOString(), questions: [question] } });
  const grant = (id: string, key: string, enabled: boolean, expectedRev = 1) =>
    send('activity.setWorkspaceTeaching', key, { id, expectedRev, enabled });
  await grant(paperId, 'paper-use', true);
  await send('activity.submitWorkbookAttempt', 'attempt', { id: attemptId, data: {
    paperId, requestId: 'original-372', submittedAt: new Date().toISOString(), answers: { q1: '17' } } });
  await grant(attemptId, 'attempt-use', true);
  const label = () => api('GET', `/api/workspace/records/${attemptId}/title?kind=attempt&rev=2`);
  expect((await label()).body).toMatchObject({ id: attemptId, title: expect.stringContaining('独立小测') });
  const next = await api('POST', path + '/answers', { parentId: id, requestId: 'second-372', answer: '看看这份原答',
    route, currentObject: { kind: 'attempt', id: attemptId, rev: 2 } });
  expect(next.status, JSON.stringify(next.body)).toBe(202);
  const turn = next.body.currentTurnId;
  expect((await reload()).status).toBe('pending');
  await runWorker();
  const checkId = await readPrompt(origin, id);
  expect((await respond(checkId, { answers })).status).toBe(202);
  await runWorker();
  expect(await createAgentCheckpointStore(db, studioLearner, id).status(turn)).toBe('completed');
  const complete = await reload();
  expect(complete.turns.at(-1)?.message, JSON.stringify(complete)).toBe('仅限原卷的讲解');
  expect(complete.interactionReceipts?.[0]?.checkId).toBe(checkId);
  expect((await sessionMountPermissions(db, id)).unavailableTurnIds).toEqual([]);
  await grant(paperId, 'revoke', false, 2);
  expect((await label()).body).toBeNull();
  expect((await sessionMountPermissions(db, id)).unavailableTurnIds).toEqual([turn]);
  const work = async () => (await db.query('SELECT id, generation, state FROM work WHERE slot_key=$1', [turn])).rows;
  const finished = await work(), calls = canAsk.length;
  expect(finished).toMatchObject([{ state: 'satisfied' }]);
  for (const restore of [false, true]) {
    if (restore) await grant(paperId, 'restore', true, 3);
    const history = await reload();
    expect(history.status, JSON.stringify(history)).toBe('ready');
    expect(history.turns.map(t => t.message)).toEqual(['早先的回复', unavailableReplyMessage]);
    expect(history.turns.at(-1)).toMatchObject({ action: 'reply_unavailable', artifacts: [], reads: [], evidenceIds: [] });
    expect(history.interactionReceipts).toBeUndefined();
    expect(history.pendingAnswer).toBeUndefined();
    expect(history.currentObject).toBeUndefined();
    const stream = await fetch(origin + path + '/events', { signal: AbortSignal.timeout(3000) });
    const frame = await stream.text();
    expect(frame).toContain('event: complete');
    expect(JSON.parse(frame.match(/data: (.+)/)![1]!)).toEqual({
      session: { id, caseId: 'companion', currentTurnId: turn, status: 'ready' }, message: unavailableReplyMessage });
    expect(JSON.stringify(history) + frame).not.toMatch(/仅限原卷的讲解|试卷计算题|独立小测/);
    expect(await work()).toEqual(finished);
    expect(canAsk.length).toBe(calls);
  }
  const slotKey = await postAnswer(interaction, id, 'third-372', '换个话题', turn);
  expect(slotKey).not.toBe(turn);
  for (const [status, code, failureKind] of [
    ['failed', '', 'failed'], ['failed', 'transport_error', 'transport'], ['unknown', 'other', 'unconfirmed'],
  ] as const) {
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      blockWorkForSlot(tx, tick, slotType, slotKey, { status, code, message: code ? '权限 超时 private-key' : '' })));
    const current = await reload();
    expect(current).toMatchObject({ status, failureKind, pendingAnswer: '换个话题' });
    expect(JSON.stringify(current)).not.toMatch(/权限|超时|private-key/);
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
      requestWork(tx, tick, { slotType, slotKey, deriver: learningToolsMethod }, 'routed_pending')));
    const retry = await reload();
    expect(retry).toMatchObject({ status: 'pending', currentTurnId: slotKey });
    expect(retry).not.toHaveProperty('failureKind');
  }
  await runWorker();
  expect((await reload()).status).toBe('ready');
}, { timeout: 20000 });

studioPgTest('MAN-299 resumes the same tool calls, caps prompts, and abandons on free text', async db => {
  const conceptId = stableId('interaction', 'addition');
  await using interaction = await openInteraction(db, round =>
    [3, 5].includes(round) ? undefined : {
      ...prompt, fallback: '请填四。',
      ...(round === 0 && {
        slots: [{ slotId: 's', fields: [{ kind: 'text' }] }],
        check: { evaluator: 'discrete', criteria: [{ slotId: 's', value: answers[0]!.value }] },
      }),
      ...(round === 1 && { intent: 'probe' }), ...(round === 4 && { intent: 'diagnose', conceptIds: [conceptId] }),
    });
  const { activity, api, origin, results, runWorker, start, respond } = interaction;
  const turn = await start('first-probe');
  const store = createAgentCheckpointStore(db, studioLearner, turn);
  expect(await store.status(turn), JSON.stringify(await getSession(db, turn))).toBe('suspended');
  const first = await readPrompt(origin, turn);
  expect((await respond(first, { skipped: true, answers })).status).toBe(400);
  expect((await respond(first, { answers })).status).toBe(202);
  expect((await respond(first, { answers })).status).toBe(409);
  await runWorker();
  expect(JSON.parse(results.get('ask-0')!)).toMatchObject({
    answers, outcome: 'correct', readableAnswers: [{ control: 'InputSlot', inputKind: 'text', value: '四' }],
  });
  const second = await readPrompt(origin, turn);
  expect(second).not.toBe(first);
  const submitted = { turnId: turn, checkId: first, promptSummary: prompt.fallback, state: 'submitted', answers: ['四'] };
  expect(await interaction.receipts(turn)).toEqual([submitted]);
  expect((await respond(second, { skipped: true })).status).toBe(202);
  await runWorker();
  expect(JSON.parse(results.get('ask-1')!)).toMatchObject({
    ok: true, skipped: true, outcome: 'skipped', skippedBy: 'learner', questionClosed: true,
  });
  expect(JSON.parse(results.get('ask-2')!)).toMatchObject({ ok: false, code: 'tool_unavailable' });
  expect(await store.status(turn)).toBe('completed');
  expect((await getSession(db, turn)).status).toBe('ready');
  const skipped = { ...submitted, checkId: second, state: 'skipped', answers: [] };
  expect(await interaction.receipts(turn)).toEqual([submitted, skipped]);
  const checks = await db.query(`SELECT r.data->>'outcome' AS outcome, r.data->>'evidenceTier' AS tier
    FROM facts f JOIN fact_revs r ON r.fact_id=f.id WHERE f.type='activity.interactiveCheck' ORDER BY r.tick`);
  expect(checks.rows).toEqual([{ outcome: 'correct', tier: 'assisted' }, { outcome: 'skipped', tier: 'assisted' }]);
  expect((await db.query("SELECT 1 FROM retrieval_index WHERE fact_type='activity.interactiveCheck'")).rowCount).toBe(1);
  expect((await db.query("SELECT 1 FROM facts WHERE type IN ('content.asset','activity.workbookPaper','activity.workbookAttempt')"))
    .rowCount).toBe(0);
  const { send } = studioTestCommands(db, [activity], 'interactive', 'teaching');
  await send('activity.saveWorkspaceEntry', 'addition', {
    id: conceptId, entry: { kind: 'concept', title: '加法', body: '计算总数', tags: [], links: [] }, basis: [],
  });
  const cold = await start('cold-probe');
  const coldId = await readPrompt(origin, cold);
  expect((await respond(coldId, { answers })).status).toBe(202);
  await runWorker();
  expect((await db.query("SELECT data->>'evidenceTier' AS tier FROM fact_revs WHERE fact_id=$1", [coldId])).rows)
    .toEqual([{ tier: 'independent_witnessed' }]);
  const other = await start('next-probe');
  const pending = await readPrompt(origin, other);
  const next = await api('POST', '/api/sessions/' + other + '/answers', { answer: '换个话题', requestId: 'new-topic', parentId: other });
  expect(next.status).toBe(202);
  expect(next.body.currentTurnId).not.toBe(other);
  expect(await createAgentCheckpointStore(db, studioLearner, other).status(other)).toBe('abandoned');
  expect((await respond(pending, { answers })).status).toBe(409);
  expect((await getSession(db, other)).interactionReceipts).toBeUndefined();
  await mutateFactAccess(db, first, { purpose: ['storage'] });
  expect(await interaction.receipts(turn)).toEqual([skipped]);
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await tx.insert('tombstones', { learner_id: studioLearner, id: second, kind: 'fact', generation: tick });
  }));
  expect(await interaction.receipts(turn)).toBeUndefined();
  await send('activity.setWorkspaceTeaching', 'revoke-turn', { id: cold, expectedRev: 1, enabled: false });
  expect((await getSession(db, cold)).interactionReceipts).toBeUndefined();
}, { timeout: 20000 });

studioPgTest('MAN-665 已接纳的两条追问和首问独立存证，撤权后不能再召回', async db => {
  const quotes = ['先给图', '用短句', '再给例子'];
  await using chat = await openInteraction(db, round => {
    if (round !== 1) return '继续';
    const tool_calls = quotes.map((quote_excerpt, index) => ({ index, ...toolCall('claim-' + index, 'save_belief', {
      action: 'remember', category: 'directive', kind: 'preference', scope: 'general', quote_excerpt,
    }) }));
    return sseResponse(responseFrame({ tool_calls }, 'm-context', 'tool_calls') + 'data: [DONE]\n\n');
  }, true);
  const { id } = (await chat.api('POST', '/api/sessions', {
    requestId: 'man665-ask', caseId: 'companion', question: quotes[0], route: chat.route,
  })).body;
  for (const [i, text] of quotes.slice(1).entries()) await postAnswer(chat, id, 'man665-more-' + i, '请' + text);
  await chat.runWorker();
  const recall = (step: string) => recallLearnerMemory({
    db, owner: { kind: 'session', id: stableId('man665'), step }, scope: { preference: {}, links: [] },
    intent: 'management', beliefTools: true, maxBytes: 8192, maySend: () => true, authorize: async () => {},
  });
  const packet = await recall('after');
  for (const [i, text] of quotes.entries()) {
    expect(JSON.parse(chat.results.get('claim-' + i) ?? '{}')).toMatchObject({ ok: true });
    expect(JSON.stringify(packet?.bundle.data)).toContain(text);
    const fragment = i ? { field: 'steer', index: i - 1, start: 1 } : { field: 'answer', start: 0 };
    expect(packet?.receipt.sent).toContainEqual(expect.objectContaining({
      id, fragment: expect.objectContaining(fragment),
    }));
  }
  await mutateFactAccess(db, id, { purpose: ['storage'], bumpEpoch: true });
  const after = await recall('revoked');
  for (const text of quotes) expect(JSON.stringify(after?.bundle.data)).not.toContain(text);
});

studioPgTest('MAN-566 挂起前后不同字段的挂载失败共用两次额度', async db => {
  await using interaction = await openInteraction(db, round =>
    [{ view: { ...demo, version: 3 } }, prompt, { view: { ...demo, title: 42 } }, { view: demo }][round], true);
  const { start, respond, runWorker, results } = interaction;
  const turn = await start('resume-mount-566');
  const card = await studioHost(db).snapshot(tx => currentPrompt(tx, turn));
  expect(JSON.parse(results.get('ask-0')!)).toMatchObject({ mountFailures: 1, retryable: true });
  expect((await respond(card!.checkId, { answers })).status).toBe(202);
  await runWorker();
  expect(JSON.parse(results.get('ask-2')!)).toMatchObject({ mountFailures: 2, retryable: false });
  expect(JSON.parse(results.get('ask-3')!)).toMatchObject({ ok: false });
  expect(await getSession(db, turn)).toMatchObject({ status: 'ready', turns: [{ artifacts: [] }] });
});

studioPgTest('MAN-381 停问时无提交动作的点选和文本框也不能冒充展示', async db => {
  const controls = [
    { kind: 'selection', id: 'pick', label: '顺序', layout: 'passage', items: [{ id: 'first', label: '唐' }], tail: '', selected: [] },
    { kind: 'note', id: 'note', label: '说明理由' },
  ];
  await using interaction = await openInteraction(db, round => {
    const node = controls[round];
    return node ? { view: { ...demo, sections: [{ ...demo.sections[0], nodes: [node] }] } } : undefined;
  });
  const { start, results } = interaction;
  setInteractionHour(23);
  const turn = await start('read-only-381', '讲讲唐宋的先后顺序。');
  expect(JSON.parse(results.get('ask-0')!)).toMatchObject({ ok: false, mountFailures: 1 });
  expect(JSON.parse(results.get('ask-1')!)).toMatchObject({ ok: false, mountFailures: 2, retryable: false });
  expect(await getSession(db, turn)).toMatchObject({ status: 'ready', turns: [{ artifacts: [] }] });
});

studioPgTest('MAN-381 停问作品保留图片，禁止音频转为跟读录音入口', async db => {
  const asset = (media: string) => ({ ...demo, sections: [{ ...demo.sections[0],
    nodes: [{ kind: 'asset', id: 'a', label: '唐宋', assetId: 'demo', media }] }] });
  const schema = { ...displayArtifactSchema() };
  expect(validateJsonSchemaArgs(schema, asset('image')).ok).toBe(true);
  expect(validateJsonSchemaArgs(schema, asset('audio')).ok).toBe(false);
  await using interaction = await openInteraction(db, round =>
    round < 2 ? { view: asset(round ? 'image' : 'audio') } : undefined, true);
  const { start, results } = interaction;
  setInteractionHour(23);
  const turn = await start('audio-381');
  expect(JSON.parse(results.get('ask-0')!)).toMatchObject({ ok: false });
  expect(JSON.parse(results.get('ask-1')!).data).toMatchObject({ state: 'done', actions: [] });
  expect(await getSession(db, turn)).toMatchObject({
    turns: [{ artifacts: [{ view: { sections: [{ nodes: [{ kind: 'text' }] }] } }] }] });
  const denied = await mountArtifact(db, turn, 3, { view: asset('audio') },
    async () => { throw Error('unexpected write'); }, undefined, true);
  expect(denied).toMatchObject({ ok: false, code: 'invalid_args', field: 'view' });
});

for (const mode of ['night', 'refusal', 'pause', 'sealed']) {
  studioPgTest(`MAN-381 ${mode} 撤下追问，展示作品不能夹带预测`, async db => {
    await using interaction = await openInteraction(db, round =>
      [{ view: demo, predictionPrompt: '哪个更早？' }, { view: demo }][round], true);
    const { start, activity, canAsk, results } = interaction;
    const [companion] = await loadStudioTestModules('companion');
    if (mode === 'night') setInteractionHour(23);
    if (mode === 'pause') await openCarePause(db, companion).pause('pause-381');
    if (mode === 'refusal') {
      const { sendAs } = studioTestCommands(db, [activity, companion], 'refusal-381', 'teaching');
      await saveTurnDirective(sendAs, stableId('refusal-381'), '不要考我', { kind: 'learner_request' });
    }
    const materialId = mode === 'sealed' ? stableId('material-381') : undefined;
    if (materialId) {
      const { send } = studioTestCommands(db, [activity], 'sealed-381', 'storage', { hooks: createStudioCommandHooks() });
      await seedStudioFacts(db, [[materialId, 'activity.textMaterial', { title: '朝代', text: '唐和宋' },
        ['storage', 'teaching']]]);
      await send('activity.saveWorkbookPaper', 'paper', { id: stableId('paper-381'), data: {
        title: '历史', materialId, savedAt: new Date().toISOString(),
        questions: [{ id: 'q1', kind: 'exact', prompt: '唐宋哪个在前？', answers: ['唐'], selfCheck: false }],
      } });
    }
    const turn = await start('display-381', '讲讲唐宋的先后顺序。', materialId);
    expect(canAsk).toEqual([false, false, false]);
    expect(JSON.parse(results.get('ask-0')!)).toMatchObject({ ok: false, mountFailures: 1 });
    const { data } = JSON.parse(results.get('ask-1')!);
    expect(data).toMatchObject({ turnId: turn, state: 'done', actions: [] });
    expect(await studioHost(db).snapshot(tx => currentPrompt(tx, turn))).toBeUndefined();
    expect(await getSession(db, turn)).toMatchObject({ status: 'ready',
      turns: [{ artifacts: [{ mountId: data.mountId, predicting: false, submitted: false }] }] });
  });
}

studioPgTest('MAN-381 白天预测仅授权暂存，夜间续讲仍消费原题回执但不再追问', async db => {
  await using interaction = await openInteraction(db, round =>
    [{ view: demo, predictionPrompt: '哪个更早？' }, prompt][round], true);
  const { start, runWorker, respond, results, canAsk } = interaction;
  const turn = await start('resume-381');
  const store = createAgentCheckpointStore(db, studioLearner, turn);
  expect(await store.status(turn)).toBe('suspended');
  expect(JSON.parse(results.get('ask-0')!).data).toMatchObject({ turnId: turn, actions: ['saveDraft'] });
  const card = await studioHost(db).snapshot(tx => currentPrompt(tx, turn));
  setInteractionHour(23);
  expect((await respond(card!.checkId, { answers })).status).toBe(202);
  await runWorker();
  expect(canAsk).toEqual([true, true, false]);
  expect(JSON.parse(results.get('ask-1')!)).toMatchObject({ ok: true, answers });
  expect(await getSession(db, turn)).toMatchObject({ turns: [{ artifacts: [{ predicting: true, submitted: false }] }] });
  expect(await store.status(turn)).toBe('completed');
});

studioPgTest('MAN-367 自由追问按回执纠正一次只挂起一张可作答卡', async db => {
  await using interaction = await openInteraction(db, (round, receipts) => {
    if (round === 0) return slider('ink');
    if (round !== 1) return;
    const { message } = JSON.parse(receipts.get('ask-0')!);
    return slider(message.match(/\bstroke="(\w+)"/)?.[1] ?? 'ink');
  });
  const { start, runWorker, respond, results } = interaction;
  const turn = await start('fix-color');
  const error = JSON.parse(results.get('ask-0')!);
  expect(error).toMatchObject({ ...invalidMarkup, message: expect.stringMatching(/\bLine\b.*\bstroke\b/) });
  expect(error.message).not.toMatch(/\bink\b/);
  const store = createAgentCheckpointStore(db, studioLearner, turn);
  expect(await store.status(turn)).toBe('suspended');
  const card = await studioHost(db).snapshot(tx => currentPrompt(tx, turn));
  expect(card?.checkId).toBe(stableId('interaction', turn, '1', 'ask-1'));
  expect((await checks(db)).rows).toEqual([]);
  const answers = [{ slotId: 's', path: '', value: { kind: 'numeric', value: 4, unit: null } }];
  expect((await respond(stableId('interaction', turn, '0', 'ask-0'), { answers })).status).toBe(409);
  expect((await respond(card!.checkId, { answers })).status).toBe(202);
  await runWorker();
  expect(JSON.parse(results.get('ask-1')!)).toMatchObject({ answers, readableAnswers: [{ control: 'Slider', value: 4 }] });
  expect(await store.status(turn)).toBe('completed');
  expect((await checks(db)).rows).toEqual([{ id: card!.checkId }]);
});

for (const prior of [false, true]) {
  studioPgTest(`MAN-367 最后一次失败撤下追问并纯文字续讲，已有作答回执=${prior}`, async db => {
    const task = prior ? '你算对了，二加二等于四。' : '二加二等于几？直接回复一个数。';
    await using interaction = await openInteraction(db, round => {
      if (round === 0 && prior) return prompt;
      return round < 2 ? slider('ink') : task;
    });
    const { start, runWorker, respond, results, canAsk } = interaction;
    const turn = await start('bad-color');
    const current = () => studioHost(db).snapshot(tx => currentPrompt(tx, turn));
    const first = await current();
    if (prior) {
      expect((await respond(first!.checkId, { answers })).status).toBe(202);
      await runWorker();
    }
    expect(JSON.parse(results.get('ask-0')!)).toMatchObject(prior ? { ok: true, answers } : invalidMarkup);
    expect(JSON.parse(results.get('ask-1')!)).toMatchObject(invalidMarkup);
    expect(canAsk).toEqual([true, true, false]);
    expect(await current()).toBeUndefined();
    expect(await getSession(db, turn)).toMatchObject({ status: 'ready', turns: [{ message: task, artifacts: [] }] });
    expect((await checks(db)).rows).toEqual(prior ? [{ id: first!.checkId }] : []);
  });
}

studioPgTest('MAN-362 同一 Agent 收到九类控件的原始作答和按路径还原的语义，未设 check 时不代判', async db => {
  const { rows, fields } = genuiRows();
  const continuation = '接下来核对你的作图。';
  await using interaction = await openInteraction(db, round =>
    round === 0 ? { promptMkx: controls, slots: [{ slotId: 's', fields }], intent: 'micro_check' } : continuation);
  const { activity, start, respond, runWorker, results } = interaction;
  const turn = await start('genui-probe');
  const mounted = await studioHost(db).snapshot(tx => currentPrompt(tx, turn));
  expect(mounted, JSON.stringify([...results])).toBeDefined();
  expect((await respond(mounted!.checkId, { answers: rows, answerLabels: [['伪造']] })).status).toBe(400);
  expect((await respond(mounted!.checkId, { answers: rows })).status).toBe(202);
  await runWorker();
  const receipt = JSON.parse(results.get('ask-0')!);
  expect(receipt).toMatchObject({ ok: true, answers: rows, outcome: 'unknown' });
  expect(await createAgentCheckpointStore(db, studioLearner, turn).status(turn)).toBe('completed');
  expect((await getSession(db, turn)).turns.at(-1)?.message).toBe(continuation);
  const history = await interaction.receipts(turn);
  expect(history).toHaveLength(1);
  expect(history![0]).toMatchObject({
    checkId: mounted!.checkId, promptSummary: task, state: 'submitted',
    answers: expect.arrayContaining(['(-4, 8)', '2.00 m']),
  });
  expect(history![0]!.answers.at(-3)).toBe('已选：' + receipt.readableAnswers.at(-3).selected[0].text);
  expect(history![0]!.answers.slice(0, 2)).toEqual(['已选：(x^2)、1', '排序：读题 → 写式']);
  expect(history![0]!.answers.slice(8, 11)).toEqual(['已选：否', '未选中任何项', 'false']);
  expect(history![0]!.answers.slice(-2)).toEqual(['已选 1 项', '已选 1 项']);
  expect(JSON.stringify(history)).not.toMatch(/未选择的干扰项|criteria|readableAnswers|<Formula|grid|\/choice/);
  const { send } = studioTestCommands(db, [activity], 'man376', 'teaching');
  const checkId = stableId('man376', 'legacy');
  await send('activity.recordInteractiveCheck', 'legacy', {
    checkId, turnId: turn, sessionId: turn, conceptIds: [], intent: 'micro_check', promptSummary: '旧题',
    response: { answers: rows.slice(0, 2) }, outcome: 'unknown', occurredAt: new Date().toISOString(),
  });
  await seedMemoryHold(db, stableId('man376', 'hold'), mounted!.checkId);
  expect(await interaction.receipts(turn)).toEqual([{ turnId: turn, checkId, state: 'submitted', promptSummary: '旧题',
    answers: ['已选 2 项', '已排序 2 项'] }]);
  expect(receipt.readableAnswers).toMatchObject([
    { path: '/choice', selected: [{ id: 'b', text: '\\left(\\sym{base}{x^2}\\right)' }, { id: '1', text: '1' }] },
    { ordered: [{ id: 'b', text: '读题' }, { id: '写式', text: '写式' }] },
    { pairs: [{ from: { id: 'a', text: '力' }, to: { id: 'b', text: '牛' } }] },
    { groups: [{ group: { id: 'b', text: '矢量' }, members: [{ id: 'a', text: '速度' }] }] },
    { control: 'DrawLayer', coordinateSystem: 'canvas-local', viewBox: '0 0 320 200', drawing: vectors },
    { control: 'Drag', coordinateSystem: 'axes-math', bind: 'u,v', value: { x: -4, y: 8 } },
    { control: 'Drag', coordinateSystem: 'canvas-local', bind: 'p,q', value: { x: 40, y: 80 } },
    { bind: 'k', value: 4, unit: 's' }, { toggles: [{ bind: 'grid', checked: true }, { bind: 'other', checked: false }] },
    { control: 'Toggle', bind: 'trace', checked: false }, { control: 'Toggle', bind: 'labels', checked: false },
    { bind: ['k'], snapshot }, { inputKind: 'numeric', value: '2.00', unit: 'm' },
    { inputKind: 'expr', value: 'x+1' }, { inputKind: 'code', value: 'print(3)' },
    { selected: [{ id: 'b', text: '乙' }] }, { selected: [{ id: 'd', text: 'v={{k}}' }] },
    { selected: [{ id: 'n', text: ':note[提示]' }] },
  ]);
});

studioPgTest('MAN-672 以教材章节开课，随堂题继承章节概念并送入认知推导', async db => {
  await using interaction = await openInteraction(db, () => JSON.stringify({ teachBack: '说明面积公式。', blocks: [
    { kind: 'explanation', title: '面积', markdown: '长乘宽' },
    { id: 'q', kind: 'question', title: '随堂题', snapshot: { kind: 'short-answer', prompt: '长三宽二呢？' },
      gradingKey: { expected: '6', explanation: '3 × 2 = 6' } },
  ] }), true);
  const [content] = await loadStudioTestModules('content');
  const { send } = studioTestCommands(db, [content], 'chapter-lesson', 'teaching');
  const id = stableId('chapter-page'), hooks = createStudioCommandHooks();
  await send('content.createTextbookPage', 'page', {
    id, clientEditSeq: 0, purpose: ['storage', 'teaching'],
    page: { title: '面积', blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: '长乘宽' } }] } });
  const concept = await openTextbook(db, content, hooks).linkConcept({ id, requestId: 'chapter-link', title: '面积' });
  const rooms = openClassrooms(db, interaction.activity, hooks);
  const room = await rooms.start({
    requestId: 'chapter-start', topic: '面积', currentObject: { id, kind: 'page', rev: 1 }, route: interaction.route });
  expect(room.conceptIds).toEqual([concept.id]);
  expect(room.handout?.blocks[1]).toMatchObject({ snapshot: { conceptIds: [concept.id] } });
  const { checkId } = await rooms.submitBlock(room.id, 'q', { requestId: 'chapter-answer', answer: '6' });
  expect(await readCognitionEvents(db)).toMatchObject([{
    ref: checkId, method: 'interactive_check', concept_ids: [concept.id], outcome: 'correct', help_level: 'hinted',
  }]);
});

async function expectLessonConcept(
  db: Parameters<typeof learnerInteraction>[0], session: string, turn: string, callId: string, concept: string,
) {
  const { tool } = learnerInteraction(db, session, turn, false, false, true);
  const result = await tool.execute(prompt, {
    round: 0, step: 1, callId, priorRead: Promise.resolve(), archive: createToolResultArchive(),
  });
  expect(result).toMatchObject({ kind: 'suspended', checkpoint: { conceptIds: [concept] } });
}

studioPgTest('MAN-672 未聚焦的课堂追问采用刚呈现的讲解概念', async db => {
  await using interaction = await openInteraction(db, () => undefined);
  const { send } = studioTestCommands(db, [interaction.activity], 'present-lesson', 'teaching');
  const a = stableId('concept-a'), b = stableId('concept-b');
  for (const id of [a, b]) await send('activity.saveWorkspaceEntry', id, {
    id, entry: { kind: 'concept', title: id, body: id, tags: [], links: [] }, basis: [] });
  const rooms = openClassrooms(db, interaction.activity, createStudioCommandHooks());
  const room = await rooms.start({ requestId: 'present-start', topic: 't', blocks: [
    { id: 'e1', kind: 'explanation', title: 'a', markdown: 'a', conceptId: a },
    { id: 'e2', kind: 'explanation', title: 'b', markdown: 'b', conceptId: b }] });
  const shown = await rooms.presentBlock(room.id, 'e2', { requestId: 'present-next' });
  const chat = await rooms.chat(room.id, { requestId: 'present-chat', message: '再试一次' });
  await expectLessonConcept(db, room.sessionId, chat.turnId, 'next-block', b);
  expect(shown.activeStepId).toBe('e2');
});

studioPgTest('MAN-424 同一原件与学法在直开、后台交付和撤权后保持一致', async db => {
  const body = '试车记录。\n第二段：12 m/s，4 秒刹停。';
  const seen: Record<string, unknown>[] = [];
  await using interaction = await openInteraction(db, (_, __, messages) => {
    const text = String(messages.find(m => m.role === 'user')!.content);
    const input = JSON.parse(text.slice(text.indexOf('{')));
    seen.push(input);
    return JSON.stringify({ teachBack: '请口述速度变化量如何计算。', blocks: [
      { kind: 'explanation', title: '条件', markdown: input.currentLearningObject?.content ?? '20 m/s' },
      { kind: 'question', title: '自拟例', snapshot: { kind: 'short-answer', prompt: '改成 8 秒，平均加速度是多少？' }, gradingKey: { expected: '-1.5 m/s²', explanation: '(0 − 12) ÷ 8 = −1.5 m/s²' } },
    ] });
  }, true);
  const { send } = studioTestCommands(db, [interaction.activity], 'man424', 'teaching');
  await send('activity.saveWorkspaceEntry', 'concept', {
    id: stableId('man424-concept'), entry: { kind: 'concept', title: '加速度', body, tags: [], links: [] }, basis: [] });
  const id = stableId('man424-page');
  await send('activity.saveWorkspaceEntry', 'page', {
    id, entry: { kind: 'page', title: '记录', body, tags: [], links: [] }, basis: [] });
  const rooms = openClassrooms(db, interaction.activity, createStudioCommandHooks());
  const prep = { conceptId: stableId('man424-concept'), requestId: 'queued-424', topic: '第二段', minutes: 10, currentObject: { id, kind: 'page', rev: 1 }, route: interaction.route,
    studyMethodTemplateId: 'worked_faded_independent', studyMethodTemplateVersion: 1 };
  const direct = await rooms.start({ ...prep, requestId: 'direct-424' });
  const jobs = openDurableJobs(db, { learner: studioLearner, handlers: { classroom_prep: { run: rooms.runPreparation } } });
  const queued = await rooms.prep(prep, jobs);
  if (queued.mode !== 'queued') throw new Error();
  await jobs.cancel(queued.job.id);
  const retry = { ...prep, retryOf: queued.job.id };
  await expect(rooms.prep({ ...retry, studyMethodTemplateId: 'teach_companion_transfer' }, jobs)).rejects.toMatchObject({ status: 409 });
  const next = await rooms.prep(retry, jobs);
  if (next.mode !== 'queued') throw new Error();
  const done = await jobs.executeJob(next.job.id);
  expect(done).toMatchObject({ status: 'done', result: { handoutReady: true } });
  expect(JSON.stringify([queued.job.input, done?.result])).not.toContain('12 m/s');
  const room = await rooms.prepInBackground(next.job.input);
  expect(room.material).toMatchObject({ rev: 1, content: expect.stringContaining(body) });
  expect(room.handout?.blocks[0]).toMatchObject({ markdown: room.material!.content, teachBack: '请口述速度变化量如何计算。', conceptId: prep.conceptId });
  for (const lesson of [direct, room])
    expect(lesson.handout?.blocks[1]).toMatchObject({ snapshot: { conceptIds: [prep.conceptId] } });
  const chat = await rooms.chat(room.id, { requestId: 'man672-question', message: '再试一次', blockId: room.handout!.blocks[1]!.id });
  await expectLessonConcept(db, room.sessionId, chat.turnId, 'in-lesson', prep.conceptId);
  expect(room.studyMethodPlan?.steps).toEqual(direct.studyMethodPlan!.steps);
  expect(seen.map(request => request.conceptId)).toEqual([undefined, prep.conceptId]);
  for (const request of seen) expect(request).toMatchObject({
    currentLearningObject: { content: room.material!.content },
    studySteps: direct.studyMethodPlan!.steps.map(s => s.title) });
  await mutateFactAccess(db, id, { purpose: ['storage'], bumpEpoch: true });
  await expect(rooms.get(room.id)).rejects.toMatchObject({ status: 404 });
  jobs.stop();
});

studioPgTest('MAN-474 教学课堂手写卷冻结已学块，教材换版后拒绝发行和复读', async db => {
  await using interaction = await openInteraction(db, () => JSON.stringify({ teachBack: '请口述矩形面积的算法。', blocks: [
    { id: 'shown', kind: 'explanation', title: '面积', markdown: '长乘宽' },
    { id: 'later', kind: 'question', title: '随堂题', snapshot: { kind: 'short-answer', prompt: '长三宽二呢？' }, gradingKey: { expected: '6', explanation: '3 × 2 = 6' } },
  ] }), true);
  const [content, capture] = await loadStudioTestModules('content', 'capture');
  const { send } = studioTestCommands(db, [content], 'man474', 'teaching');
  const id = stableId('man474-page'), hooks = createStudioCommandHooks();
  await send('content.createTextbookPage', 'page', {
    id, clientEditSeq: 0, purpose: ['storage', 'teaching'],
    page: { title: '面积', blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: '长乘宽' } }] } });
  const room = await openClassrooms(db, interaction.activity, hooks).prep({
    requestId: 'man474-prep', topic: '面积', currentObject: { id, kind: 'page', rev: 1 }, route: interaction.route });
  if (room.mode !== 'ready') throw new Error();
  const capturePapers = openCapturePapers(db, capture, interaction.activity, hooks);
  const { origin, close } = await startStudioHttp(db, { capturePapers });
  const download = (data: object) => fetch(origin + '/api/papers/export-pdf', { method: 'POST', ...jsonBody(data) });
  try {
    const direct = { classroomId: room.classroom.id };
    const pdf = await download(direct);
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    const { issuanceId } = (await capturePapers.list()).issued[0]!;
    const { printed } = await capturePapers.pdfBasis(issuanceId);
    expect(printed.questionAnchors.map(q => q.itemId)).toEqual(['shown']);
    expect(await (await download({ issuanceId })).bytes()).toEqual(await pdf.bytes());
    await send('content.reviseTextbookPage', 'edit', {
      id, expectedRev: 1, clientEditSeq: 1, edits: [{ kind: 'rewrite', blockId: 'b', body: { kind: 'text', text: '新版' } }] });
    for (const source of [direct, { issuanceId }]) expect((await download(source)).status).toBe(404);
  } finally { await close(); }
});

studioPgTest('MAN-566 无单位判据支持正确、错误和跳过，并发重交只写入一次', async db => {
  for (const outcome of ['correct', 'incorrect', 'skipped']) {
    const draft = {
      promptMkx: '<Stack><Card>2+2=?</Card><InputSlot bindSlot="s" inputKind="numeric"/></Stack>',
      intent: 'micro_check', slots: [{ slotId: 's', fields: [{ kind: 'numeric' }] }],
      check: { evaluator: 'discrete', criteria: [{ slotId: 's', value: { kind: 'numeric', value: 4 } }] },
    };
    await using agent = await openInteraction(db, (round, results) =>
      round < 2 && !JSON.parse(results.get('ask-0') ?? '{}').ok ? draft : undefined, true);
    const turn = await agent.start('numeric-' + outcome);
    const card = await studioHost(db).snapshot(tx => currentPrompt(tx, turn));
    expect(card).toBeDefined();
    const value = { kind: 'numeric', value: outcome === 'correct' ? 4 : 5, unit: null };
    const response = outcome === 'skipped' ? { skipped: true } : { answers: [{ slotId: 's', path: '', value }] };
    const send = () => agent.respond(card!.checkId, response);
    const statuses = (await Promise.all([send(), send()])).map(r => r.status);
    expect(statuses).toContain(202);
    expect(statuses.every(status => status === 202 || status === 409)).toBe(true);
    await agent.runWorker();
    await agent.runWorker();
    expect(agent.canAsk).toHaveLength(2);
    expect(JSON.parse(agent.results.get('ask-0')!)).toMatchObject({ outcome });
    expect(await agent.receipts(turn)).toHaveLength(1);
    const calls = await db.query<{ state: string; cost: string | null }>(
      "SELECT state, actual_usd_micros AS cost FROM effects WHERE owner_id=$1 AND label='teaching-model'", [turn],
    );
    expect(calls.rows).toHaveLength(2);
    expect(calls.rows.every(r => r.state === 'done' && (r.cost === null || r.cost === '0'))).toBe(true);
  }
  expect((await checks(db)).rows).toHaveLength(3);
});

studioPgTest('MAN-568 跨预览边界引文展开建课且重开不插入伪省略符', async db => {
  const id = stableId('man568-boundary-page'), title = '边界材料';
  const prefix = '甲'.repeat(590), quote = '乙'.repeat(20), text = prefix + quote + '丙'.repeat(3001 - 610);
  const seen: string[] = [];
  await using interaction = await openInteraction(db, (_, __, messages) => {
    seen.push(JSON.stringify(messages));
    if (seen.length === 1) return JSON.stringify({ open: { ref: id, rev: 1, start: 600 } });
    return JSON.stringify({ evidence: { ref: id, rev: 1, quote }, teachBack: '请口述边界。', blocks: [
      { kind: 'explanation', title: '条件', markdown: quote },
      { kind: 'question', title: '验证', snapshot: { kind: 'short-answer', prompt: '再加一句呢？' },
        gradingKey: { expected: '边界', explanation: '核对边界' } },
    ] });
  }, true);
  const { send } = studioTestCommands(db, [interaction.activity], 'man568-boundary', 'teaching');
  await send('activity.saveWorkspaceEntry', 'page', {
    id, entry: { kind: 'page', title, body: text, tags: [], links: [] }, basis: [] });
  const rooms = openClassrooms(db, interaction.activity, createStudioCommandHooks());
  const start = () => rooms.start({ requestId: 'boundary-568', topic: title, minutes: 10, route: interaction.route,
    currentObject: { id, kind: 'page', rev: 1 } });
  const room = await start();
  expect(room.material?.quote).toEqual({ start: 590, end: 610 });
  expect(room.material?.content.slice(590, 610)).toBe(quote);
  expect(room.material?.content.indexOf('\n[…]\n')).toBe(2400);
  expect(seen).toHaveLength(2);
  expect(seen[0]).not.toContain(quote);
  expect((await start()).material).toEqual(room.material);
});

studioPgTest('MAN-402 续讲成功后历史按轮保留仍获准的原问与中断草稿，撤权与清理不泄露', async db => {
  const brokenStream = (text: string) => {
    let sent = false;
    return new Response(new ReadableStream({
      pull(ctrl) {
        if (!sent) {
          sent = true;
          ctrl.enqueue(new TextEncoder().encode(responseFrame({ content: text }, 'm-context', null)));
        } else ctrl.error(new Error('socket closed'));
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const lenFrame = (content: string) =>
    sseResponse(responseFrame({ content }, 'm-context', 'length') + 'data: [DONE]\n\n');
  await using interaction = await openInteraction(db, cur => {
    if (cur === 0) return lenFrame('先画受力图 $a=');
    if (cur === 1) return brokenStream('传输中断草稿');
    if (cur === 2) return '最终加速度结论';
    if (cur === 3) return lenFrame('附件截断草稿');
    return '附件续讲结论';
  }, true);
  const { start, session, runWorker } = interaction;
  const sid = await start('man402-s1', '求斜面加速度');
  const failures = [
    { status: 'failed', failureKind: 'length', pendingAnswer: '求斜面加速度', interruptedReply: '先画受力图 $a=', turns: [] },
    { status: 'unknown', failureKind: 'transport', pendingAnswer: '算加速度', interruptedReply: '传输中断草稿' },
  ];
  const prior = [];
  let turnId = sid;
  for (const [index, expected] of failures.entries()) {
    const failed = await session(sid);
    expect(failed).toMatchObject({ ...expected, currentTurnId: turnId });
    const { pendingAnswer, failureKind, interruptedReply } = expected;
    prior.push({
      turnId, answer: pendingAnswer, action: 'reply_unavailable', message: '', artifacts: [],
      interrupted: true, failureKind, interruptedReply,
    });
    const answer = failures[index + 1]?.pendingAnswer ?? '给出结论';
    turnId = await postAnswer(interaction, sid, 'man402-t' + (index + 2), answer, turnId);
    await runWorker();
  }
  for (let i = 0; i < 2; i++) {
    const view = await interaction.session(sid);
    expect(view).toMatchObject({ status: 'ready', currentTurnId: turnId });
    expect(view).not.toHaveProperty('failureKind');
    expect(view).not.toHaveProperty('interruptedReply');
    expect(view.turns).toMatchObject([
      ...prior, { turnId, answer: '给出结论', action: 'companion_reply', message: '最终加速度结论' },
    ]);
  }
  await db.query('DELETE FROM studio_turn_stream WHERE turn_id=$1', [sid]);
  const cleaned = await interaction.session(sid);
  expect(cleaned.turns[0]).toMatchObject({ answer: '求斜面加速度', interrupted: true, message: '' });
  expect(cleaned.turns[0]).not.toHaveProperty('interruptedReply');

  const matId = stableId('material', 'man402-att');
  await seedStudioFacts(db, [[matId, 'activity.textMaterial', { title: '材料', text: '附件内容' }, ['storage', 'teaching']]]);
  const attached = await start('man402-att1', '讲解附件', matId);
  await postAnswer(interaction, attached, 'man402-att2', '继续讲');
  await runWorker();
  const beforeRevoke = await session(attached);
  expect(beforeRevoke.turns[0]).toMatchObject({ interrupted: true, interruptedReply: '附件截断草稿' });
  await mutateFactAccess(db, matId, { purpose: ['storage'], bumpEpoch: true });
  const afterRevoke = await session(attached);
  expect(afterRevoke.turns[0]).not.toHaveProperty('interruptedReply');
  expect(afterRevoke.turns[1]).toMatchObject({ action: 'reply_unavailable' });
  expect(JSON.stringify(afterRevoke)).not.toMatch(/附件截断草稿|附件续讲结论/);
}, { timeout: 25000 });

studioPgTest('MAN-532 课堂普通追问按权限与命令来源恢复原问，开课种子与撤权不泄露', async db => {
  await using interaction = await openInteraction(db, round => round === 2 ? prompt : `讲师答复-${round}`, true);
  const { api, runWorker, respond, route } = interaction;
  const rooms = openClassrooms(db, interaction.activity, createStudioCommandHooks());
  const prepped = await rooms.prepInBackground({
    requestId: 'man532-prep', topic: '力学复习', minutes: 15,
    blocks: [
      { id: 'e1', kind: 'explanation', title: '受力', markdown: '先画受力图。' },
      {
        id: 'q1', kind: 'question', title: '随堂题',
        snapshot: { prompt: '求加速度', kind: 'short-answer' }, gradingKey: { expected: '5' },
      },
    ],
  });
  const chat = classroomChat(interaction, prepped.id);
  const c1 = await chat('man532-c1', '第一条普通追问', 'q1');
  const c2 = await chat('man532-c2', '第二条普通追问');
  const c3 = await chat('man532-c3', '第三条互动追问');
  const card = await studioHost(db).snapshot(tx => currentPrompt(tx, c3));
  expect((await respond(card!.checkId, { answers })).status).toBe(202);
  await runWorker('pending');
  await rooms.submitBlock(prepped.id, 'q1', { requestId: 'man532-sub', answer: '5' });

  const view = await interaction.session(prepped.sessionId);
  expect(view.turns.map(t => ({ turnId: t.turnId, answer: t.answer }))).toEqual([
    { turnId: c1, answer: '第一条普通追问' },
    { turnId: c2, answer: '第二条普通追问' },
    { turnId: c3, answer: '第三条互动追问' },
  ]);
  expect(view.interactionReceipts).toHaveLength(1);
  expect(view.interactionReceipts![0]!.turnId).toBe(c3);
  expect(JSON.stringify(view)).not.toMatch(/防剧透护栏|当前聚焦讲义块|gradingKey/);

  const started = await api('POST', '/api/classrooms', {
    requestId: 'man532-start', topic: '开场课', minutes: 10, route,
    blocks: [{ id: 'e1', kind: 'explanation', title: '开场', markdown: '欢迎。' }],
  });
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  await runWorker('pending');
  const startSessionId = (started.body as unknown as { sessionId: string }).sessionId;
  const startView = await interaction.session(startSessionId);
  const [seed] = await loadHistory(db, startSessionId);
  expect(seed).toMatchObject({
    id: startSessionId, submission: { classroom: { mode: 'prepared' }, answer: null },
  });
  expect(startView).toMatchObject({ currentTurnId: startSessionId, status: 'ready', turns: [] });
  expect(startView).not.toHaveProperty('pendingAnswer');

  await seedMemoryHold(db, stableId('man532-hold'), c1);
  const heldView = await interaction.session(prepped.sessionId);
  expect(heldView.turns[0]!.answer).toBeUndefined();
  expect(heldView.turns[1]!.answer).toBe('第二条普通追问');

  const { send } = studioTestCommands(db, [interaction.activity], 'man532-revoke', 'teaching');
  await send('activity.setWorkspaceTeaching', 'revoke-c2', { id: c2, expectedRev: 1, enabled: false });
  const revokedTurn = await interaction.session(prepped.sessionId);
  expect(revokedTurn.turns[1]).toMatchObject({ action: 'reply_unavailable' });
  expect(revokedTurn.turns[1]!.answer).toBeUndefined();

  await mutateFactAccess(db, prepped.id, { purpose: ['storage'], bumpEpoch: true });
  const revokedRoom = await interaction.session(prepped.sessionId);
  expect(revokedRoom.turns.map(t => t.turnId)).toEqual([c1, c2, c3]);
  expect(revokedRoom.turns.every(t => t.answer === undefined)).toBe(true);
  expect((await api('GET', '/api/sessions/' + prepped.sessionId)).status).toBe(200);
}, { timeout: 25000 });

studioPgTest('MAN-579 自动解挂中性归因并与停止、跳过、迟到请求及课堂入口隔离', async db => {
  let wantPrompt = true;
  await using interaction = await openInteraction(db, () => (wantPrompt ? prompt : '续跑完成'), true);
  const { api, runWorker, start, respond, session } = interaction;
  const checkpoint = (id: string) => createAgentCheckpointStore(db, studioLearner, id);
  const abandon = (turnId: string, reason?: string) => api('POST', '/api/sessions/' + turnId + '/abandon', {
    turnId, reason,
  }).then(res => res.body);
  const cancel = (id: string) => api('POST', '/api/sessions/' + id + '/cancel').then(res => res.body);
  async function neutral(id: string) {
    const view = await session(id);
    const first = view.turns[0]!;
    expect(first.message + first.rationale).not.toMatch(/按你的要求|停止生成|跳过/);
    return view;
  }
  const s1 = await start('man579-pagehide', '考考我1');
  for (const abandoned of [true, false]) expect(await abandon(s1, 'pagehide')).toEqual({ abandoned });
  const v1 = await neutral(s1);
  expect(v1.status).toBe('ready');
  expect(v1.interactionReceipts).toBeUndefined();
  expect(await checkpoint(s1).status(s1)).toBe('abandoned');
  wantPrompt = false;
  await postAnswer(interaction, s1, 'man579-follow1', '新问题');
  await runWorker();
  expect(await abandon(s1)).toEqual({ abandoned: false });

  wantPrompt = true;
  const s2 = await start('man579-topic', '考考我2');
  wantPrompt = false;
  await postAnswer(interaction, s2, 'man579-newtopic', '换个话题');
  await runWorker();
  await neutral(s2);

  wantPrompt = true;
  const s3 = await start('man579-cancel', '考考我3');
  expect(await cancel(s3)).toMatchObject({ cancelled: true });
  expect((await session(s3)).turns[0]!.rationale).toContain('停止生成');

  const s4 = await start('man579-skip', '考考我4');
  wantPrompt = false;
  const card4 = await studioHost(db).snapshot(tx => currentPrompt(tx, s4));
  expect((await respond(card4!.checkId, { skipped: true })).status).toBe(202);
  await runWorker();
  expect(await abandon(s4)).toEqual({ abandoned: false });
  const v4 = await interaction.session(s4);
  expect(v4.interactionReceipts).toMatchObject([{ checkId: card4!.checkId, state: 'skipped' }]);
  expect(v4.turns[0]!.message).toBe('续跑完成');

  await db.query(
    `UPDATE derivations SET value = jsonb_build_object(
       'action','companion_reply','rationale','已按你的要求停止生成。',
       'message','已停止生成。你可以修改问题或继续追问。',
       'reads','[]'::jsonb,'evidenceIds','[]'::jsonb,'model','m-context'
     ) WHERE learner_id=$1 AND slot_key=$2`,
    [studioLearner, s1],
  );
  const legacy = await interaction.session(s1);
  expect(legacy.turns[0]!.message + legacy.turns[0]!.rationale).not.toMatch(/按你的要求|停止生成/);

  const { send } = studioTestCommands(db, [interaction.activity], 'man579-revoke', 'teaching');
  await send('activity.setWorkspaceTeaching', 'revoke-s2', { id: s2, expectedRev: 1, enabled: false });
  const revokedAuto = await interaction.session(s2);
  expect(revokedAuto.turns[0]).toMatchObject({ action: 'reply_unavailable' });

  const rooms = openClassrooms(db, interaction.activity, createStudioCommandHooks());
  const room = await rooms.prepInBackground({
    requestId: 'man579-room', topic: '课堂互动', minutes: 10,
    blocks: [{ id: 'e1', kind: 'explanation', title: '讲解', markdown: '内容' }],
  });
  const chat = classroomChat(interaction, room.id);
  wantPrompt = true;
  await chat('man579-rc1', '课堂提问一');
  wantPrompt = false;
  await chat('man579-rc2', '课堂换话题');
  await neutral(room.sessionId);

  expect((registerActiveTurn(s1).signal.reason as Error).message).toBe('interaction_ended');
  expect((registerActiveTurn(s3).signal.reason as Error).message).toBe('user_cancelled');

  wantPrompt = true;
  const interrupted = async (key: string, index: number) => {
    const id = await start('man579-' + key, '考考我' + index);
    expect(await checkpoint(id).abandon(id)).toBe(true);
    return id;
  };
  const s5 = await interrupted('crash-abandon', 5);
  for (const abandoned of [true, false]) expect(await abandon(s5)).toEqual({ abandoned });
  expect((await neutral(s5)).status).toBe('ready');

  const s6 = await interrupted('race-cancel', 6);
  for (const cancelled of [true, false]) expect(await cancel(s6)).toMatchObject({ cancelled });
  expect((await neutral(s6)).status).toBe('ready');
  expect((registerActiveTurn(s6).signal.reason as Error).message).toBe('interaction_ended');

  const s7 = await interrupted('race-answer', 7);
  await db.query("UPDATE work SET state='satisfied' WHERE slot_key=$1", [s7]);
  wantPrompt = false;
  const next = await postAnswer(interaction, s7, 'man579-follow7', '并发后继续');
  expect(next).not.toBe(s7);
  expect(await globalTurnSteeringRegistry.channelFor(s7).pollSteer()).toEqual([]);
  await runWorker();
  const v7 = await interaction.session(s7);
  expect(v7.status).toBe('ready');
  expect(v7.turns.at(-1)).toMatchObject({ turnId: next, message: '续跑完成' });
}, { timeout: 30000 });
