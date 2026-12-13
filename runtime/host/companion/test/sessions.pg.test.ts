import { createAgentCheckpointStore } from '@mangekyo/kernel/host-api';
import { afterEach, beforeEach, expect } from 'vitest';
import { globalTurnSteeringRegistry } from '@mangekyo/executor-agent-platform';
import { createCommandHandler } from '../../../../kernel/src/commands/handle.ts';
import { commandId } from '../../../../kernel/src/declarations/ids.ts';
import type { Db } from '../../../../kernel/src/db/types.ts';
import { parseManifest } from '../../../../kernel/src/derivations/manifest.ts';
import { prepareTurnStreamTable, publishTurnStreamProgress } from '../../core/stream-kit.ts';
import { registerActiveTurn, releaseActiveTurn } from '../../core/session-effects.ts';
import type { WorkRef } from '../../../../kernel/src/work/index.ts';
import { intakeWriteTargets } from '../../core/intake.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { attachmentCurrent } from '../../core/reading.ts';
import { getSession, openStudio, readOwnStudyTurn } from '../sessions.ts';
import { loadStudioTestModules, studioFactEpoch, studioTestCommands } from './modules.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { seedStudioReply, studioPgTest } from './fixtures/studio-pg.ts';

const baseUrl = 'http://127.0.0.1:9/v1', credRev = 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7';
const provider = { id: 'default', label: 'default', baseUrl, protocol: 'openai', model: 'm-test', reasoningEffort: 'high', apiKey: 'k', credentialRevision: credRev } as const;
const route = { providerId: 'default', protocol: 'openai', baseUrl, model: 'm-test', reasoningEffort: 'high', accountRevision: credRev } as const;
let config: ReturnType<typeof openStudioTestConfig>;
beforeEach(() => {
  config = openStudioTestConfig('mangekyo-sessions-');
  config.writeSettings({ version: 2, activeProviderId: 'default', providers: [provider], mcpServers: [] });
});
afterEach(() => config.close());
const access = (enabled: boolean) => config.writeAccess({ version: 1, routes: { default: { enabled, baseUrl, protocol: 'openai', revision: 'wrev-1', credentialRevision: credRev } } });
const saved = (db: Db, id: string) => db.snapshot({ learner: studioLearner }, async tx => studyTurn((await readOwnStudyTurn(tx, id)).value));

