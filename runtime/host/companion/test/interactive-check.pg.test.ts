import { expect, vi } from 'vitest';
import { acknowledgeStartedWork, relayPending } from '../../../../kernel/src/work/index.ts';
import { createToolResultArchive } from '@mangekyo/executor-agent-platform';
import { learnerInteraction } from '../interactions.ts';
import { createAgentCheckpointStore } from '@mangekyo/kernel/host-api';
import { responseFrame, sseResponse, toolCall } from '../../../../executors/teaching/test/chat.ts';
import { learningToolsMethod, stableId, studioLearner } from '../../core/identity.ts';
import { intakeWriteTargets } from '../../core/intake.ts';
import { openStudio, getSession } from '../sessions.ts';
import pg from 'pg';
import { testDatabaseUrl } from '../../../../kernel/test/learner-database.ts';
import { listenForSessionEvents, prepareSessionEvents } from '../stream.ts';
import { teach } from '../teach.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';

const answers = [{ slotId: 's', path: '', value: { kind: 'text', value: '四' } }];
const prompt = {
  promptMkx: '<InputSlot bindSlot="s" inputKind="text" placeholder="二加二等于几？"/>',
  slots: [{ slotId: 's', schemaVersion: '1', fields: [{ kind: 'text', path: '' }] }],
  fallback: '二加二等于几？', intent: 'micro_check', check: { evaluator: 'discrete', criteria: answers },
};

async function readPrompt(origin: string, turn: string) {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 3500);
  try {
    const res = await fetch(origin + '/api/sessions/' + turn + '/events', { signal: abort.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let body = '';
    for (;;) {
      const packet = await reader.read();
      if (packet.done) throw new Error(body);
      body += new TextDecoder().decode(packet.value);
      const data = body.match(/event: ?interaction_prompt\r?\ndata: ?(.+)\r?\n/);
      if (!data) continue;
      expect(body).not.toContain('criteria');
      const value = JSON.parse(data[1]!).prompt;
      expect(value).toMatchObject({ skippable: true, fallback: prompt.fallback, slots: prompt.slots });
      return value.checkId as string;
    }
  } finally {
    clearTimeout(timeout);
    abort.abort();
  }
}

studioPgTest('MAN-345 不存在、教学未授权、已合并或暂缓的知识点均不可挂起，诊断不泄露具体状态', async db => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
  try {
    const id = (key: string) => stableId('man-345', key);
    const concept = { kind: 'concept', title: '私有样本' };
    await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, id('denied'), 'activity.workspaceEntry', concept, ['storage']);
      await seedStudioFact(tx, tick, id('merged'), 'activity.workspaceEntry', { ...concept, mergedInto: id('target') });
      await seedStudioFact(tx, tick, id('held'), 'activity.workspaceEntry', concept);
      await seedStudioFact(tx, tick, id('hold'), 'companion.memoryHold', { target: id('held'), held: true }, ['storage']);
    }));
    const { tool } = learnerInteraction(db, id('session'), id('turn'), false, false);
    const messages = new Set<string>();
    for (const key of ['missing', 'denied', 'merged', 'held']) {
      const result = await tool.execute({ ...prompt, conceptIds: [id(key)] }, {
        round: 0, step: 1, callId: key, priorRead: Promise.resolve(), archive: createToolResultArchive(),
      });
      if (typeof result === 'string' || !('content' in result)) throw Error('Expected invalid_args');
      expect(JSON.parse(result.content)).toMatchObject({
        code: 'invalid_args', field: 'conceptIds', message: expect.stringMatching(/授权.*合并.*暂缓.*省略/),
      });
      expect(result.content).not.toContain(id(key));
      expect(result.content).not.toContain('私有样本');
      messages.add(result.content);
    }
    expect(messages.size).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

