import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  commandId, eraseOriginal, factId, learnerId, listLiveFactRows, readFactRevHistory, readRecordedCommand,
} from '@mangekyo/kernel/host-api';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { mockProviderSettings, openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { startMockServer, startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { mutateFactAccess } from '../../companion/test/fixtures/studio-pg.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { propose_revision } from '../../core/propose-revision.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { createStudioCritiqueRoutePack } from '../studio-critique-routes.ts';

const path = '/api/studio-critique/projects';
const openQPath = '/api/me/open-questions';
const first = factId(stableId('essay-one'));
const second = factId(stableId('essay-two'));

it.runIf(testDatabaseUrl)('MAN-302 workshop uses commands, protects revisions, undoes and erases without effect payloads', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    await using server = await startStudioHttp(db, { routePacks: [createStudioCritiqueRoutePack({ db })] });
    const api = studioJsonApi<{
      undo_token: string; project: { rev: number }; projects: { id: string }[]; habits: unknown[];
    }>(server.origin);
    const post = async (op: string, args: Record<string, unknown>) => {
      const response = await api('POST', path, { id: first, op, ...args });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return response.body;
    };
    const read = async () => (await api('GET', path)).body;
    const args = { title: '误差分析', goal: '解释原因', requestId: 'workshop-create' };
    const created = await post('create', args);
    expect(await post('create', args)).toEqual(created);
    expect((await api('POST', path, { op: 'create', id: first, ...args, title: '换稿' })).status).toBe(409);
    await post('lock_spine', { thesis: '测量误差', structureNodes: ['观察', '归因'], expectedRev: 1 });
    await post('draft', { body: '实验有误差。' });
    const critique = { layer: 'macro', annotations: [{
      id: 'note', quote: '有误差', observation: '原因', promptQuestion: '为何？',
    }] };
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
    expect(revised.project).toMatchObject({ rev: 5, drafts: [{ annotations: critique.annotations }, { body: '摩擦会导致系统误差。' }] });
    const undo = await api('POST', '/api/commands/' + revised.undo_token + '/undo', {});
    expect(undo.status, JSON.stringify(undo.body)).toBe(200);
    expect(await read()).toMatchObject({ projects: [{ rev: 6, drafts: [{ body: '实验有误差。' }] }] });
    const other = await post('create', { id: second, title: '实验记录', goal: '复现实验' });
    const habit = await post('voice_habit', {
      id: 'habit', trait: '先列观察', guardrailNote: '保留第一人称', evidenceProjectIds: [first, second],
    });
    expect((await read()).habits).toHaveLength(1);
    await host.snapshot(async tx => {
      expect(await readRecordedCommand(tx, commandId(habit.undo_token))).toMatchObject({ type: 'content.saveVoiceHabit' });
      const projects = await listLiveFactRows(tx, { types: ['content.studioProject'], purpose: 'teaching' });
      expect(projects).toHaveLength(2);
      expect(await listLiveFactRows(tx, { types: ['content.voiceHabit'], purpose: 'storage' })).toHaveLength(1);
      expect(await listLiveFactRows(tx, { types: ['content.voiceHabit'], purpose: 'teaching' })).toEqual([]);
      expect((await tx.query("SELECT label FROM effects WHERE label IN ('studio-project','voice-habit')")).rows).toEqual([]);
    });
    await mutateFactAccess(db, second, { purpose: ['storage'], bumpEpoch: true });
    expect(await read()).toMatchObject({ projects: [{ id: first }], habits: [] });
    expect((await api('POST', '/api/commands/' + other.undo_token + '/undo', {})).status).toBe(409);
    await eraseOriginal(db, host.scope, {
      actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-essay')), root: first, expectedRev: 6,
    }, async () => ({ ids: [first], commandTypes: ['content.editStudioProject'], hasObject: false }), async () => {});
    expect(await read()).toEqual({ projects: [], habits: [] });
    await host.snapshot(async tx => {
      expect(await readFactRevHistory(tx, { factIds: [first] })).toEqual([]);
      expect(await readRecordedCommand(tx, commandId(created.undo_token))).toBeUndefined();
    });
    expect((await api('POST', path, { id: first, op: 'create', ...args })).status).toBeGreaterThanOrEqual(400);
  });
}, 30_000);