studioPgTest('enables workspace tools for authorized attachment turns and serves materialId-only reads', async db => {
  const [activity, capture, content] = await loadStudioTestModules('activity', 'capture', 'content');
  const { send } = studioTestCommands(db, [activity, capture, content], 'sess', 'storage', {
    crossModuleWrites: intakeWriteTargets,
  });
  const material = async (key: string, text: string, granted: boolean) => {
    const materialId = stableId('session-material', key), intakeId = stableId('intake-document', materialId);
    await send('activity.captureIntake', 'cap-' + key, { materialId, intakeId, title: '材料',
      ...(granted && { purposePreset: 'learning' }),
      original: { name: 'doc.txt', mediaType: 'text/plain', size: text.length, sha256: 'a'.repeat(64) },
      extraction: { status: 'ok', method: 'utf8', text, error: null, warnings: [], pages: null, truncated: false, characterCount: text.length } });
    return materialId;
  };
  const studio = await openStudio(db, activity);
  expect((await db.query("SELECT 1 FROM pg_trigger WHERE tgrelid='fact_revs'::regclass AND tgname='studio_confirmed_teaching'")).rowCount).toBe(0);
  expect((await db.query("SELECT id FROM facts WHERE learner_id=$1 AND type='activity.studyRecord'", [studioLearner])).rows).toEqual([]);
  const text = '材料正文第一段。'.repeat(10) + '（整篇结束）';

  access(true);
  const fullId = await material('full', text, true);
  const deniedId = await material('denied', '未授教学用途的材料。', false);
  const first = await studio.start('companion', 'req-full', '这材料讲了什么？', { id: fullId, mode: 'ask' }, undefined, route);
  const firstTurn = await saved(db, first.id);
  expect(firstTurn).toMatchObject({ workspaceRevision: 'wrev-1', learningToolsVersion: 1, memoryVersion: 1, agentVersion: 2, accountRevision: credRev, accountConfirmation: 1,
    attachment: { id: fullId, title: '材料', mode: 'ask', text } });
  expect(firstTurn.attachmentBasis).toMatch(/^[0-9a-f]{64}$/);

  await prepareTurnStreamTable(db);
  const { rows: [progressWork] } = await db.query<WorkRef>('SELECT learner_id AS learner, id AS "workId", generation::text FROM work WHERE learner_id=$1 AND slot_key=$2', [studioLearner, first.id]);
  const progress = (message: string) => publishTurnStreamProgress(db, studioLearner, progressWork!, first.id, first.id,
    { phase: 'replying', message }, async () => parseManifest({ version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: '0', inputs: [] }));
  await Promise.all([progress('开始回复'), progress('开始回复')]);
  await progress('更新回复');
  expect((await db.query('SELECT message, revision FROM studio_turn_stream WHERE learner_id=$1 AND turn_id=$2', [studioLearner, first.id])).rows).toEqual([{ message: '更新回复', revision: 2 }]);

  const followParent = stableId('session-follow');
  const followOrigin = { sessionId: followParent, caseId: 'companion', parentId: null, answer: '首轮',
    attachment: { id: fullId, title: '材料', text, mode: 'ask' }, attachmentBasis: firstTurn.attachmentBasis!,
    workspaceRevision: 'wrev-1', learningToolsVersion: 1, memoryVersion: 1, agentVersion: 2, allowSearch: false,
    accountRevision: credRev, accountConfirmation: 1, model: 'm-test', reasoningEffort: 'high', providerId: 'default', protocol: 'openai', baseUrl };
  const followHandle = createCommandHandler(db, { modules: [activity], hooks: { async onFactsChanged() {} } });
  await followHandle({ learner: studioLearner, actor: 'learner', purpose: 'teaching', type: 'activity.submitTurn', id: commandId(stableId('follow-origin')), input: { id: followParent, data: followOrigin } });
  const epochOf = studioFactEpoch(db), fullEpoch = await epochOf(fullId), deniedEpoch = await epochOf(deniedId);
  const saveReply = (turnId: string, feedbackKey: string, deriver: string, basis?: object[]) =>
    db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedStudioReply(tx, tick, {
      turnId, id: stableId(feedbackKey), deriver, rememberHead: true,
      reply: { model: 'm-test', rationale: 'ok', message: '首轮回复', evidenceIds: [], reads: [], trace: [], ...(basis && { workspaceBasis: basis }) },
      manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick, inputs: [{ kind: 'fact', id: turnId, rev: 1, accessEpoch: '0', mode: 'following' }] },
    })));
  await saveReply(followParent, 'follow-fb', 'activity/evidence-tutor-learning-tools-v1', [
    { id: fullId, rev: 1, epoch: fullEpoch, type: 'activity.textMaterial' },
    { id: fullId, rev: 1, epoch: '999', type: 'activity.textMaterial' },
    { id: deniedId, rev: 1, epoch: deniedEpoch, type: 'activity.textMaterial' },
    { id: stableId('missing-basis'), rev: 1, epoch: '0', type: 'content.asset' },
  ]);
  expect((await getSession(db, followParent)).turns[0]?.workspaceBasis).toEqual([
    { id: fullId, rev: 1, epoch: fullEpoch, type: 'activity.textMaterial', title: '材料', kind: 'material' },
    { id: fullId, rev: 1, epoch: '999', type: 'activity.textMaterial' },
    { id: deniedId, rev: 1, epoch: deniedEpoch, type: 'activity.textMaterial' },
    { id: stableId('missing-basis'), rev: 1, epoch: '0', type: 'content.asset' },
  ]);
  const turnId = stableId('old-prepare'), version = stableId('old-kit');
  await send('activity.submitTurn', 'old-turn', {
    id: turnId, data: { ...followOrigin, sessionId: turnId, attachment: { ...followOrigin.attachment, mode: 'prepare' } },
  }, 'teaching');
  const questions = [{ prompt: '三组各四枚，一共几枚？', answer: '十二枚' }, { prompt: '三组各五枚呢？', answer: '十五枚' }];
  const studyKit = { title: '回忆练习', lesson: '已完成讲义', questions };
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick => seedStudioReply(tx, tick, {
    turnId, id: version, deriver: 'activity/evidence-tutor-learning-tools-v1', rememberHead: true,
    reply: { model: 'm-test', message: '旧回复', studyKit },
    manifest: { version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: tick,
      inputs: [{ kind: 'fact', id: turnId, rev: 1, accessEpoch: '0', mode: 'following' }] },
  })));
  const count = async () => (await db.query('SELECT count(*) AS n FROM facts')).rows;
  const before = await count();
  const replay = async () => (await getSession(db, turnId)).turns[0]!;
  const prompts = questions.map(({ prompt }) => ({ prompt }));
  expect((await replay()).recall?.items).toEqual(prompts);
  expect(await count()).toEqual(before);
  const issued = stableId('recall-issuance', turnId, version);
  const items = questions.map((q, i) => ({ ...q, itemId: stableId('recall-item', turnId, version, String(i)) }));
  await send('activity.issueRecall', 'issued', {
    id: issued, data: { turn: { id: turnId, rev: 1 }, version, items, materials: [{ ref: { id: fullId, rev: 1 }, accessEpoch: fullEpoch }] },
  }, 'teaching');
  await send('activity.submitRecall', 'response', {
    id: stableId('old-response'), data: { issuance: { id: issued, rev: 1 }, itemId: items[0]!.itemId,
      responseId: 'answer', answer: '我猜十枚', observation: 'unknown' },
  });
  const history = await replay();
  expect(history.message).toBe(studyKit.lesson);
  expect(history.recall?.items).toEqual([{ ...prompts[0], learnerAnswer: '我猜十枚' }, prompts[1]]);
  expect(JSON.stringify(history)).not.toContain('十二枚');
  expect(history).not.toHaveProperty('studyKit');

  const follow = await studio.answer(followParent, followParent, '继续追问', 'req-follow', undefined, route);
  expect(await saved(db, follow.currentTurnId)).toMatchObject({ workspaceRevision: 'wrev-1', learningToolsVersion: 1, memoryVersion: 1, agentVersion: 2 });
  await expect(studio.answer(followParent, followParent, '继续追问', 'req-follow', undefined, route)).resolves.toMatchObject({ currentTurnId: follow.currentTurnId });
  await expect(studio.answer(followParent, followParent, '另一个问题', 'req-follow', undefined, route)).rejects.toMatchObject({ status: 409 });

  const legacyParent = stableId('session-legacy');
  const { learningToolsVersion: _lt, memoryVersion: _mv, workspaceRevision: _wr, ...rest } = followOrigin;
  await followHandle({ learner: studioLearner, actor: 'learner', purpose: 'teaching', type: 'activity.submitTurn',
    id: commandId(stableId('legacy-origin')), input: { id: legacyParent, data: { ...rest, sessionId: legacyParent, agentVersion: 1 } } });
  await saveReply(legacyParent, 'legacy-fb', 'activity/evidence-tutor-confirmed-v1');
  const legacyTurn = await saved(db, (await studio.answer(legacyParent, legacyParent, '继续追问', 'req-legacy', undefined, route)).currentTurnId);
  expect([legacyTurn.workspaceRevision, legacyTurn.learningToolsVersion, legacyTurn.memoryVersion]).toEqual([undefined, undefined, undefined]);

  const excerpt = await studio.start('companion', 'req-excerpt', '解释选段', { id: fullId, title: '材料', text: '材料正文第一段。', mode: 'ask' }, undefined, route);
  expect(await saved(db, excerpt.id)).toMatchObject({ workspaceRevision: 'wrev-1', learningToolsVersion: 1, agentVersion: 2 });
  await expect(studio.start('companion', 'req-forged', '伪造', { id: fullId, title: '材料', text: '不在原文里的伪造选段', mode: 'ask' }, undefined, route)).rejects.toMatchObject({ status: 400 });

  const freshId = await material('fresh', '刚拍材料未授教学。', false);
  await expect(studio.start('companion', 'req-fresh', '刚拍的卷子问同伴', { id: freshId, mode: 'ask' }, undefined, route))
    .rejects.toMatchObject({ status: 400 });

  access(false);
  const plainTurn = await saved(db, (await studio.start('companion', 'req-plain', '自由问', { id: fullId, mode: 'ask' }, undefined, route)).id);
  expect(plainTurn).toMatchObject({ agentVersion: 1, accountRevision: credRev, accountConfirmation: 1 });
  expect([plainTurn.workspaceRevision, plainTurn.learningToolsVersion, plainTurn.memoryVersion]).toEqual([undefined, undefined, undefined]);
  expect(plainTurn.attachmentBasis).toMatch(/^[0-9a-f]{64}$/);
  await expect(studio.start('companion', 'req-missing', '读取', { id: stableId('session-material', 'missing'), mode: 'ask' }, undefined, route)).rejects.toMatchObject({ status: 400 });

  access(true);
  const longId = await material('long', '长材料正文。'.repeat(3000), true);
  const longTurn = await saved(db, (await studio.start('companion', 'req-long', '读长材料', { id: longId, mode: 'prepare' }, undefined, route)).id);
  expect(longTurn.attachment!.text.length).toBeGreaterThan(3000);
  expect(longTurn.attachment!.text.length).toBeLessThanOrEqual(16_000);
  expect(longTurn.attachmentBasis).toMatch(/^[0-9a-f]{64}$/);
  expect(longTurn).toMatchObject({ workspaceRevision: 'wrev-1', learningToolsVersion: 1, agentVersion: 2 });

  await send('activity.correctIntakeText', 'correct-full', { materialId: fullId, intakeId: stableId('intake-document', fullId), expectedRev: 1, text: '更正后的正文。' });
  expect(await db.snapshot({ learner: studioLearner }, tx => attachmentCurrent(tx, firstTurn))).toBe(false);
  expect((await replay()).recall).toBeUndefined();
});

