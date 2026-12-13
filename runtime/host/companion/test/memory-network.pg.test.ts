import { expect } from 'vitest';
import { factId } from '../../../../kernel/src/declarations/ids.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { endpointCommand } from '../../core/endpoint-kit.ts';
import { stableId, studioHost, studioLearner } from '../../core/identity.ts';
import { createExportRoutePack } from '../../research/study-folio.ts';
import { createHostCoreHttp } from '../http.ts';
import { closeServer, freePort, listenLoopback } from './fixtures/studio-http.ts';
import { openMemoryNetwork } from '../../research/memory-network.ts';
import { openTransparency } from '../../research/transparency.ts';
import { openMemoryManagement } from '../memory-management.ts';
import { recallLearnerMemory } from '../../knowledge/learner-context.ts';
import { loadStudioTestModules, studioTestCommands } from './modules.ts';
import { simpleQuestionAsset, studioPgTest } from './fixtures/studio-pg.ts';

studioPgTest('preference saves require explicit research use and replay prior command identities', async db => {
  const [learner] = await loadStudioTestModules('learner');
  const host = studioHost(db);
  const network = openMemoryNetwork(db);
  const purposes = (id: ReturnType<typeof factId>) => host.snapshot(async tx =>
    (await host.read(tx, 'storage').fact(id, { mode: 'following' })).purpose);
  const ordinary = { requestId: 'preference-ordinary', text: '先画图' };
  const saved = await network.mutatePreference('declare', ordinary);
  expect(await network.mutatePreference('declare', ordinary)).toEqual(saved);
  expect(await purposes(saved.ref.id)).toEqual(['storage', 'teaching']);
  const savedNull = await network.mutatePreference('declare', { requestId: 'preference-ordinary-null', text: '先列已知量', research: null });
  expect(await purposes(savedNull.ref.id)).toEqual(['storage', 'teaching']);
  const explicit = await network.mutatePreference('declare', { requestId: 'preference-explicit', text: '先验算', research: true });
  expect(await purposes(explicit.ref.id)).toContain('background-research');

  const legacy = { requestId: 'preference-legacy', text: '先读定义' };
  const id = factId(stableId('learner-preference', legacy.requestId));
  const key = stableId('memory-preference-command', 'declare', id, legacy.requestId);
  const send = host.boundHandler([learner], createStudioCommandHooks());
  const old = await send(endpointCommand('storage', 'learner.declarePreference', key, {
    id, teach: true, research: true, data: { text: legacy.text, tags: [], scope: {} },
  }));
  expect(await network.mutatePreference('declare', legacy)).toEqual({ ref: old.wrote[0] });
  expect(await network.mutatePreference('declare', { ...legacy, research: null })).toEqual({ ref: old.wrote[0] });
  await expect(network.mutatePreference('declare', { ...legacy, text: '先做练习' })).rejects.toMatchObject({ status: 409 });
  await network.mutatePreference('purposes', { id, requestId: 'preference-legacy-revoke', expectedRev: 1, teaching: true, research: false });
  expect(await network.mutatePreference('declare', legacy)).toEqual({ ref: old.wrote[0] });
  expect(await network.mutatePreference('declare', { ...legacy, research: null })).toEqual({ ref: old.wrote[0] });
  expect(await purposes(id)).toEqual(['storage', 'teaching']);
});