it.runIf(testDatabaseUrl)('MAN-442 skips zero-change draft revisions while preserving lock & auth', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    await using server = await startStudioHttp(db, { routePacks: [createStudioCritiqueRoutePack({ db })] });
    const api = studioJsonApi<{
      unchanged?: boolean; undo_token?: string;
      project: { rev: number; drafts: { version: number; body: string; annotations: unknown[] }[] };
    }>(server.origin);
    const id = factId(stableId('man442-proj'));
    await api('POST', path, { id, op: 'create', title: '代码排版', kind: 'code', goal: '保留缩进' });
    await api('POST', path, { id, op: 'lock_spine', thesis: '主干', structureNodes: ['输入', '输出'], expectedRev: 1 });
    const v0 = 'def f():\n  return 1';
    const d0 = await api('POST', path, { id, op: 'draft', body: v0, expectedRev: 2 });
    expect(d0.status).toBe(201);
    const critique = {
      layer: 'macro', annotations: [{
        id: 'a1', layer: 'macro', quote: 'return 1', observation: '清晰', promptQuestion: '边界呢？',
      }],
    };
    const crit = await api('POST', path, { id, op: 'critique', ...critique, expectedRev: 3 });
    expect(crit.status).toBe(201);

    // Identical body (new requestId & concurrent) -> 200 unchanged, no new rev, no undo_token, keeps annotations.
    const [r1, r2] = await Promise.all([
      api('POST', path, { id, op: 'draft', body: v0, expectedRev: 4, requestId: 'noop-1' }),
      api('POST', path, { id, op: 'draft', body: v0, expectedRev: 4, requestId: 'noop-2' }),
    ]);
    for (const res of [r1, r2]) {
      expect(res.status).toBe(200);
      expect(res.body.unchanged).toBe(true);
      expect(res.body.undo_token).toBeUndefined();
      expect(res.body.project.rev).toBe(4);
      expect(res.body.project.drafts).toHaveLength(1);
      expect(res.body.project.drafts[0]!.annotations).toEqual(critique.annotations);
    }

    // Indentation, line-order swap, and restoring earlier draft are all valid changes.
    const indent = await api('POST', path, { id, op: 'draft', body: 'def f():\n    return 1', expectedRev: 4 });
    expect(indent.status).toBe(201);
    expect(indent.body.project.drafts).toHaveLength(2);
    const swapped = await api('POST', path, { id, op: 'draft', body: '    return 1\ndef f():', expectedRev: 5 });
    expect(swapped.status).toBe(201);
    expect(swapped.body.project.drafts).toHaveLength(3);
    const restoreReq = { id, op: 'draft', body: v0, expectedRev: 6, requestId: 'restore-v0' };
    const restored = await api('POST', path, restoreReq);
    expect(restored.status).toBe(201);
    expect(restored.body.project.drafts).toHaveLength(4);
    expect((await api('POST', path, restoreReq)).body).toEqual(restored.body);

    // Stale expectedRev must still 409 even when body matches current draft; revoked teaching purpose must reject.
    expect((await api('POST', path, { id, op: 'draft', body: v0, expectedRev: 4 })).status).toBe(409);
    await mutateFactAccess(db, id, { purpose: ['storage'] });
    expect((await api('POST', path, { id, op: 'draft', body: v0, expectedRev: 7 })).status).toBeGreaterThanOrEqual(400);
  });
}, 30_000);