studioPgTest('steers pending companion turn with HTTP 202 instead of 409 and deduplicates by requestId', async db => {
  const [activity] = await loadStudioTestModules('activity');
  access(false);
  const studio = await openStudio(db, activity);
  const { origin, close } = await startStudioHttp(db, {}, { sessions: studio });
  const api = studioJsonApi<Record<string, any>>(origin);
  try {
    const started = await api('POST', '/api/sessions', { caseId: 'companion', question: '帮我讲牛顿定律', requestId: 'req-steer-init' });
    expect(started.status).toBe(202);
    const turnId = String(started.body.id);
    const steered = await api('POST', `/api/sessions/${turnId}/answers`, { parentId: turnId, answer: '补充约束：忽略摩擦', requestId: 'req-steer-1' });
    expect(steered).toMatchObject({ status: 202, body: { currentTurnId: turnId, status: 'pending' } });
    expect((await api('POST', `/api/sessions/${turnId}/answers`, { parentId: turnId, answer: '补充约束：忽略摩擦', requestId: 'req-steer-1' })).status).toBe(202);
    expect((await api('POST', `/api/sessions/${turnId}/answers`, { parentId: turnId, answer: '不同内容', requestId: 'req-steer-1' })).status).toBe(409);
    const reg = globalTurnSteeringRegistry.registerTurn(turnId);
    expect(await reg.pollSteer()).toMatchObject([{ id: 'req-steer-1', kind: 'steer', text: '补充约束：忽略摩擦' }]);
    globalTurnSteeringRegistry.unregisterTurn(turnId);
  } finally {
    await close();
  }
});