studioPgTest('MAN-136 感悟绑定跃迁原件，声明凭据只能撤回对应版本', async db => {
  const network = openMemoryNetwork(db);
  const modules = await loadStudioTestModules('activity', 'content', 'learner');
  const { send } = studioTestCommands(db, modules, 'anthology', 'storage');
  const id = (key: string) => factId(stableId('anthology-fact', key));
  const grant = (key: string) => send('activity.setWorkspaceTeaching', `teach-${key}`, {
    id: id(key), expectedRev: 1, enabled: true,
  });
  await send('activity.organizerCreateNote', 'src', { id: id('src'), title: '极限笔记', markdown: '定义', materialId: null });
  await grant('src');
  await send('content.createKnowledgeEntity', 'kc', {
    id: id('kc'), purpose: 'teaching', entity: { kind: 'concept', canonicalName: '极限', aliases: [], merged_into: null },
    resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [{ id: id('src'), rev: 2, accessEpoch: '1' }] },
  }, 'teaching');
  for (const [key, submittedAt, answer] of [
    ['old', '2025-01-01T10:00:00.000Z', '0'], ['new', '2025-02-01T10:00:00.000Z', '1'],
  ] as const) {
    const paperId = id(`paper-${key}`);
    await send('activity.saveWorkbookPaper', `paper-${key}`, {
      id: paperId, data: { title: '极限小测', materialId: null, savedAt: submittedAt, questions: [{
        id: 'item', kind: 'numeric', prompt: '求 lim(x->0) sin(x)/x', answer: 1, tolerance: 0, unit: null,
        explanation: null, conceptIds: [id('kc')],
      }] },
    });
    await grant(`paper-${key}`);
    const scope = { kind: 'question', paper: { id: paperId, rev: 2 }, items: ['item'] };
    const permit = id(`permit-${key}`);
    await send('activity.recordWorkbookPresentation', `permit-${key}`, { id: permit, data: { ...scope, phase: 'permit' } });
    await send('activity.recordWorkbookPresentation', `display-${key}`, {
      id: id(`display-${key}`), data: { ...scope, phase: 'displayed', permit },
    });
    await send('activity.submitWorkbookAttempt', key, {
      id: id(key), data: { paperId, requestId: `anthology-${key}`, submittedAt, answers: { item: answer } },
    });
    await grant(key);
  }
  const overview = () => openTransparency(db).memoryOverview();
  const entry = async () => (await overview()).thresholdAnthology.quarters[0]?.entries[0];
  expect(await entry()).toMatchObject({ conceptId: id('kc'), note: null });
  const anthologyEntryId = (await entry())!.id;
  const saved = await network.mutatePreference('declare', {
    requestId: 'anthology-note-1', text: '先画图！', anthologyEntryId,
  });
  expect(saved).toMatchObject({ undo_token: expect.any(String) });
  expect((await entry())?.note).toBe('先画图。');
  expect((await overview()).stickyDirectives).toMatchObject([{
    id: saved.ref.id, origin: 'learner', scope: { context: anthologyEntryId }, sticky: true, mayTeach: false,
  }]);
  const port = await freePort();
  const server = createHostCoreHttp({ port, routePacks: [createExportRoutePack(db)] });
  await listenLoopback(server, port);
  const folio = async (extra = '') => {
    const response = await fetch(`http://127.0.0.1:${port}/api/export?format=folio${extra}`);
    expect(response.status).toBe(200);
    return response.text();
  };
  try {
    const first = await folio();
    expect(first).toContain('我的作答：0');
    expect(first).toContain('我的作答：1');
    expect(first).toContain('先画图。');
    expect(first).not.toMatch(/anthology|[a-z0-9]{26}|\/papers/i);
    expect(await folio(`&dismissedAnthologyId=${encodeURIComponent(anthologyEntryId)}`)).not.toContain('我的作答');
    const retract = { id: saved.ref.id, expectedRev: saved.ref.rev, requestId: 'anthology-retract-1' };
    await expect(network.mutatePreference('retract', { ...retract, undo_token: stableId('unrelated') }))
      .rejects.toMatchObject({ status: 409 });
    await network.mutatePreference('retract', { ...retract, undo_token: saved.undo_token });
    expect((await overview()).stickyDirectives).toEqual([]);
    expect((await entry())?.note).toBeNull();
    const withoutNote = await folio();
    expect(withoutNote).not.toContain('先画图');
    expect(withoutNote).toContain('我的作答：1');
    await send('activity.setWorkspaceTeaching', 'withdraw-old', { id: id('old'), expectedRev: 2, enabled: false });
    expect(await entry()).toBeUndefined();
    expect(await folio()).not.toContain('我的作答');
  } finally {
    await closeServer(server);
  }
});