it.runIf(testDatabaseUrl)('MAN-496 & MAN-497 open-question archive conflicts & requestId idempotency', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    await using server = await startStudioHttp(db, { routePacks: [createStudioCritiqueRoutePack({ db })] });
    const api = studioJsonApi<{
      commandId?: string; wrote?: { id: string; rev: number }[]; code?: string; error?: string;
      questions?: { id: string; rev: number; status: string; question: string }[];
    }>(server.origin);

    // MAN-497: concurrent + delayed replay with same requestId -> single active row & single command.
    const saveBody = {
      action: 'add', question: '紫藤花期为何不同', notes: '光照积温', purpose: 'curiosity', requestId: 'q-req-1',
    };
    const [s1, s2] = await Promise.all([api('POST', openQPath, saveBody), api('POST', openQPath, saveBody)]);
    const s3 = await api('POST', openQPath, saveBody);
    expect(s1.status).toBe(201);
    expect(s2.body).toEqual(s1.body);
    expect(s3.body).toEqual(s1.body);
    const q1Id = factId(s1.body.wrote![0]!.id);
    // Same requestId with different payload -> 409 duplicate_request_conflict.
    const mismatch = await api('POST', openQPath, { ...saveBody, question: '换一个问题' });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('duplicate_request_conflict');
    // Same requestId reused across actions (add -> update / archive) -> 409 duplicate_request_conflict.
    for (const cross of [
      { action: 'update', id: q1Id, expectedRev: 1, question: '跨动作改写', requestId: 'q-req-1' },
      { action: 'archive', id: q1Id, expectedRev: 1, requestId: 'q-req-1' },
    ]) {
      const crossRes = await api('POST', openQPath, cross);
      expect(crossRes.status).toBe(409);
      expect(crossRes.body.code).toBe('duplicate_request_conflict');
    }
    // Explicit new requestId with identical text -> allowed as second distinct active question.
    const dupText = await api('POST', openQPath, { ...saveBody, requestId: 'q-req-2' });
    expect(dupText.status).toBe(201);
    const q2Id = factId(dupText.body.wrote![0]!.id);
    expect(q2Id).not.toBe(q1Id);
    await host.snapshot(async tx => {
      const rows = await listLiveFactRows(tx, { types: ['learner.openQuestion'], purpose: 'curiosity' });
      expect(rows.map(r => r.id).sort()).toEqual([q1Id, q2Id].sort());
    });

    // MAN-496: concurrent & sequential archive -> one 201, others 409 open_question_already_archived.
    const [a1, a2] = await Promise.all([
      api('POST', openQPath, { action: 'archive', id: q1Id, expectedRev: 1 }),
      api('POST', openQPath, { action: 'archive', id: q1Id, expectedRev: 1 }),
    ]);
    expect([a1.status, a2.status].sort()).toEqual([201, 409]);
    const conflictRes = a1.status === 409 ? a1 : a2;
    expect(conflictRes.body.code).toBe('open_question_already_archived');
    const seqStale = await api('POST', openQPath, { action: 'archive', id: q1Id, expectedRev: 1 });
    expect(seqStale.status).toBe(409);
    expect(seqStale.body.code).toBe('open_question_already_archived');
    // Replaying archived add requestId must not resurrect it.
    const resurrect = await api('POST', openQPath, saveBody);
    expect(resurrect.status).toBe(409);
    expect(resurrect.body.code).toBe('open_question_already_archived');
    await host.snapshot(async tx => {
      const revs = await readFactRevHistory(tx, { factIds: [q1Id] });
      expect(revs.map(r => r.rev)).toEqual([1, 2]);
      expect((revs[1]!.data as { status: string }).status).toBe('archived');
    });

    // Active question updated by another tab -> stale archive returns 409 revision_conflict without leaking text.
    const secretText = '绝不外泄的新题干';
    expect((await api('POST', openQPath, {
      action: 'update', id: q2Id, expectedRev: 1, question: secretText,
    })).status).toBe(201);
    const activeConflict = await api('POST', openQPath, { action: 'archive', id: q2Id, expectedRev: 1 });
    expect(activeConflict.status).toBe(409);
    expect(activeConflict.body.code).toBe('revision_conflict');
    expect(JSON.stringify(activeConflict.body)).not.toContain(secretText);

    // Unavailable boundaries: missing, wrong type, wrong purpose, erased -> 404 open_question_unavailable.
    const projId = factId(stableId('man496-proj'));
    await api('POST', path, { id: projId, op: 'create', title: '私密作品', goal: '隔离测试' });
    await mutateFactAccess(db, projId, { purpose: ['curiosity', 'teaching'] });
    const q3 = await api('POST', openQPath, {
      action: 'add', question: '待撤权问题', purpose: 'curiosity', requestId: 'q-req-3',
    });
    const q3Id = factId(q3.body.wrote![0]!.id);
    await mutateFactAccess(db, q3Id, { purpose: ['storage'] });
    await eraseOriginal(db, host.scope, {
      actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-q2')), root: q2Id, expectedRev: 2,
    }, async () => ({ ids: [q2Id], commandTypes: ['learner.manageOpenQuestion'], hasObject: false }), async () => {});

    for (const badId of [factId(stableId('missing-q')), projId, q3Id, q2Id]) {
      const res = await api('POST', openQPath, { action: 'archive', id: badId, expectedRev: 1 });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('open_question_unavailable');
      expect(JSON.stringify(res.body)).not.toMatch(/私密作品|待撤权问题|绝不外泄/);
    }
    // Adversarial add with explicit ULID: non-openQuestion, revoked & erased converge to 404 (no oracle).
    for (const badId of [projId, q3Id, q2Id]) {
      const addRes = await api('POST', openQPath, {
        action: 'add', id: badId, question: '探测存在性', purpose: 'curiosity',
      });
      expect(addRes.status).toBe(404);
      expect(addRes.body.code).toBe('open_question_unavailable');
      const wildRes = await api('POST', '/api/curiosity/wilderness', {
        id: badId, topic: '探测存在性', excerpt: '摘录',
      });
      expect(wildRes.status).toBe(404);
      expect(wildRes.body.code).toBe('open_question_unavailable');
    }
    // Authorized readable openQuestion (active & archived) with explicit id returns stable 409 conflict.
    const q4 = await api('POST', openQPath, {
      action: 'add', question: '可读问题', purpose: 'curiosity', requestId: 'q-req-4',
    });
    const q4Id = factId(q4.body.wrote![0]!.id);
    const activeCollision = await api('POST', openQPath, {
      action: 'add', id: q4Id, question: '重复标识', purpose: 'curiosity',
    });
    expect(activeCollision.status).toBe(409);
    expect(activeCollision.body.code).toBe('already_exists');
    const archivedCollision = await api('POST', openQPath, {
      action: 'add', id: q1Id, question: '归档标识', purpose: 'curiosity',
    });
    expect(archivedCollision.status).toBe(409);
    expect(archivedCollision.body.code).toBe('open_question_already_archived');
    // Replaying erased add requestId must not resurrect it (410 burned tombstone).
    expect((await api('POST', openQPath, { ...saveBody, requestId: 'q-req-2' })).status).toBe(410);
    // Cross-learner isolation: another learner cannot observe or collide with studioLearner's facts.
    const otherLearner = learnerId(stableId('other-learner-man497'));
    await db.tx({ learner: otherLearner }, async tx => {
      await tx.query('INSERT INTO learners(id) VALUES($1) ON CONFLICT DO NOTHING', [otherLearner]);
      expect(await listLiveFactRows(tx, { types: ['learner.openQuestion'], purpose: 'curiosity' })).toEqual([]);
    });
  });
}, 30_000);

