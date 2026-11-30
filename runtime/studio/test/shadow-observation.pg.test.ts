import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { commandId, factId, type CommandReceipt } from '../../../kernel/src/index.ts';
import { eraseOriginal } from '../../../kernel/src/lifecycle.ts';
import { runEffect } from '../../../kernel/src/work/index.ts';
import { shadowObservationFactId, shadowObservationType } from '../../../modules/activity/shadow-observation.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { serve } from '../http.ts';
import { purpose, slotType, stableId, studioHost, studioLearner } from '../identity.ts';
import { openLibrary } from '../library.ts';
import { mountArtifact, turnArtifacts } from '../presentation-store.ts';
import { openShadowAudio } from '../presentation-store.ts';
import { teachingErasure } from '../teaching-erasure.ts';
import { loadStudioTestModule } from './modules.ts';

const assetId = 'demo_river_sentence';
const sentence = 'The river is cold.';
const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject).listen(0, '127.0.0.1', () => {
    const addr = probe.address();
    probe.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
  });
});
type Api = (method: string, path: string, payload?: unknown) => Promise<{ status: number; body: any; bytes: Buffer; type: string }>;

it('shadow observation: 观察不落明文、与作品读取共用挂载依据，撤权失败关闭，擦除零残留', async () => {
  const activity = await loadStudioTestModule('activity'), capture = await loadStudioTestModule('capture');
  const content = await loadStudioTestModule('content'), plan = await loadStudioTestModule('plan');
  // 带附件的教学回合需要显式确认的模型账户；用隔离的设置文件提供最小 provider。
  const accountRevision = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const settingsDir = mkdtempSync(join(tmpdir(), 'shadow-settings-'));
  const priorSettingsFile = process.env.MANGEKYO_SETTINGS_FILE;
  process.env.MANGEKYO_SETTINGS_FILE = join(settingsDir, 'provider.json');
  writeFileSync(process.env.MANGEKYO_SETTINGS_FILE, JSON.stringify({ version: 2, providers: [
    { id: 'default', label: '测试', baseUrl: 'http://127.0.0.1:3425/v1', protocol: 'openai', model: 'm', reasoningEffort: 'low', apiKey: 'k', credentialRevision: accountRevision },
  ], activeProviderId: 'default', mcpServers: [], allowSearch: false }));
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db), hooks = createStudioCommandHooks();
    const port = await freePort();
    const shadowLoop = openShadowAudio(db, [activity], hooks);
    const server = serve(db, {} as never, openLibrary(db, capture, content, plan), {} as never, { routePacks: [shadowLoop.routes] } as never, port);
    await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
    const api: Api = async (method, path, payload) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, payload === undefined ? { method }
        : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      const bytes = Buffer.from(await res.arrayBuffer());
      return { status: res.status, bytes, type: res.headers.get('content-type') ?? '', body: res.headers.get('content-type')?.includes('json') ? JSON.parse(bytes.toString('utf8')) : null };
    };
    try {
      // 真实交入一份材料，作为回合挂载的上游学习依据。
      const captured = await api('POST', '/api/materials', { requestId: 'shadow-material', title: '河边短文', text: sentence });
      expect(captured.status).toBe(201);
      const materialId = captured.body.id as string;

      // 会话回合事实（附材料见证摘要）与槽位状态。
      const session = stableId('shadow', 'session'), wav = Buffer.from('RIFF-shadow-demo-WAVE');
      const material = await db.snapshot({ learner: studioLearner }, tx => tx.query<{ rev: number; epoch: string }>(
        'SELECT f.current_rev AS rev, f.access_epoch::text AS epoch FROM facts f WHERE f.learner_id=$1 AND f.id=$2', [studioLearner, materialId]).then(r => r.rows[0]!));
      const witnesses = [{ ref: { id: materialId, rev: material.rev }, accessEpoch: material.epoch }];
      const attachmentBasis = createHash('sha256').update(JSON.stringify(witnesses)).digest('hex');
      const manifest = { version: 1, learner: studioLearner, purpose, gatherTick: '1', inputs: [] };
      await db.tx({ learner: studioLearner }, (tx: any) => tx.withLearnerWrite(async (tick: any) => {
        await tx.insert('facts', { learner_id: studioLearner, purpose: ['teaching'], id: session, type: 'activity.studyTurn', current_rev: 1, created_tick: tick, changed_tick: tick });
        await tx.insert('fact_revs', { learner_id: studioLearner, purpose: ['teaching'], sticky: false, fact_id: session, rev: 1, kind: 'value', author: 'learner', command_id: session, tick,
          data: JSON.stringify({ caseId: 'companion', model: 'm', baseUrl: 'http://127.0.0.1:3425/v1', sessionId: session, parentId: null, answer: 'x',
            providerId: 'default', accountRevision, accountConfirmation: 1,
            attachment: { id: materialId, title: '河边短文', text: sentence, mode: 'prepare' }, attachmentBasis }) });
        await tx.query(`INSERT INTO slot_state(learner_id,slot_type,slot_key,scope_keys) VALUES ($1,$2,$3,'{}')`, [studioLearner, slotType, session]);
      }));
      const view = { version: 1, id: 'shadow-view', revision: 'r1', title: '跟读', fallback: sentence,
        sections: [{ id: 's1', title: '示范', layout: 'stack', nodes: [{ kind: 'asset', id: 'n-audio', label: sentence, assetId, media: 'audio' }] }] };
      const mounted = await mountArtifact(db, session, 1, { view }, (async () => manifest) as never);
      expect(mounted).toMatchObject({ state: 'done' });
      const mountId = (mounted as { mountId: string }).mountId;
      await runEffect(db, { learner: studioLearner, ownerKind: 'session', ownerId: session, stepKey: assetId, label: 'artifact-audio', input: { assetId } },
        async () => ({ mediaType: 'audio/wav', data: wav.toString('base64') }));
      const save = (requestId: string, nodeId: string, note: string, extra?: Record<string, unknown>) =>
        api('POST', '/api/activities/shadow-observations', { requestId, mountId, nodeId, note, ...extra });

      // 示范音字节开放、观察可保存；事实与命令只引用挂载与音频块，没有原句明文。
      const audio = await api('GET', `/api/artifacts/assets/${assetId}?session=${session}`);
      expect(audio).toMatchObject({ status: 200, type: 'audio/wav' });
      expect(audio.bytes.equals(wav)).toBe(true);
      expect((await api('GET', `/api/artifacts/assets/${assetId}?session=${stableId('shadow', 'other')}`)).status).toBe(404);
      expect((await api('GET', `/api/artifacts/assets/Not-An-Id?session=${session}`)).status).toBe(400);
      const first = await save('shadow-save-1', 'n-audio', '重音落在第二个音节');
      expect(first).toMatchObject({ status: 201, body: { observation: { mountId, mountRev: 1, nodeId: 'n-audio', assetId, sentence, note: '重音落在第二个音节', rev: 1 } } });
      expect((await save('shadow-save-2', 'n-audio', '句尾不要拖')).body.observation).toMatchObject({ rev: 2, note: '句尾不要拖' });
      expect((await save('shadow-save-missing', 'n-missing', 'x')).status).toBe(400);
      expect((await save('shadow-save-extra', 'n-audio', 'x', { sentence })).status).toBe(400);
      expect((await api('GET', `/api/activities/shadow-observations?mountId=${mountId}`)).body)
        .toEqual([expect.objectContaining({ rev: 2, note: '句尾不要拖', sentence })]);
      const persisted = await db.query('SELECT data::text AS d FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 UNION ALL SELECT input::text FROM commands WHERE learner_id=$1 AND type=$3',
        [studioLearner, shadowObservationFactId(mountId, 'n-audio'), 'activity.saveShadowObservation']);
      expect(JSON.stringify(persisted.rows)).not.toContain(sentence);
      expect(JSON.stringify(persisted.rows)).not.toContain('assetId');

      // 同伴只能提议，不能替本人写下观察。
      const proposal = await host.boundHandler([activity], hooks)({ actor: 'companion', purpose, type: 'activity.saveShadowObservation',
        id: commandId(stableId('shadow', 'companion')), input: { mountId, nodeId: 'n-audio', note: '同伴替写' } }) as CommandReceipt;
      expect(proposal.state).toBe('proposed');

      // 效果回执失败或字节无效时降级：资产不授予、作品投影退回文字节点。
      const invalidAsset = 'demo_invalid_audio';
      await runEffect(db, { learner: studioLearner, ownerKind: 'session', ownerId: session, stepKey: invalidAsset, label: 'artifact-audio', input: { assetId: invalidAsset } },
        async () => ({ mediaType: 'audio/wav', data: 'not base64!' }));
      const invalidView = { ...view, id: 'shadow-view-2',
        sections: [{ id: 's1', title: '示范', layout: 'stack', nodes: [{ kind: 'asset', id: 'n-invalid', label: 'bad take', assetId: invalidAsset, media: 'audio' }] }] };
      const secondMount = await mountArtifact(db, session, 2, { view: invalidView }, (async () => manifest) as never);
      expect((await api('GET', `/api/artifacts/assets/${invalidAsset}?session=${session}`)).status).toBe(404);
      const secondId = (secondMount as { mountId: string }).mountId;
      const read = await db.snapshot({ learner: studioLearner }, tx => turnArtifacts(tx, session, session, (async () => undefined) as never));
      const invalidNode = read.snapshots.find(s => s.mountId === secondId)?.view.sections[0]?.nodes[0] as { kind: string; text?: string } | undefined;
      expect(invalidNode).toMatchObject({ kind: 'text', text: expect.stringContaining('媒体尚未授权') });

      // 上游材料撤权（用途收窄）后：标准作品读取与跟读三入口走同一闸门失败关闭。
      expect(read.snapshots.map(s => s.mountId)).toContain(mountId);
      await db.query('UPDATE facts SET purpose=$3 WHERE learner_id=$1 AND id=$2', [studioLearner, materialId, ['capture']]);
      const revoked = await db.snapshot({ learner: studioLearner }, tx => turnArtifacts(tx, session, session, (async () => undefined) as never));
      expect(revoked.snapshots.map(s => s.mountId)).not.toContain(mountId);
      expect((await api('GET', `/api/artifacts/assets/${assetId}?session=${session}`)).status).toBe(404);
      expect((await api('GET', `/api/activities/shadow-observations?mountId=${mountId}`)).body).toEqual([]);
      expect((await save('shadow-save-denied', 'n-audio', 'x')).status).toBe(403);

      // 恢复用途后依据重新通过。
      await db.query('UPDATE facts SET purpose=$3 WHERE learner_id=$1 AND id=$2', [studioLearner, materialId, ['storage']]);
      expect((await api('GET', `/api/artifacts/assets/${assetId}?session=${session}`)).status).toBe(200);

      // 永久删除来源：挂载、观察事实、修订与保存命令全部纳入擦除闭包，数据库零残留。
      await eraseOriginal(db, { learner: studioLearner }, { actor: 'learner', confirmed: true, requestId: commandId(stableId('shadow', 'erase')), root: factId(materialId), expectedRev: material.rev },
        async () => ({ ids: [factId(materialId)], commandTypes: [] }), async () => {}, teachingErasure);
      const residue = await db.query<{ n: number }>(
        `SELECT (SELECT count(*)::int FROM facts WHERE learner_id=$1 AND id=ANY($2::text[]))
          + (SELECT count(*)::int FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2::text[]))
          + (SELECT count(*)::int FROM commands WHERE learner_id=$1 AND input::text LIKE $3) AS n`,
        [studioLearner, [mountId, shadowObservationFactId(mountId, 'n-audio'), materialId], `%${mountId}%`]);
      expect(residue.rows[0]!.n).toBe(0);
      expect((await api('GET', `/api/artifacts/assets/${assetId}?session=${session}`)).status).toBe(404);
      expect((await api('GET', `/api/activities/shadow-observations?mountId=${mountId}`)).body).toEqual([]);
      const observationCount = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM facts WHERE learner_id=$1 AND type=$2', [studioLearner, shadowObservationType]);
      expect(observationCount.rows[0]!.n).toBe(0);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, { postgres: Boolean(testDatabaseUrl) });
  if (priorSettingsFile === undefined) delete process.env.MANGEKYO_SETTINGS_FILE;
  else process.env.MANGEKYO_SETTINGS_FILE = priorSettingsFile;
  rmSync(settingsDir, { recursive: true, force: true });
}, 60_000);