studioPgTest('lists cross-device classrooms via GET /api/classrooms and cancels pending turns preserving partial output', async db => {
  const [activity] = await loadStudioTestModules('activity');
  access(false);
  const studio = await openStudio(db, activity);
  await prepareTurnStreamTable(db);
  const { origin, close } = await startStudioHttp(db, {}, { sessions: studio });
  const api = studioJsonApi<Record<string, any>>(origin);
  try {
    const startedRoom = await api('POST', '/api/classrooms', { requestId: 'req-cls-hist', topic: '牛顿第二定律精讲', minutes: 20 });
    expect(startedRoom.status).toBe(202);
    const history = await api('GET', '/api/classrooms?limit=10');
    expect(history.status).toBe(200);
    expect(history.body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: startedRoom.body.id, topic: '牛顿第二定律精讲', status: 'active' }),
    ]));

    const chat = await api('POST', '/api/sessions', { caseId: 'companion', question: '推导动能定理', requestId: 'req-cancel-turn' });
    expect(chat.status).toBe(202);
    const turnId = String(chat.body.id);
    const { rows: [work] } = await db.query<WorkRef>('SELECT learner_id AS learner, id AS "workId", generation::text FROM work WHERE learner_id=$1 AND slot_key=$2', [studioLearner, turnId]);
    await publishTurnStreamProgress(db, studioLearner, work!, turnId, turnId, { phase: 'replying', message: '根据牛顿第二定律 $F=ma$' },
      async () => parseManifest({ version: 1, learner: studioLearner, purpose: 'teaching', gatherTick: '0', inputs: [] }));
    const liveController = registerActiveTurn(turnId);
    const cancelled = await api('POST', `/api/sessions/${turnId}/cancel`, {});
    expect(liveController.signal.aborted).toBe(true);
    releaseActiveTurn(turnId, liveController);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.cancelled).toBe(true);
    expect(cancelled.body.session.status).toBe('ready');
    expect(cancelled.body.session.turns[0]?.message).toContain('根据牛顿第二定律 $F=ma$');
    const cancelledAgain = await api('POST', `/api/sessions/${turnId}/cancel`, {});
    expect(cancelledAgain).toMatchObject({ status: 200, body: { cancelled: false } });
  } finally {
    await close();
  }
});