studioPgTest('memory network keypoints: compressed brief, zero raw injection, hold/forget propagation', async db => {
  const modules = await loadStudioTestModules('activity', 'companion', 'content', 'learner', 'plan');
  const [activity, companion] = modules;
  const { sendAs: send } = studioTestCommands(db, modules, 'mn-cmd', 'teaching', {
    crossModuleWrites: { 'activity.setWorkspaceTeaching': { set_purpose: ['activity.studyGoal'] } },
  });
  const overview = openTransparency(db).memoryOverview;
  const id = (key: string) => factId(stableId('mn', key));
  const grantTeach = (key: string, target: ReturnType<typeof factId>) =>
    send('activity.setWorkspaceTeaching', key, { id: target, expectedRev: 1, enabled: true }, 'learner', 'storage');

  const srcNoteId = id('note');
  await send('activity.organizerCreateNote', 'note', { id: srcNoteId, title: '极限笔记', markdown: '定义', materialId: null }, 'learner', 'storage');
  await grantTeach('note-teach', srcNoteId);
  const noteUse = { id: srcNoteId, rev: 2, accessEpoch: '1' };
  const c1 = id('c1'), c2 = id('c2');
  for (const [key, name] of [['c1', '极限'], ['c2', '导数']] as const) {
    await send('content.createKnowledgeEntity', key, { id: key === 'c1' ? c1 : c2, purpose: 'teaching',
      entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null },
      resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [noteUse] } });
  }
  const c1Use = { id: c1, rev: 1, accessEpoch: '0' }, c2Use = { id: c2, rev: 1, accessEpoch: '0' };
  const from = { kind: 'concept', sourceUse: c1Use }, to = { kind: 'concept', sourceUse: c2Use };
  const prereqClaim = { kind: 'prereq_of', scope: 'calculus', from, to, sourceUses: [c1Use, c2Use] };
  const proofId = id('edge-proof');
  await send('content.recordKnowledgeEdgeEvidence', 'proof', { id: proofId, purpose: 'teaching', method: 'trusted_source', edge: prereqClaim });
  await send('content.createVerifiedKnowledgeEdge', 'e-prereq', { id: id('e-prereq'), purpose: 'teaching', edge: prereqClaim, verification: { id: proofId, rev: 1, accessEpoch: '0' } });
  const goal = id('goal');
  await send('activity.setStudyGoal', 'goal', { id: goal, data: { text: '周六不安排学习。' + '目标细节'.repeat(350) } }, 'learner', 'storage');
  await grantTeach('goal-use', goal);
  await send('learner.declarePreference', 'private', { id: id('private'), data: { text: '只保存的私人偏好', tags: [], scope: {} } }, 'learner', 'storage');

  const paperId = id('paper'), sourceQuestion = { id: id('source-question'), rev: 1, accessEpoch: '0' };
  await send('content.saveQuestion', 'source-question', { id: sourceQuestion.id, purpose: 'teaching', asset: simpleQuestionAsset('极限题', '写出求极限的方法') });
  await send('content.createKnowledgeEdge', 'question-concept', { id: id('question-concept'), purpose: 'teaching',
    edge: { kind: 'targets_concept', scope: 'calculus', from: { kind: 'question', sourceUse: sourceQuestion }, to, sourceUses: [sourceQuestion, c2Use] } });
  await send('activity.saveWorkbookPaper', 'paper', { id: paperId, data: { title: '小测', materialId: null, savedAt: '2026-11-21T09:00:00.000Z',
    questions: [{ id: 'item1', kind: 'numeric', prompt: '求极限', answer: 1, tolerance: 0, unit: null, explanation: null },
      { id: 'item2', kind: 'exact', prompt: '写出求极限的方法', answers: ['代入法'], explanation: null, sourceQuestionRef: { id: sourceQuestion.id, rev: 1 } }] } }, 'learner', 'storage');
  await grantTeach('paper-use', paperId);
  const attemptId = id('att');
  await send('activity.submitWorkbookAttempt', 'att', { id: attemptId, data: { paperId, requestId: 'att-req-0001', submittedAt: '2026-11-21T09:05:00.000Z',
    answers: { item1: '1', item2: '私密作答'.repeat(180) } } }, 'learner', 'storage');
  await grantTeach('att-teach', attemptId);

  const longAnswer = '我习惯先画图再推导；不要推送刷题提醒。' + '补充说明'.repeat(400);
  const turnId = id('turn');
  await send('activity.submitTurn', 'turn', { id: turnId, data: { sessionId: turnId, caseId: 'companion', parentId: null, answer: longAnswer,
    memoryVersion: 1, workspaceRevision: 'w1', allowBackgroundUnderstanding: true, model: 'm', baseUrl: 'http://127.0.0.1:4000/v1' } });
  const turnUse = (excerpt: string) => ({ id: turnId, rev: 1, accessEpoch: '0', start: longAnswer.indexOf(excerpt), excerpt });
  const prefId = id('m-pref'), refusalId = id('m-refusal');
  const dirBase = { version: 1, action: 'remember', origin: 'turn', authority: 'directive', scope: { kind: 'general' }, valid_until: null, supersedes: null };
  await send('companion.saveBelief', 'beliefs', {
    turn: turnId,
    directives: [
      { id: prefId, data: { ...dirBase, category: 'preference', text: '我习惯先画图再推导', evidence_refs: [turnUse('我习惯先画图再推导')] } },
      { id: refusalId, data: { ...dirBase, category: 'refusal', refusal: { goal: 'practice', intent_key: 'drill', reopen_condition: { kind: 'learner_request' } },
        text: '不要推送刷题提醒', evidence_refs: [turnUse('不要推送刷题提醒')] } },
    ],
    hypotheses: [{ id: id('h1'), quote: null, data: { version: 2, kind: 'observation', text: '能独立完成标准极限求值', scope: { kind: 'general' },
      ttl: null, sticky: false, undo_token: id('h1-undo'), evidence_refs: [{ id: attemptId, rev: 2, accessEpoch: '1', anchor: 'item1', excerpt: '1', direction: 'support' }],
      belief: { turn: turnId, supersedes: null, forgotten: false } } }],
  }, 'companion');

  const gateway = (ownerId: string) => recallLearnerMemory({
    db, owner: { kind: 'session', id: ownerId, step: 'memory' },
    scope: { preference: {}, links: [{ kind: 'concept', id: c2 }], attempt: { id: attemptId, itemId: 'item2' } },
    intent: 'tutoring', maxBytes: 8192, maySend: () => true, authorize: async () => {},
  });

  const packet = await gateway('mn-session');
  expect(packet).toBeDefined();
  const bundle = packet!.bundle as { data: Record<string, unknown[]>; omitted: { cause?: string; reason: string }[] };
  expect(bundle.data.current_answer).toBeUndefined();
  expect(bundle.data.memory).toBeUndefined();
  const context = packet!.context;
  expect(context).not.toContain('补充说明');
  expect(context).toContain('周六不安排学习');
  expect(context).not.toMatch(/目标细节|只保存的私人偏好|私密作答/);
  expect(bundle.omitted).toContainEqual(expect.objectContaining({ region: 'current_answer', reason: 'budget' }));
  expect(bundle.omitted).toContainEqual(expect.objectContaining({ cause: 'save_only' }));
  expect(context).toContain('极限是前置概念');
  const keypoints = (bundle.data.keypoints as { keypoints: { lane: string; text: string }[] }[])[0]!.keypoints;
  expect(keypoints.filter(point => point.lane === 'hard').length).toBeLessThanOrEqual(4);
  for (const point of keypoints) expect([...point.text].length).toBeLessThanOrEqual(point.lane === 'hard' ? 80 : 60);
  expect(keypoints.some(point => point.text.includes('不要推送刷题提醒'))).toBe(true);
  expect(packet!.receipt.bulletCount).toBe(keypoints.length);
  expect(packet!.receipt.bytes).toBe(Buffer.byteLength(context));
  expect(packet!.receipt.bytes).toBeLessThanOrEqual(3200);

  const manage = openMemoryManagement(db, activity, companion);
  const hypothesis = (await overview()).hypotheses[0]!;
  const hidden = await manage.manage(hypothesis.id, { action: 'forget', rev: hypothesis.rev, accessEpoch: hypothesis.accessEpoch, requestId: 'hide-hypothesis' });
  expect((await overview()).hypotheses).toHaveLength(0);
  expect((await db.query('SELECT feedback FROM memory_utilization WHERE learner_id=$1 AND fact_id=$2', [studioLearner, hypothesis.id])).rows).toEqual([{ feedback: 'forget' }]);
  await manage.undo(hypothesis.id, { undo_token: 'memory' in hidden ? hidden.memory.undo_token : null });
  expect((await overview()).hypotheses.map(item => item.id)).toEqual([hypothesis.id]);
  const network = async () => (await overview()).memoryNetwork;
  await manage.manage(hypothesis.id, { action: 'hold', requestId: 'hold-hypothesis' });
  const heldHypothesis = await network();
  expect(heldHypothesis.heldIds).toContain(hypothesis.id);
  expect(heldHypothesis.threads.flatMap(thread => thread.misconceptions)).toContainEqual(expect.objectContaining({ id: hypothesis.id, held: true }));
  await manage.manage(hypothesis.id, { action: 'unhold', requestId: 'unhold-hypothesis' });
  expect((await network()).threads.flatMap(thread => thread.misconceptions)).toContainEqual(expect.objectContaining({ id: hypothesis.id, held: false }));

  await manage.manage(refusalId, { action: 'hold', requestId: 'hold-req-1' });
  const heldPacket = await gateway('mn-session-hold');
  expect(heldPacket!.context).not.toContain('不要推送刷题提醒');
  expect(heldPacket!.bundle.omitted.some(item => 'cause' in item && item.cause === 'held')).toBe(true);
  const afterHold = await network();
  expect(afterHold.directives.items.find(item => item.id === refusalId)?.held).toBe(true);
  expect(afterHold.keypoints.some(point => point.text.includes('不要推送刷题提醒'))).toBe(false);

  const receipt = await manage.manage(refusalId, { action: 'forget', rev: 1, accessEpoch: '0', requestId: 'forget-req-1' });
  const token = (receipt as { memory?: { undo_token?: string } }).memory?.undo_token;
  expect(token).toBeDefined();
  expect((await gateway('mn-session-forget'))!.context).not.toContain('不要推送刷题提醒');
  await manage.undo((receipt as { id?: string }).id!, { undo_token: token });
  expect((await network()).directives.items.some(item => item.id === refusalId)).toBe(true);
  await manage.manage(refusalId, { action: 'unhold', requestId: 'unhold-req-1' });
  expect((await network()).keypoints.some(point => point.text.includes('不要推送刷题提醒'))).toBe(true);

  await manage.manage(prefId, { action: 'correct', text: '先看例题再独立推导', rev: 1, accessEpoch: '0', requestId: 'correct-req-1' });
  const corrected = await gateway('mn-session-corrected');
  expect(corrected?.context).toContain('先看例题再独立推导');
  expect(corrected?.context).not.toContain('我习惯先画图再推导');
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
    tx.query('INSERT INTO tombstones (learner_id, kind, id, generation) VALUES ($1, $2, $3, $4)', [studioLearner, 'fact', prefId, tick])));
  const tombstoned = await gateway('mn-session-tombstone');
  expect(tombstoned!.context).not.toContain('先看例题再独立推导');
  expect(tombstoned!.bundle.omitted).toContainEqual(expect.objectContaining({ cause: 'basis_stale' }));
  expect(tombstoned!.context).toContain('不要推送刷题提醒');
  await send('activity.setWorkspaceTeaching', 'revoke-turn', { id: turnId, expectedRev: 1, enabled: false }, 'learner', 'storage');
  const revoked = await gateway('mn-session-revoked');
  expect(revoked!.context).not.toMatch(/先看例题再独立推导|不要推送刷题提醒|补充说明/);
  expect(revoked!.bundle.omitted).toContainEqual(expect.objectContaining({ cause: 'revoked' }));
});
