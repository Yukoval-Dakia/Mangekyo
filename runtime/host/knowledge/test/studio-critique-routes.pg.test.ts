import { expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  commandId, factId, learnerId, listLiveFactRows, readFactRevHistory, readRecordedCommand,
} from '@mangekyo/kernel/host-api';
import {
  mockProviderSettings, openStudioTestConfig, writeAuthorizedRoute,
} from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer, startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { eraseStudioFact, mutateFactAccess, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { propose_revision } from '../../core/propose-revision.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { createStudioCritiqueRoutePack } from '../studio-critique-routes.ts';

const path = '/api/studio-critique/projects';
const openQPath = '/api/me/open-questions';
const first = factId(stableId('essay-one'));
const second = factId(stableId('essay-two'));

studioPgTest('MAN-302 workshop uses commands, protects revisions, undoes and erases', async db => {
  const host = studioHost(db);
  await using server = await startStudioHttp(db, { routePacks: [createStudioCritiqueRoutePack({ db })] });
  const api = studioJsonApi<{
    undo_token: string;
    project: { rev: number };
    projects: { id: string }[];
    habits: unknown[];
  }>(server.origin);
  const post = async (op: string, args: Record<string, unknown>) => {
    const res = await api('POST', path, { id: first, op, ...args });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
  };
  const read = async () => (await api('GET', path)).body;
  const args = { title: '误差分析', goal: '解释原因', requestId: 'workshop-create' };
  const created = await post('create', args);
  expect(await post('create', args)).toEqual(created);
  expect((await api('POST', path, { op: 'create', id: first, ...args, title: '换稿' })).status).toBe(409);
  await post('lock_spine', { thesis: '测量误差', structureNodes: ['观察', '归因'], expectedRev: 1 });
  await post('draft', { body: '实验有误差。' });
  const critique = {
    layer: 'macro',
    annotations: [{ id: 'note', quote: '有误差', observation: '原因', promptQuestion: '为何？' }],
  };
  const unsafe = { ...critique.annotations[0], observation: '以下是为您重写的全文' };
  expect((await api('POST', path, { id: first, op: 'critique', annotations: [unsafe] })).status).toBe(400);
  const handle = host.boundHandler([await studioModule('content')], createStudioCommandHooks());
  const propose = (op: string, patch: Record<string, string>) => propose_revision(handle, {
    actor: 'companion', purpose: 'teaching', type: 'content.editStudioProject', id: commandId(stableId('review', op)),
    input: { id: first, expectedRev: 3, now: new Date().toISOString(), action: { id: first, op, ...patch } },
  });
  expect(await propose('lens', { lens: 'reviewer' })).toMatchObject({
    autonomy: 'yellow', diff: { op: 'lens' }, basis: [{ id: first, expectedRev: 3 }],
  });
  expect(await propose('draft', { body: '未经确认的改写' })).toMatchObject({ autonomy: 'red', confirmationRequired: true });
  expect(await read()).toMatchObject({ projects: [{ rev: 3, activeLens: null, drafts: [{ body: '实验有误差。' }] }] });
  await post('critique', critique);
  expect((await api('POST', path, { id: first, op: 'draft', body: '过期稿', expectedRev: 2 })).status).toBe(409);
  const revised = await post('draft', { body: '摩擦会导致系统误差。', expectedRev: 4 });
  expect(revised.project).toMatchObject({
    rev: 5, drafts: [{ annotations: critique.annotations }, { body: '摩擦会导致系统误差。' }],
  });
  expect((await api('POST', '/api/commands/' + revised.undo_token + '/undo', {})).status).toBe(200);
  expect(await read()).toMatchObject({ projects: [{ rev: 6, drafts: [{ body: '实验有误差。' }] }] });
  const other = await post('create', { id: second, title: '实验记录', goal: '复现实验' });
  const habit = await post('voice_habit', {
    id: 'habit', trait: '先列观察', guardrailNote: '保留第一人称', evidenceProjectIds: [first, second],
  });
  expect((await read()).habits).toHaveLength(1);
  await host.snapshot(async tx => {
    expect(await readRecordedCommand(tx, commandId(habit.undo_token)))
      .toMatchObject({ type: 'content.saveVoiceHabit' });
    expect([
      (await listLiveFactRows(tx, { types: ['content.studioProject'], purpose: 'teaching' })).length,
      (await listLiveFactRows(tx, { types: ['content.voiceHabit'], purpose: 'storage' })).length,
      (await listLiveFactRows(tx, { types: ['content.voiceHabit'], purpose: 'teaching' })).length,
      (await tx.query("SELECT label FROM effects WHERE label IN ('studio-project','voice-habit')")).rows.length,
    ]).toEqual([2, 1, 0, 0]);
  });
  await mutateFactAccess(db, second, { purpose: ['storage'], bumpEpoch: true });
  expect(await read()).toMatchObject({ projects: [{ id: first }], habits: [] });
  expect((await api('POST', '/api/commands/' + other.undo_token + '/undo', {})).status).toBe(409);
  await eraseStudioFact(db, first, stableId('erase-essay'), {
    expectedRev: 6, commandTypes: ['content.editStudioProject'],
  });
  expect(await read()).toEqual({ projects: [], habits: [] });
  await host.snapshot(async tx => {
    expect([
      await readFactRevHistory(tx, { factIds: [first] }),
      await readRecordedCommand(tx, commandId(created.undo_token)),
    ])
      .toEqual([[], undefined]);
  });
  expect((await api('POST', path, { id: first, op: 'create', ...args })).status).toBeGreaterThanOrEqual(400);
}, { timeout: 30_000 });

studioPgTest('MAN-442 skips zero-change draft revisions while preserving lock & auth', async db => {
  await using server = await startStudioHttp(db, { routePacks: [createStudioCritiqueRoutePack({ db })] });
  const api = studioJsonApi<{
    unchanged?: boolean;
    undo_token?: string;
    project: { rev: number; drafts: { version: number; body: string; annotations: unknown[] }[] };
  }>(server.origin);
  const id = factId(stableId('man442-proj'));
  const v0 = 'def f():\n  return 1';
  const send = (body: object) => api('POST', path, { id, ...body });
  await send({ op: 'create', title: '代码排版', kind: 'code', goal: '保留缩进' });
  await send({ op: 'lock_spine', thesis: '主干', structureNodes: ['输入', '输出'], expectedRev: 1 });
  expect((await send({ op: 'draft', body: v0, expectedRev: 2 })).status).toBe(201);
  const critique = {
    layer: 'macro',
    annotations: [{ id: 'a1', layer: 'macro', quote: 'return 1', observation: '清晰', promptQuestion: '边界呢？' }],
  };
  expect((await send({ op: 'critique', ...critique, expectedRev: 3 })).status).toBe(201);
  for (const res of await Promise.all(['noop-1', 'noop-2'].map(
    requestId => send({ op: 'draft', body: v0, expectedRev: 4, requestId }),
  ))) {
    expect([res.status, res.body.unchanged, res.body.undo_token, res.body.project.rev, res.body.project.drafts.length])
      .toEqual([200, true, undefined, 4, 1]);
    expect(res.body.project.drafts[0]!.annotations).toEqual(critique.annotations);
  }
  for (const [body, expectedRev, len] of [
    ['def f():\n    return 1', 4, 2], ['    return 1\ndef f():', 5, 3],
  ] as const) {
    const res = await send({ op: 'draft', body, expectedRev });
    expect([res.status, res.body.project.drafts.length]).toEqual([201, len]);
  }
  const restoreReq = { op: 'draft', body: v0, expectedRev: 6, requestId: 'restore-v0' };
  const restored = await send(restoreReq);
  expect([restored.status, restored.body.project.drafts.length]).toEqual([201, 4]);
  expect((await send(restoreReq)).body).toEqual(restored.body);
  expect((await send({ op: 'draft', body: v0, expectedRev: 4 })).status).toBe(409);
  await mutateFactAccess(db, id, { purpose: ['storage'] });
  expect((await send({ op: 'draft', body: v0, expectedRev: 7 })).status).toBeGreaterThanOrEqual(400);
}, { timeout: 30_000 });

studioPgTest('MAN-496 & MAN-497 open-question archive conflicts & requestId idempotency', async db => {
  const host = studioHost(db);
  await using server = await startStudioHttp(db, { routePacks: [createStudioCritiqueRoutePack({ db })] });
  const api = studioJsonApi<{
    commandId?: string;
    wrote?: { id: string; rev: number }[];
    code?: string;
    error?: string;
    questions?: { id: string; rev: number; status: string; question: string }[];
  }>(server.origin);
  const postQ = (body: object) => api('POST', openQPath, body);
  const saveBody = {
    action: 'add', question: '紫藤花期为何不同', notes: '光照积温', purpose: 'curiosity', requestId: 'q-req-1',
  };
  const [s1, s2] = await Promise.all([postQ(saveBody), postQ(saveBody)]);
  const s3 = await postQ(saveBody);
  expect([s1.status, s2.body, s3.body]).toEqual([201, s1.body, s1.body]);
  const q1Id = factId(s1.body.wrote![0]!.id);
  for (const conflict of [
    { ...saveBody, question: '换一个问题' },
    { action: 'update', id: q1Id, expectedRev: 1, question: '跨动作改写', requestId: 'q-req-1' },
    { action: 'archive', id: q1Id, expectedRev: 1, requestId: 'q-req-1' },
  ]) expect(await postQ(conflict)).toMatchObject({ status: 409, body: { code: 'duplicate_request_conflict' } });
  const dupText = await postQ({ ...saveBody, requestId: 'q-req-2' });
  expect(dupText.status).toBe(201);
  const q2Id = factId(dupText.body.wrote![0]!.id);
  expect(q2Id).not.toBe(q1Id);
  await host.snapshot(async tx => {
    const rows = await listLiveFactRows(tx, { types: ['learner.openQuestion'], purpose: 'curiosity' });
    expect(rows.map(r => r.id).sort()).toEqual([q1Id, q2Id].sort());
  });
  const [a1, a2] = await Promise.all([
    postQ({ action: 'archive', id: q1Id, expectedRev: 1 }), postQ({ action: 'archive', id: q1Id, expectedRev: 1 }),
  ]);
  expect([a1.status, a2.status].sort()).toEqual([201, 409]);
  expect((a1.status === 409 ? a1 : a2).body.code).toBe('open_question_already_archived');
  for (const stale of [{ action: 'archive', id: q1Id, expectedRev: 1 }, saveBody]) {
    expect(await postQ(stale)).toMatchObject({ status: 409, body: { code: 'open_question_already_archived' } });
  }
  await host.snapshot(async tx => {
    const revs = await readFactRevHistory(tx, { factIds: [q1Id] });
    expect([revs.map(r => r.rev), (revs[1]!.data as { status: string }).status]).toEqual([[1, 2], 'archived']);
  });
  const secretText = '绝不外泄的新题干';
  expect((await postQ({ action: 'update', id: q2Id, expectedRev: 1, question: secretText })).status).toBe(201);
  const activeConflict = await postQ({ action: 'archive', id: q2Id, expectedRev: 1 });
  expect(activeConflict).toMatchObject({ status: 409, body: { code: 'revision_conflict' } });
  expect(JSON.stringify(activeConflict.body)).not.toContain(secretText);

  const projId = factId(stableId('man496-proj'));
  await api('POST', path, { id: projId, op: 'create', title: '私密作品', goal: '隔离测试' });
  await mutateFactAccess(db, projId, { purpose: ['curiosity', 'teaching'] });
  const q3Id = factId((await postQ({
    action: 'add', question: '待撤权问题', purpose: 'curiosity', requestId: 'q-req-3',
  })).body.wrote![0]!.id);
  await mutateFactAccess(db, q3Id, { purpose: ['storage'] });
  await eraseStudioFact(db, q2Id, stableId('erase-q2'), {
    expectedRev: 2, commandTypes: ['learner.manageOpenQuestion'],
  });
  for (const badId of [factId(stableId('missing-q')), projId, q3Id, q2Id]) {
    const res = await postQ({ action: 'archive', id: badId, expectedRev: 1 });
    expect(res).toMatchObject({ status: 404, body: { code: 'open_question_unavailable' } });
    expect(JSON.stringify(res.body)).not.toMatch(/私密作品|待撤权问题|绝不外泄/);
  }
  for (const badId of [projId, q3Id, q2Id]) {
    expect(await postQ({ action: 'add', id: badId, question: '探测存在性', purpose: 'curiosity' }))
      .toMatchObject({ status: 404, body: { code: 'open_question_unavailable' } });
    expect(await api('POST', '/api/curiosity/wilderness', { id: badId, topic: '探测存在性', excerpt: '摘录' }))
      .toMatchObject({ status: 404, body: { code: 'open_question_unavailable' } });
  }
  const q4Id = factId((await postQ({
    action: 'add', question: '可读问题', purpose: 'curiosity', requestId: 'q-req-4',
  })).body.wrote![0]!.id);
  expect(await postQ({ action: 'add', id: q4Id, question: '重复标识', purpose: 'curiosity' }))
    .toMatchObject({ status: 409, body: { code: 'already_exists' } });
  expect(await postQ({ action: 'add', id: q1Id, question: '归档标识', purpose: 'curiosity' }))
    .toMatchObject({ status: 409, body: { code: 'open_question_already_archived' } });
  expect((await postQ({ ...saveBody, requestId: 'q-req-2' })).status).toBe(410);
  const otherLearner = learnerId(stableId('other-learner-man497'));
  await db.tx({ learner: otherLearner }, async tx => {
    await tx.query('INSERT INTO learners(id) VALUES($1) ON CONFLICT DO NOTHING', [otherLearner]);
    expect(await listLiveFactRows(tx, { types: ['learner.openQuestion'], purpose: 'curiosity' })).toEqual([]);
  });
}, { timeout: 30_000 });

studioPgTest('MAN-440 & MAN-441 studio kinds, reader lens, auth gate & re-critique', async db => {
  const config = openStudioTestConfig('man440-', { MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });
  let providerCalls = 0;
  let mode: 'fail' | 'ok' = 'fail';
  const leakedSecret = 'sk-secret-upstream-502-trace';
  const mockProvider = await startMockServer((_req, res, raw) => {
    providerCalls++;
    if (mode === 'fail') {
      res.writeHead(502, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: `Upstream 502: ${leakedSecret}` } }));
      return;
    }
    const content = raw.includes('reader_lens')
      ? JSON.stringify({ readerLensNote: '模型追问：输入为空数组时模块如何保证边界？' })
      : JSON.stringify({
        layer: 'macro',
        annotations: [{
          id: 'llm-m1', quote: 'return items', observation: '入口职责清晰。', promptQuestion: '边界输入是否已显式约束？',
        }],
      });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      model: 'fixture-model', choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    }));
  });
  try {
    await using server = await startStudioHttp(db, {});
    const api = studioJsonApi<{
      project: {
        id: string;
        rev: number;
        kind: string;
        brief: { goal: string; audience: string };
        activeLens: string | null;
        drafts: { version: number; critiqueSource?: string; annotations: { id: string }[] }[];
      };
      projects: { id: string; kind: string; brief: { goal: string } }[];
      skillSource?: string;
      degraded?: boolean;
      degradedCode?: string;
      readerLensNote?: string;
      readerLensDraftVersion?: number;
      readerLens?: string;
    }>(server.origin);
    const kinds = [
      { id: factId(stableId('m441-e')), title: '快速排序', kind: 'essay', goal: '阐明分治思想' },
      { id: factId(stableId('m441-c')), title: '快速排序', kind: 'code', goal: '厘清边界与复杂度' },
      { id: factId(stableId('m441-r')), title: '实验报告', kind: 'research', goal: '验证对照变量' },
      { id: factId(stableId('m441-p')), title: '脚手架', kind: 'project', goal: '交付可用命令' },
    ] as const;
    for (const item of kinds) {
      const res = await api('POST', path, { op: 'create', ...item, audience: '评审者' });
      expect([res.status, res.body.project])
        .toMatchObject([201, { kind: item.kind, brief: { goal: item.goal, audience: '评审者' } }]);
    }
    expect((await api('GET', path)).body.projects.map(p => [p.kind, p.brief.goal]).sort())
      .toEqual(kinds.map(k => [k.kind, k.goal]).sort());
    const codeId = kinds[1].id;
    const postC = (body: object) => api('POST', path, { id: codeId, ...body });
    const noDraft = await postC({ op: 'lens', lens: 'future_maintainer', expectedRev: 1 });
    expect([noDraft.status, noDraft.body.readerLensNote, providerCalls]).toEqual([201, undefined, 0]);
    await postC({ op: 'lock_spine', thesis: '原地分区排序', structureNodes: ['基准选择', '空数组边界'], expectedRev: 2 });
    await postC({ op: 'draft', body: 'function sort(items) {\n  return items;\n}', expectedRev: 3 });
    config.writeSettings({ version: 2, activeProviderId: '', providers: [], mcpServers: [] });
    const uncfg = await postC({ op: 'lens', lens: 'layperson', expectedRev: 4 });
    expect(uncfg.body).toMatchObject({
      skillSource: 'fallback', degraded: true, degradedCode: 'not_configured',
      readerLensDraftVersion: 0, readerLens: 'layperson',
    });
    expect([Boolean(uncfg.body.readerLensNote), providerCalls]).toEqual([true, 0]);
    config.writeSettings(mockProviderSettings({ baseUrl: `${mockProvider.origin}/v1`, model: 'fixture-model' }));
    config.writeAccess({ version: 1, routes: {} });
    const accessBefore = readFileSync(join(config.directory, 'access.json'), 'utf8');
    const unauth = await postC({ op: 'critique', layer: 'macro', expectedRev: 5, critiqueSource: 'llm' });
    expect(unauth.body).toMatchObject({ skillSource: 'fallback', degraded: true, degradedCode: 'not_authorized' });
    expect([unauth.body.project.drafts.length, unauth.body.project.drafts[0]!.critiqueSource, providerCalls,
      readFileSync(join(config.directory, 'access.json'), 'utf8')]).toEqual([1, 'fallback', 0, accessBefore]);
    writeAuthorizedRoute(config, { baseUrl: `${mockProvider.origin}/v1`, model: 'fixture-model' }, 'man440-grant');
    const failLens = await postC({ op: 'lens', lens: 'reviewer', expectedRev: 6 });
    expect(failLens.body).toMatchObject({
      skillSource: 'fallback', degraded: true, degradedCode: 'temporarily_unavailable',
    });
    expect([JSON.stringify(failLens.body).includes(leakedSecret), providerCalls]).toEqual([false, 1]);
    mode = 'ok';
    expect((await postC({ op: 'lens', lens: 'reviewer', expectedRev: 7 })).body).toMatchObject({
      skillSource: 'llm', degraded: false, readerLensDraftVersion: 0, readerLens: 'reviewer',
      readerLensNote: '模型追问：输入为空数组时模块如何保证边界？',
    });
    const okCrit = await postC({ op: 'critique', layer: 'macro', expectedRev: 8 });
    expect(okCrit.body).toMatchObject({ skillSource: 'llm', degraded: false });
    expect([okCrit.body.project.drafts.length, okCrit.body.project.drafts[0]!.critiqueSource,
      okCrit.body.project.drafts[0]!.annotations.length <= 3]).toEqual([1, 'llm', true]);
  } finally {
    await mockProvider.close();
    config.close();
  }
}, { timeout: 30_000 });