studioPgTest('MAN-299 resumes the same tool calls, caps prompts, and abandons on free text', async db => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
  const config = openStudioTestConfig('man-299-');
  const baseUrl = 'http://127.0.0.1:9/v1';
  const model = 'm-context';
  config.writeSettings({ version: 2, activeProviderId: 'default', mcpServers: [], providers: [{
    id: 'default', label: '追问', apiKey: 'test-key', credentialRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7',
    baseUrl, protocol: 'openai', model, reasoningEffort: 'high',
  }] });
  const [activity] = await loadStudioTestModules('activity');
  await prepareSessionEvents(db);
  const stop = await listenForSessionEvents(db, () => new pg.Client({ connectionString: testDatabaseUrl }));
  const studio = await openStudio(db, activity);
  const { origin, close } = await startStudioHttp(db, {}, { sessions: studio });
  const api = studioJsonApi<{ id: string; currentTurnId: string }>(origin);
  const actualFetch = globalThis.fetch;
  const results = new Map<string, string>();
  let round = 0;
  const conceptId = stableId('interaction', 'addition');
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!String(url).startsWith(baseUrl)) return actualFetch(url, init);
    const req = JSON.parse(String(init?.body));
    for (const msg of req.messages) if (msg.role === 'tool') results.set(msg.tool_call_id, msg.content);
    const call = toolCall('ask-' + round, 'ask_learner', {
      ...prompt,
      ...(round === 0 && {
        slots: [{ slotId: 's', fields: [{ kind: 'text' }] }],
        check: { evaluator: 'discrete', criteria: [{ slotId: 's', value: answers[0]!.value }] },
      }),
      ...(round === 1 && { intent: 'probe' }), ...(round === 4 && { intent: 'diagnose', conceptIds: [conceptId] }),
    });
    const done = [3, 5].includes(round++);
    const delta = done ? { content: '我们继续学习加法。' } : { tool_calls: [{ index: 0, ...call }] };
    return sseResponse(responseFrame(delta, model, done ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n');
  });
  async function runWorker() {
    await relayPending(db, async (_, intent) => {
      const ref = await acknowledgeStartedWork(db, intent, 'pending');
      if (ref) await teach(db, ref);
    }, 'pending');
  }
  const start = async (requestId: string) => {
    const started = await api('POST', '/api/sessions', { caseId: 'companion', requestId, question: '请考考我的加法' });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    await runWorker();
    return started.body.id;
  };
  try {
    const turn = await start('first-probe');
    const store = createAgentCheckpointStore(db, studioLearner, turn);
    expect(await store.status(turn), JSON.stringify(await getSession(db, turn))).toBe('suspended');
    const first = await readPrompt(origin, turn);
    const respond = (id: string, input: object) => api('POST', '/api/interactions/' + id + '/respond', input);
    expect((await respond(first, { skipped: true, answers })).status).toBe(400);
    expect((await respond(first, { answers })).status).toBe(202);
    expect((await respond(first, { answers })).status).toBe(409);
    await runWorker();
    expect(JSON.parse(results.get('ask-0')!)).toMatchObject({ answers, outcome: 'correct' });
    const second = await readPrompt(origin, turn);
    expect(second).not.toBe(first);
    expect((await respond(second, { skipped: true })).status).toBe(202);
    await runWorker();
    expect(JSON.parse(results.get('ask-1')!)).toMatchObject({ skipped: true });
    expect(results.get('ask-2')).toContain('limit_exceeded');
    expect(await store.status(turn)).toBe('completed');
    expect((await getSession(db, turn)).status).toBe('ready');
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
    const next = await api('POST', '/api/sessions/' + other + '/answers', {
      answer: '换个话题', requestId: 'new-topic', parentId: other,
    });
    expect(next.status).toBe(202);
    expect(next.body.currentTurnId).not.toBe(other);
    expect(await createAgentCheckpointStore(db, studioLearner, other).status(other)).toBe('abandoned');
    expect((await respond(pending, { answers })).status).toBe(409);
  } finally {
    vi.useRealTimers();
    mock.mockRestore();
    await stop();
    await close();
    config.close();
  }
}, { timeout: 20000 });