it.runIf(testDatabaseUrl)('MAN-440 & MAN-441 studio kinds, reader lens, auth gate & re-critique', async () => {
  await withLearnerDatabase(studioLearner, async db => {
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
      const isLens = raw.includes('reader_lens');
      const content = isLens
        ? JSON.stringify({ readerLensNote: '模型追问：输入为空数组时模块如何保证边界？' })
        : JSON.stringify({
            layer: 'macro',
            annotations: [{
              id: 'llm-m1', quote: 'return items', observation: '入口职责清晰。',
              promptQuestion: '边界输入是否已显式约束？',
            }],
          });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        model: 'fixture-model',
        choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      }));
    });
    try {
      await using server = await startStudioHttp(db, {});
      const api = studioJsonApi<{
        project: {
          id: string; rev: number; kind: string; brief: { goal: string; audience: string };
          activeLens: string | null;
          drafts: { version: number; critiqueSource?: string; annotations: { id: string }[] }[];
        };
        projects: { id: string; kind: string; brief: { goal: string } }[];
        skillSource?: string; degraded?: boolean; degradedCode?: string; degradedReason?: string;
        readerLensNote?: string; readerLensDraftVersion?: number; readerLens?: string;
      }>(server.origin);

      // MAN-441: all 4 kinds persist kind/goal/audience, same title essay & code stay distinct.
      const kinds = [
        { id: factId(stableId('m441-e')), title: '快速排序', kind: 'essay', goal: '阐明分治思想' },
        { id: factId(stableId('m441-c')), title: '快速排序', kind: 'code', goal: '厘清边界与复杂度' },
        { id: factId(stableId('m441-r')), title: '实验报告', kind: 'research', goal: '验证对照变量' },
        { id: factId(stableId('m441-p')), title: '脚手架', kind: 'project', goal: '交付可用命令' },
      ] as const;
      for (const item of kinds) {
        const res = await api('POST', path, { op: 'create', ...item, audience: '评审者' });
        expect(res.status).toBe(201);
        expect(res.body.project).toMatchObject({ kind: item.kind, brief: { goal: item.goal, audience: '评审者' } });
      }
      const listed = (await api('GET', path)).body.projects;
      expect(listed.map(p => [p.kind, p.brief.goal]).sort())
        .toEqual(kinds.map(k => [k.kind, k.goal]).sort());

      const codeId = kinds[1].id;
      // MAN-440: no-draft lens switch does not fabricate note or call provider.
      const noDraftLens = await api('POST', path, {
        id: codeId, op: 'lens', lens: 'future_maintainer', expectedRev: 1,
      });
      expect(noDraftLens.status).toBe(201);
      expect(noDraftLens.body.readerLensNote).toBeUndefined();
      expect(providerCalls).toBe(0);

      await api('POST', path, {
        id: codeId, op: 'lock_spine', thesis: '原地分区排序', structureNodes: ['基准选择', '空数组边界'],
        expectedRev: 2,
      });
      await api('POST', path, {
        id: codeId, op: 'draft', body: 'function sort(items) {\n  return items;\n}', expectedRev: 3,
      });

      // Unconfigured provider -> not_configured, zero sends.
      config.writeSettings({ version: 2, activeProviderId: '', providers: [], mcpServers: [] });
      const uncfgLens = await api('POST', path, { id: codeId, op: 'lens', lens: 'layperson', expectedRev: 4 });
      expect(uncfgLens.body).toMatchObject({
        skillSource: 'fallback', degraded: true, degradedCode: 'not_configured',
        readerLensDraftVersion: 0, readerLens: 'layperson',
      });
      expect(uncfgLens.body.readerLensNote).toBeTruthy();
      expect(providerCalls).toBe(0);

      // Configured but unauthorized -> not_authorized, zero sends, access file untouched.
      const settings = mockProviderSettings({ baseUrl: `${mockProvider.origin}/v1`, model: 'fixture-model' });
      config.writeSettings(settings);
      config.writeAccess({ version: 1, routes: {} });
      const accessBefore = readFileSync(join(config.directory, 'access.json'), 'utf8');
      const unauthCrit = await api('POST', path, {
        id: codeId, op: 'critique', layer: 'macro', expectedRev: 5, critiqueSource: 'llm',
      });
      expect(unauthCrit.body).toMatchObject({
        skillSource: 'fallback', degraded: true, degradedCode: 'not_authorized',
      });
      expect(unauthCrit.body.project.drafts).toHaveLength(1);
      expect(unauthCrit.body.project.drafts[0]!.critiqueSource).toBe('fallback');
      expect(providerCalls).toBe(0);
      expect(readFileSync(join(config.directory, 'access.json'), 'utf8')).toBe(accessBefore);

      // Authorized + runtime failure -> temporarily_unavailable, no raw provider error leaked.
      const route = settings.providers[0]!;
      config.writeAccess({
        version: 1,
        routes: {
          [route.id]: {
            enabled: true, baseUrl: route.baseUrl, protocol: route.protocol,
            credentialRevision: route.credentialRevision, revision: 'man440-grant',
          },
        },
      });
      const failLens = await api('POST', path, { id: codeId, op: 'lens', lens: 'reviewer', expectedRev: 6 });
      expect(failLens.body).toMatchObject({
        skillSource: 'fallback', degraded: true, degradedCode: 'temporarily_unavailable',
      });
      expect(JSON.stringify(failLens.body)).not.toContain(leakedSecret);
      expect(providerCalls).toBe(1);

      // Model recovers -> explicit re-evaluate updates same draft without creating duplicate draft version.
      mode = 'ok';
      const okLens = await api('POST', path, { id: codeId, op: 'lens', lens: 'reviewer', expectedRev: 7 });
      expect(okLens.body).toMatchObject({
        skillSource: 'llm', degraded: false, readerLensDraftVersion: 0, readerLens: 'reviewer',
        readerLensNote: '模型追问：输入为空数组时模块如何保证边界？',
      });
      const okCrit = await api('POST', path, { id: codeId, op: 'critique', layer: 'macro', expectedRev: 8 });
      expect(okCrit.body).toMatchObject({ skillSource: 'llm', degraded: false });
      expect(okCrit.body.project.drafts).toHaveLength(1);
      expect(okCrit.body.project.drafts[0]!.critiqueSource).toBe('llm');
      expect(okCrit.body.project.drafts[0]!.annotations.length).toBeLessThanOrEqual(3);
    } finally {
      await mockProvider.close();
      config.close();
    }
  });
}, 30_000);
