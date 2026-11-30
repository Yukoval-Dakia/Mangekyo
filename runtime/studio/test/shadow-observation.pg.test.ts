import { createServer } from 'node:net';
import { expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { commandId, createCommandReadContext, factId, type CommandReceipt } from '../../../kernel/src/index.ts';
import { runEffect } from '../../../kernel/src/work/index.ts';
import { openShadowObservationHost } from '../../../modules/activity/shadow-observation-host.ts';
import { saveShadowObservationCommand } from '../../../modules/activity/shadow-observation.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { serve } from '../http.ts';
import { purpose, stableId, studioHost, studioLearner } from '../identity.ts';
import { mountArtifact } from '../presentation-store.ts';
import { RequestError } from '../sessions.ts';
import { loadStudioTestModule } from './modules.ts';

const assetId = 'demo_river_sentence';
const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject).listen(0, '127.0.0.1', () => {
    const addr = probe.address();
    probe.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
  });
});
type Api = (method: string, path: string, payload?: unknown) => Promise<{ status: number; body: any; bytes: Buffer; type: string }>;

it('shadow observation: 跟读观察固定到作品版本与示范音块，示范音字节只对该会话引用过的资产开放', async () => {
  const activity = await loadStudioTestModule('activity');
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db), session = stableId('shadow', 'session'), wav = Buffer.from('RIFF-shadow-demo-WAVE');
    await db.tx({ learner: studioLearner }, (tx: any) => tx.withLearnerWrite(async (tick: any) => {
      await tx.insert('facts', { learner_id: studioLearner, purpose: ['teaching'], id: session, type: 'activity.studyTurn', current_rev: 1, created_tick: tick, changed_tick: tick });
      await tx.insert('fact_revs', { learner_id: studioLearner, purpose: ['teaching'], sticky: false, fact_id: session, rev: 1, kind: 'value', author: 'learner', command_id: session, tick,
        data: JSON.stringify({ caseId: 'companion', model: 'm', baseUrl: 'http://x', sessionId: session, parentId: null, answer: 'x' }) });
    }));
    const view = { version: 1, id: 'shadow-view', revision: 'r1', title: '跟读', fallback: 'The river is cold.',
      sections: [{ id: 's1', title: '示范', layout: 'stack', nodes: [{ kind: 'asset', id: 'n-audio', label: 'The river is cold.', assetId, media: 'audio' }] }] };
    const mounted = await mountArtifact(db, session, 1, { view }, (async () => ({ version: 1, learner: studioLearner, purpose, gatherTick: '1', inputs: [] })) as never);
    expect(mounted).toMatchObject({ state: 'done' });
    const mountId = (mounted as { mountId: string }).mountId;
    const mountRev = await db.snapshot({ learner: studioLearner }, async tx =>
      (await createCommandReadContext(tx, purpose).fact(factId(mountId), { mode: 'following' })).ref.rev);
    // 示范音字节由生成方写入效果账本；这里用真实 runEffect 落一条回执。
    await runEffect(db, { learner: studioLearner, ownerKind: 'session', ownerId: session, stepKey: assetId, label: 'artifact-audio', input: { assetId } },
      async () => ({ mediaType: 'audio/wav', data: wav.toString('base64') }));

    const shadowLoop = openShadowObservationHost({ purpose, snapshot: run => host.snapshot(run), fail: (status, message) => new RequestError(status, message),
      command: input => host.boundHandler([activity], createStudioCommandHooks())({ purpose, ...input }) });
    const port = await freePort();
    const server = serve(db, {} as never, {} as never, {} as never, { shadowLoop } as never, port);
    await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
    const api: Api = async (method, path, payload) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, payload === undefined ? { method }
        : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      const bytes = Buffer.from(await res.arrayBuffer());
      return { status: res.status, bytes, type: res.headers.get('content-type') ?? '', body: res.headers.get('content-type')?.includes('json') ? JSON.parse(bytes.toString('utf8')) : null };
    };
    const save = (requestId: string, nodeId: string, note: string, mount = mountId) =>
      api('POST', '/api/activities/shadow-observations', { requestId, mountId: mount, nodeId, note });
    try {
      const audio = await api('GET', `/api/artifacts/assets/${assetId}?session=${session}`);
      expect(audio).toMatchObject({ status: 200, type: 'audio/wav' });
      expect(audio.bytes.equals(wav)).toBe(true);
      expect((await api('GET', `/api/artifacts/assets/${assetId}?session=${stableId('shadow', 'other')}`)).status).toBe(404);
      expect((await api('GET', `/api/artifacts/assets/Not-An-Id?session=${session}`)).status).toBe(400);
      expect((await api('GET', `/api/artifacts/assets/${assetId}`)).status).toBe(400);

      const first = await save('shadow-save-1', 'n-audio', '重音落在第二个音节');
      expect(first).toMatchObject({ status: 201, body: { observation: { mountId, mountRev, nodeId: 'n-audio', assetId, sentence: 'The river is cold.', note: '重音落在第二个音节', rev: 1 } } });
      const second = await save('shadow-save-2', 'n-audio', '句尾不要拖');
      expect(second.body.observation).toMatchObject({ rev: 2, note: '句尾不要拖' });
      expect((await save('shadow-save-missing', 'n-missing', 'x')).status).toBe(400);
      expect((await api('GET', `/api/activities/shadow-observations?mountId=${mountId}`)).body).toEqual([expect.objectContaining({ id: first.body.observation.id, rev: 2, note: '句尾不要拖' })]);

      // 同伴只能提议，不能替本人写下观察。
      const proposal = await host.boundHandler([activity], createStudioCommandHooks())({ actor: 'companion', purpose, type: saveShadowObservationCommand,
        id: commandId(stableId('shadow', 'companion')), input: { mountId, nodeId: 'n-audio', note: '同伴替写' } }) as CommandReceipt;
      expect(proposal.state).toBe('proposed');
      expect((await api('GET', `/api/activities/shadow-observations?mountId=${mountId}`)).body).toHaveLength(1);

      // 挂载用途收窄后，示范音与观察读取都被拒绝，保存也失败。
      await db.query('UPDATE facts SET purpose=$3 WHERE learner_id=$1 AND id=$2', [studioLearner, mountId, ['storage']]);
      expect((await save('shadow-save-denied', 'n-audio', 'x')).status).toBe(403);
      expect((await api('GET', `/api/artifacts/assets/${assetId}?session=${session}`)).status).toBe(404);
      expect((await api('GET', `/api/activities/shadow-observations?mountId=${mountId}`)).body).toEqual([]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, { postgres: Boolean(testDatabaseUrl) });
}, 60_000);