studioPgTest('MAN-301 从材料自测与错题复盘经 read_skill、ask_learner 续跑，不发卷或下发答案', async db => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
  const config = openStudioTestConfig('man-301-checks-');
  const baseUrl = 'http://127.0.0.1:9/v1';
  const model = 'm-context';
  const credentialRevision = 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7';
  config.writeSettings({ version: 2, activeProviderId: 'default', mcpServers: [], providers: [{
    id: 'default', label: '自测', apiKey: 'test-key', credentialRevision, baseUrl, protocol: 'openai', model, reasoningEffort: 'high',
  }] });
  config.writeAccess({
    version: 1, routes: { default: { enabled: true, baseUrl, protocol: 'openai', revision: 'wrev-1', credentialRevision } },
  });
  const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
  const { send } = studioTestCommands(db, [activity, capture, content], 'self-test', 'storage', {
    crossModuleWrites: intakeWriteTargets,
  });
  const materialId = stableId('self-test-material');
  const text = '两组各有两个苹果。';
  await send('activity.captureIntake', 'material', {
    materialId, intakeId: stableId('intake-document', materialId), title: '加法', purposePreset: 'learning',
    original: { name: 'doc.txt', mediaType: 'text/plain', size: text.length, sha256: 'a'.repeat(64) },
    extraction: { status: 'ok', method: 'utf8', text, error: null, warnings: [], pages: null, truncated: false, characterCount: text.length },
  });
  await prepareSessionEvents(db);
  const stop = await listenForSessionEvents(db, () => new pg.Client({ connectionString: testDatabaseUrl }));
  const studio = await openStudio(db, activity);
  const { origin, close } = await startStudioHttp(db, {}, { sessions: studio });
  const api = studioJsonApi<{ id: string }>(origin);
  const lane = { deriver: learningToolsMethod };
  const runWorker = () => relayPending(db, async (_, intent) => {
    const ref = await acknowledgeStartedWork(db, intent, lane);
    if (ref) await teach(db, ref);
  }, lane);
  const actualFetch = globalThis.fetch;
  let round = 0;
  let skill = '';
  let intent = '';
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!String(url).startsWith(baseUrl)) return actualFetch(url, init);
    const req = JSON.parse(String(init?.body));
    expect(req.tools.map((t: { function: { name: string } }) => t.function.name))
      .toEqual(expect.arrayContaining(['read_skill', 'ask_learner']));
    if (round === 0) expect(JSON.stringify(req.messages)).toContain(skill);
    if (round === 1) expect(req.messages.at(-1).content).toContain('skippable');
    const calls = [toolCall('read', 'read_skill', { name: skill }), toolCall('ask', 'ask_learner', { ...prompt, intent })];
    if (skill === 'boundary-probe') calls.push(toolCall('report', 'report_motif_counterexample', { learnerQuote: '四' }));
    const call = calls[round++];
    const frame = call ? responseFrame({ tool_calls: [{ index: 0, ...call }] }, model, 'tool_calls')
      : responseFrame({ content: '再看看两组的总数。' }, model, 'stop');
    return sseResponse(frame + 'data: [DONE]\n\n');
  });
  try {
    for (const [name, kind, question] of [
      ['companion', 'micro_check', '请根据材料带我自测。'], ['discrimination', 'discriminate', '让我盲选第一步。'],
      ['boundary-probe', 'probe', '【拆类比边界】\n请和我举反例。'],
      ['studio-critique-dialogue', 'probe', '和我做一次开题压力测试。'],
      ['adversarial', 'probe', '给推理找茬。'], ['conceptual-surgery', 'probe', '做一次 10 秒自查。'],
    ] as const) {
      round = 0;
      skill = name;
      intent = kind;
      const started = await api('POST', '/api/sessions', {
        caseId: 'companion', requestId: 'practice-' + skill, question,
        route: { providerId: 'default', protocol: 'openai', baseUrl, model, reasoningEffort: 'high', accountRevision: credentialRevision },
        ...(name === 'companion' && { attachment: { id: materialId, mode: 'prepare' } }),
      });
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      await runWorker();
      const id = started.body.id;
      const session = await getSession(db, id);
      const store = createAgentCheckpointStore(db, studioLearner, id);
      expect(await store.status(id), JSON.stringify({ session, skill, round })).toBe('suspended');
      const checkId = await readPrompt(origin, id);
      expect((await api('POST', '/api/interactions/' + checkId + '/respond', { answers })).status).toBe(202);
      await runWorker();
      const done = await getSession(db, id);
      expect(done.turns[0]?.message).toBe('再看看两组的总数。');
      expect(done.turns[0]).not.toHaveProperty('recall');
      if (name === 'boundary-probe') expect(done.turns[0]).toMatchObject({ motif: { learnerQuote: '四', checkId } });
      expect((await db.query("SELECT data->>'evidenceTier' AS tier FROM fact_revs WHERE fact_id=$1", [checkId])).rows)
        .toEqual([{ tier: 'assisted' }]);
    }
    const old = ['activity.recallIssuance', 'activity.recallSubmission', 'activity.workbookPaper', 'activity.workbookAttempt'];
    expect((await db.query('SELECT 1 FROM facts WHERE type = ANY($1)', [old])).rowCount).toBe(0);
  } finally {
    vi.useRealTimers();
    mock.mockRestore();
    await stop();
    await close();
    config.close();
  }
}, { timeout: 30_000 });