studioPgTest('free text starts a new turn after suspension and page exit releases only the specified interaction', async db => {
  const [activity] = await loadStudioTestModules('activity');
  access(false);
  await prepareTurnStreamTable(db);
  const studio = await openStudio(db, activity);
  const { origin, close } = await startStudioHttp(db, {}, { sessions: studio });
  const api = studioJsonApi<Record<string, string>>(origin);
  try {
    const first = await studio.start('companion', 'suspend-first', '请讲解。');
    const store = createAgentCheckpointStore(db, studioLearner, first.id);
    const suspend = async (turnId: string) => {
      const turn = { agentId: 'companion', turnId };
      await store.begin(turn);
      await store.save({ ...turn, sessionId: first.id, id: 'ref' }, { question: 'choice' });
    };
    await suspend(first.id);
    const next = await api('POST', `/api/sessions/${first.id}/answers`, {
      requestId: 'topic-change', parentId: first.id, answer: '换个话题。',
    });
    expect(next.status).toBe(202);
    expect(next.body.currentTurnId).not.toBe(first.id);
    expect(await store.status(first.id)).toBe('abandoned');
    const second = next.body.currentTurnId!;
    await suspend(second);
    const exit = (turnId: string) => api('POST', `/api/sessions/${first.id}/abandon`, { turnId });
    expect((await exit(first.id)).body).toMatchObject({ abandoned: false });
    expect((await exit(second)).body).toMatchObject({ abandoned: true });
    expect(await store.status(second)).toBe('abandoned');
  } finally {
    await close();
  }
});
