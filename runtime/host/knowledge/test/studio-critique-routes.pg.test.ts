import { expect, it } from 'vitest';
import {
  commandId, eraseOriginal, factId, listLiveFactRows, readFactRevHistory, readRecordedCommand,
} from '@mangekyo/kernel/host-api';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { mutateFactAccess } from '../../companion/test/fixtures/studio-pg.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { propose_revision } from '../../core/propose-revision.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { createStudioCritiqueRoutePack } from '../studio-critique-routes.ts';

const path = '/api/studio-critique/projects';
const first = factId(stableId('essay-one'));
const second = factId(stableId('essay-two'));

it.runIf(testDatabaseUrl)('MAN-302 workshop uses commands, protects revisions, undoes and erases without effect payloads', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const server = await startStudioHttp(db, { routePacks: [createStudioCritiqueRoutePack({ db })] });
    try {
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
    } finally {
      await server.close();
    }
  });
}, 30_000);