studioPgTest('MAN-299 挂起前 save_belief 暂存写入在真实 PG 续跑完成后落库', async db => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
  const config = openStudioTestConfig('man-299-mem-');
  const baseUrl = 'http://127.0.0.1:9/v1';
  const model = 'm-context';
  const credRev = 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7';
  const route = {
    providerId: 'default', protocol: 'openai', baseUrl, model, reasoningEffort: 'high', accountRevision: credRev,
  } as const;
  config.writeSettings({ version: 2, activeProviderId: 'default', mcpServers: [], providers: [{
    id: 'default', label: '追问', apiKey: 'test-key', credentialRevision: credRev,
    baseUrl, protocol: 'openai', model, reasoningEffort: 'high',
  }] });
  config.writeAccess({
    version: 1, routes: { default: { enabled: true, baseUrl, protocol: 'openai', revision: 'wrev-1', credentialRevision: credRev } },
  });
  const [activity] = await loadStudioTestModules('activity');
  await prepareSessionEvents(db);
  const stop = await listenForSessionEvents(db, () => new pg.Client({ connectionString: testDatabaseUrl }));
  const studio = await openStudio(db, activity);
  const { origin, close } = await startStudioHttp(db, {}, { sessions: studio });
  const api = studioJsonApi<{ id: string }>(origin);
  const actualFetch = globalThis.fetch;
  let round = 0;
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!String(url).startsWith(baseUrl)) return actualFetch(url, init);
    if (round++ === 0) {
      const save = toolCall('save-0', 'save_belief', {
        category: 'directive', action: 'remember', kind: 'preference', quote_excerpt: '我喜欢先画受力图',
      });
      const ask = toolCall('ask-0', 'ask_learner', prompt);
      const frame = responseFrame({ tool_calls: [{ index: 0, ...save }, { index: 1, ...ask }] }, model, 'tool_calls');
      return sseResponse(frame + 'data: [DONE]\n\n');
    }
    return sseResponse(responseFrame({ content: '已记住你的偏好，我们继续。' }, model, 'stop') + 'data: [DONE]\n\n');
  });
  const lane = { deriver: learningToolsMethod };
  const runWorker = () => relayPending(db, async (_, intent) => {
    const ref = await acknowledgeStartedWork(db, intent, lane);
    if (ref) await teach(db, ref);
  }, lane);
  try {
    const started = await api('POST', '/api/sessions', {
      caseId: 'companion', requestId: 'suspend-with-memory', question: '请记住我喜欢先画受力图，再考考我。', route,
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    await runWorker();
    const checkId = await readPrompt(origin, started.body.id);
    expect((await db.query("SELECT 1 FROM facts WHERE type='companion.claim'")).rowCount).toBe(0);
    expect((await api('POST', '/api/interactions/' + checkId + '/respond', { answers })).status).toBe(202);
    await runWorker();
    const claims = await db.query<{ raw: string }>(
      "SELECT r.data::text AS raw FROM facts f JOIN fact_revs r ON r.fact_id=f.id WHERE f.type='companion.claim'",
    );
    expect(claims.rows).toHaveLength(1);
    expect(claims.rows[0]?.raw).toContain('画受力图');
  } finally {
    vi.useRealTimers();
    mock.mockRestore();
    await stop();
    await close();
    config.close();
  }
}, { timeout: 20000 });

studioPgTest('MAN-301 ask_learner(teach_back) 续跑后经 report_feynman_progress 持久化费曼完成信号', async db => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
  const config = openStudioTestConfig('man-301-feynman-');
  const baseUrl = 'http://127.0.0.1:9/v1';
  const model = 'm-context';
  const quote = '只有合外力为零，系统动量才守恒。';
  config.writeSettings({ version: 2, activeProviderId: 'default', mcpServers: [], providers: [{
    id: 'default', label: '费曼', apiKey: 'test-key', credentialRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7',
    baseUrl, protocol: 'openai', model, reasoningEffort: 'high',
  }] });
  const [activity] = await loadStudioTestModules('activity');
  await prepareSessionEvents(db);
  const stop = await listenForSessionEvents(db, () => new pg.Client({ connectionString: testDatabaseUrl }));
  const studio = await openStudio(db, activity);
  const { origin, close } = await startStudioHttp(db, {}, { sessions: studio });
  const api = studioJsonApi<{ id: string }>(origin);
  const actualFetch = globalThis.fetch;
  let round = 0;
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!String(url).startsWith(baseUrl)) return actualFetch(url, init);
    const step = round++;
    if (step === 0) {
      const ask = toolCall('ask-tb', 'ask_learner', {
        promptMkx: '<InputSlot bindSlot="s" inputKind="text" placeholder="补充成立条件"/>',
        slots: [{ slotId: 's', schemaVersion: '1', fields: [{ kind: 'text', path: '' }] }],
        fallback: '二加二等于几？', intent: 'teach_back',
      });
      return sseResponse(responseFrame({ tool_calls: [{ index: 0, ...ask }] }, model, 'tool_calls') + 'data: [DONE]\n\n');
    }
    if (step === 1) {
      const progress = toolCall('feynman-done', 'report_feynman_progress', {
        phase: 'boundary_repair', defensePassed: true, learnerQuote: quote,
      });
      return sseResponse(responseFrame({ tool_calls: [{ index: 0, ...progress }] }, model, 'tool_calls') + 'data: [DONE]\n\n');
    }
    return sseResponse(responseFrame({ content: '条件补齐了，接下来可以独立试一道题。' }, model, 'stop') + 'data: [DONE]\n\n');
  });
  const runWorker = () => relayPending(db, async (_, intent) => {
    const ref = await acknowledgeStartedWork(db, intent, 'pending');
    if (ref) await teach(db, ref);
  }, 'pending');
  try {
    const started = await api('POST', '/api/sessions', {
      caseId: 'companion', requestId: 'feynman-teach-back',
      question: '我给你讲一遍「动量守恒」的思路，请先复述，再追问我一个隐藏前提。',
    });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    await runWorker();
    const checkId = await readPrompt(origin, started.body.id);
    const repairAnswers = [{ slotId: 's', path: '', value: { kind: 'text', value: quote } }];
    expect((await api('POST', '/api/interactions/' + checkId + '/respond', { answers: repairAnswers })).status).toBe(202);
    await runWorker();
    const session = await getSession(db, started.body.id);
    expect(session.status).toBe('ready');
    expect((session.turns[0] as { feynman?: unknown }).feynman).toEqual({
      active: true, round: 3, phase: 'boundary_repair', defensePassed: true, distilledLearnerQuote: quote, blocksSpoiler: true,
    });
  } finally {
    vi.useRealTimers();
    mock.mockRestore();
    await stop();
    await close();
    config.close();
  }
}, { timeout: 20000 });
