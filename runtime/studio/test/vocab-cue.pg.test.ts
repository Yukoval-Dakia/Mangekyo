import { createServer } from 'node:net';
import { expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { commandId, factId, revalidateManifest, parseManifest, type CommandReceipt } from '../../../kernel/src/index.ts';
import { vocabCueFactId, vocabCueSlotType, vocabCueType } from '../../../modules/learner/vocab-cue.ts';
import { gatherSnapshot } from '../../../kernel/src/derivations/gather.ts';
import { openVocabCueHost } from '../../../modules/learner/vocab-cue-host.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { serve } from '../http.ts';
import { purpose, stableId, studioHost, studioLearner } from '../identity.ts';
import { openLibrary } from '../library.ts';
import { loadStudioTestModule } from './modules.ts';
import { openIntake } from '../intake.ts';
import { intakeIdFor } from '../intake-lifecycle.ts';
import { RequestError } from '../sessions.ts';

const text = 'The river carries cold water past the old mill. Heron waits.';
const known = ['the', 'river', 'cold', 'water', 'old', 'mill'];
const offsetIn = (source: string, word: string) => {
  const at = source.toLowerCase().search(new RegExp(`\\b${word}\\b`, 'i'));
  if (at < 0) throw new Error('word not in text: ' + word);
  return at;
};
const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createServer();
  probe.once('error', reject).listen(0, '127.0.0.1', () => {
    const addr = probe.address();
    probe.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
  });
});
type Api = (method: string, path: string, payload?: unknown) => Promise<{ status: number; body: any }>;

it('vocab cue: 选读统计按材料版本生效，撤回与用途收窄后确定性重算', async () => {
  const activity = await loadStudioTestModule('activity'), capture = await loadStudioTestModule('capture');
  const content = await loadStudioTestModule('content'), plan = await loadStudioTestModule('plan'), learner = await loadStudioTestModule('learner');
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db), library = openLibrary(db, capture, content, plan, learner);
    const intake = openIntake(db, capture, content, createStudioCommandHooks());
    const port = await freePort();
    const server = serve(db, {} as never, library, {} as never, { intake } as never, port);
    await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
    const api: Api = async (method, path, payload) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, payload === undefined ? { method }
        : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const teaching = (id: string, enabled: boolean, expectedRev: number) => host.boundHandler([activity, content], createStudioCommandHooks(), undefined,
      { crossModuleWrites: { 'activity.setWorkspaceTeaching': { set_purpose: ['activity.textMaterial'] } } })({
      purpose: 'storage', type: 'activity.setWorkspaceTeaching', id: commandId(stableId('vocab-test', id, String(expectedRev), String(enabled))),
      input: { id, expectedRev, enabled },
    }) as Promise<CommandReceipt>;
    const slot = async () => (await db.query<{ current_id: string | null }>(
      'SELECT current_id FROM slot_state WHERE learner_id=$1 AND slot_type=$2', [studioLearner, vocabCueSlotType])).rows;
    const history = async () => (await db.query<{ id: string; lifecycle: string; manifest: unknown }>(
      'SELECT id, lifecycle, manifest FROM derivations WHERE learner_id=$1 AND slot_type=$2 ORDER BY effective_tick', [studioLearner, vocabCueSlotType])).rows;
    const effective = async () => (await history()).filter(row => row.lifecycle === 'effective');
    const cueCount = async () => (await db.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM facts WHERE learner_id=$1 AND type=$2', [studioLearner, vocabCueType])).rows[0]!.count;
    // 永久删除会推进删除水位；像浏览器一样每次带上当前水位。
    const watermark = async () => String((await (await fetch(`http://127.0.0.1:${port}/api/lifecycle`)).json() as { watermark: string | number }).watermark);
    const mark = async (id: string, rev: number, requestId: string, word: string, state: string, source = text) =>
      api('POST', `/api/materials/${id}/vocab-cue`, { requestId, deletionWatermark: await watermark(), word, state, materialRev: rev, ...(state === 'cleared' ? {} : { offset: offsetIn(source, word) }) });
    // 词形事实、命令载荷与推导值里都不得出现材料原句或标题的明文副本。
    // 材料自身的事实允许持有原文；词形事实、命令载荷与选读推导值里不得出现原句（或标题）的明文。
    const plaintextCopies = async (sentence: string, title: string | null) => (await db.query<{ table: string; id: string }>(
      `SELECT 'fact_revs' AS table, fact_id AS id FROM fact_revs WHERE learner_id=$1
         AND fact_id IN (SELECT id FROM facts WHERE learner_id=$1 AND type='learner.vocabCue')
         AND (data::text LIKE $2 OR ($3::text IS NOT NULL AND data::text LIKE $3))
       UNION ALL SELECT 'commands', id FROM commands WHERE learner_id=$1 AND type='learner.declareVocabCue'
         AND (input::text LIKE $2 OR ($3::text IS NOT NULL AND input::text LIKE $3))
       UNION ALL SELECT 'derivations', id FROM derivations WHERE learner_id=$1 AND slot_type=$4
         AND (value::text LIKE $2 OR ($3::text IS NOT NULL AND value::text LIKE $3))`,
      [studioLearner, `%${sentence}%`, title === null ? null : `%${title}%`, vocabCueSlotType])).rows;
    try {
      const captured = await api('POST', '/api/materials', { requestId: 'vocab-material-a', title: '河边', text });
      expect(captured.status).toBe(201);
      const a = captured.body.id as string;
      expect(await api('GET', `/api/materials/${a}/reading`)).toMatchObject({ status: 200, body: { title: '河边', text } });

      // 仅保存的材料不进入选读统计；标记也被拒绝。
      expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ status: 200, body: { kind: 'insufficient', reason: expect.stringContaining('仅保存') } });
      expect(await mark(a, 1, 'vocab-mark-denied', 'heron', 'stuck')).toMatchObject({ status: 403 });
      expect(await cueCount()).toBe(0);

      await teaching(a, true, 1);
      const empty = await api('GET', `/api/materials/${a}/vocab-cue`);
      expect(empty).toMatchObject({ status: 200, body: { kind: 'insufficient', reason: '这份材料里还没有你的词汇记录。', materialId: a, materialRev: 2 } });
      expect(await slot()).toHaveLength(1);
      expect(await effective()).toHaveLength(1);
      const rev = empty.body.materialRev as number;

      for (const [index, word] of known.entries()) {
        expect((await mark(a, rev, `vocab-known-${index}`, word, 'known')).status).toBe(201);
      }
      const stuck = await mark(a, rev, 'vocab-stuck-heron', 'heron', 'stuck');
      expect(stuck.body.reading).toMatchObject({ kind: 'evidence', materialRev: rev, uniqueWords: 10, summary: { known: 6, stuck: 1, unknown: 3 } });
      expect(stuck.body.cue).toMatchObject({ word: 'heron', state: 'stuck', rev: 1 });
      expect(stuck.body.reading.words.find((entry: { word: string }) => entry.word === 'heron')).toMatchObject({ sentence: 'Heron waits.', title: '河边', materialId: a });
      expect(await cueCount()).toBe(7);
      expect(await slot()).toHaveLength(1);
      const marked = parseManifest((await effective())[0]!.manifest);
      expect(marked.inputs).toEqual(expect.arrayContaining([
        { kind: 'fact', id: vocabCueFactId('heron'), rev: 1, accessEpoch: expect.any(String), mode: 'following' },
      ]));
      expect(marked.inputs.filter(input => input.kind === 'fact').length).toBeGreaterThanOrEqual(8);
      // 原句与标题只在读取视图里按偏移提取：事实、命令、推导值零明文。
      expect(stuck.body.reading.words.find((entry: { word: string }) => entry.word === 'heron')).toMatchObject({ sentence: 'Heron waits.', title: '河边', materialId: a });
      expect(await plaintextCopies('Heron waits.', '河边')).toEqual([]);
      expect(JSON.stringify((await db.query('SELECT data FROM fact_revs WHERE learner_id=$1 AND fact_id=$2', [studioLearner, vocabCueFactId('heron')])).rows)).not.toContain('Heron');

      // 再次读取直接返回当前有效的槽位值，不新增推导。
      const before = (await history()).length;
      expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ status: 200, body: { summary: { known: 6, stuck: 1, unknown: 3 } } });
      expect((await history()).length).toBe(before);

      // 撤回卡读声明：同一事实追加 cleared 修订，统计确定性更新为 6、0、4。
      const cleared = await mark(a, rev, 'vocab-clear-heron', 'heron', 'cleared');
      expect(cleared.body.reading.summary).toEqual({ known: 6, stuck: 0, unknown: 4 });
      expect(cleared.body.cue).toMatchObject({ state: 'cleared', rev: 2 });
      expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ status: 200, body: { summary: { known: 6, stuck: 0, unknown: 4 } } });
      expect(await effective()).toHaveLength(1);
      expect(parseManifest((await effective())[0]!.manifest).inputs).toEqual(expect.arrayContaining([
        { kind: 'fact', id: vocabCueFactId('heron'), rev: 2, accessEpoch: expect.any(String), mode: 'following' },
      ]));
      expect(await cueCount()).toBe(7);
      expect(await api('GET', `/api/materials/vocab-cues?ids=${a}`)).toMatchObject({ status: 200, body: { cues: { [a]: { summary: { known: 6, stuck: 0, unknown: 4 } } } } });

      // 材料用途收窄：内核传播把依赖它的推导置为 stale 并清空槽位，读取返回证据不足且不发布新值。
      await teaching(a, false, 2);
      expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ status: 200, body: { kind: 'insufficient', reason: expect.stringContaining('仅保存') } });
      expect(await effective()).toHaveLength(0);
      const narrowed = (await history()).at(-1)!;
      expect(narrowed.lifecycle).toBe('stale');
      expect((await slot())[0]!.current_id).toBeNull();
      expect((await db.snapshot({ learner: studioLearner }, tx => revalidateManifest(tx, parseManifest(narrowed.manifest)))).kind).toBe('invalid');
      expect((await api('GET', `/api/materials/vocab-cues?ids=${a}`)).body.cues).toEqual({});
      await teaching(a, true, 3);
      expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ status: 200, body: { materialRev: 4, summary: { known: 6, stuck: 0, unknown: 4 } } });

      // 另一份材料里再次卡读同一个词：原句来自那份材料；它的用途收窄后，这个词不再进入本材料的证据。
      const b = (await api('POST', '/api/materials', { requestId: 'vocab-material-b', title: '鹭', text: 'A heron stands by the river.' })).body.id as string;
      await teaching(b, true, 1);
      expect((await mark(b, 2, 'vocab-stuck-heron-b', 'heron', 'stuck', 'A heron stands by the river.')).body.reading.summary).toEqual({ known: 2, stuck: 1, unknown: 3 });
      expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ status: 200, body: { summary: { known: 6, stuck: 1, unknown: 3 },
        words: expect.arrayContaining([expect.objectContaining({ word: 'heron', sentence: 'A heron stands by the river.', materialId: b })]) } });
      await teaching(b, false, 2);
      expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ status: 200, body: { summary: { known: 6, stuck: 0, unknown: 4 },
        words: expect.not.arrayContaining([expect.objectContaining({ word: 'heron' })]) } });
      expect(await api('GET', `/api/materials/vocab-cues?ids=${a},${b}`)).toMatchObject({ body: { cues: { [a]: { summary: { known: 6, stuck: 0, unknown: 4 } } } } });
      expect(await cueCount()).toBe(7);

      // 永久删除（D06）：通过真实交入创建可擦除的材料，标词后删除，数据库里零原句残留。
      const form = new FormData();
      form.set('requestId', 'vocab-erasure-intake'); form.set('deletionWatermark', '0');
      form.set('file', new Blob([text], { type: 'text/plain' }), 'river.txt'); form.set('purposePreset', 'learning');
      const uploaded = await fetch(`http://127.0.0.1:${port}/api/intake`, { method: 'POST', body: form });
      expect(uploaded.status).toBe(201);
      const erased = (await uploaded.json() as { id: string }).id;
      const erasedRev = (await api('GET', `/api/materials/${erased}/vocab-cue`)).body.materialRev as number;
      expect(erasedRev).toBeGreaterThanOrEqual(1);
      expect((await mark(erased, erasedRev, 'vocab-stuck-erased', 'heron', 'stuck')).status).toBe(201);
      expect(await plaintextCopies('Heron waits.', null)).toEqual([]);
      const erase = await api('POST', `/api/materials/${erased}/erasure`, { confirmation: 'permanently-delete-original', expectedRev: erasedRev, requestId: 'vocab-erase-1' });
      expect(erase.status).toBe(200);
      // 材料与其交入记录已被删除；词形事实只剩词形与来源定位，命令与推导里没有原句。
      expect((await db.query('SELECT id FROM facts WHERE learner_id=$1 AND id = ANY($2::text[])', [studioLearner, [erased, intakeIdFor(factId(erased))]])).rows).toEqual([]);
      expect(await plaintextCopies('Heron waits.', null)).toEqual([]);
      expect((await db.query<{ data: { word: string; materialId: string; offset: number } }>('SELECT data FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 ORDER BY rev DESC LIMIT 1', [studioLearner, vocabCueFactId('heron')])).rows[0]!.data)
        .toMatchObject({ word: 'heron', materialId: erased, offset: offsetIn(text, 'heron') });
      expect((await api('GET', `/api/materials/${erased}/vocab-cue`)).status).toBe(404);

      // 并发撤权闸门：发布时材料已被收窄，旧证据不得返回，按最新权限给出安全结果。
      const beforeGate = (await effective()).length;
      // 直接经内核命令新增一条声明（不经宿主发布），让下一次读取必须重新收集并经过发布闸门。
      await host.boundHandler([learner], createStudioCommandHooks())({ purpose, type: 'learner.declareVocabCue', id: commandId(stableId('vocab-gate', 'waits')),
        input: { word: 'waits', state: 'known', materialId: a, materialRev: 4, offset: offsetIn(text, 'waits') } });
      let narrowedOnce = false;
      const gated = openVocabCueHost({ purpose, snapshot: run => host.snapshot(run), fail: (status, message) => new RequestError(status, message),
        lockedTx: run => host.lockedTx(async tx => {
          if (!narrowedOnce) { narrowedOnce = true; await db.query('UPDATE facts SET purpose=$3 WHERE learner_id=$1 AND id=$2', [studioLearner, a, ['storage']]); }
          return run(tx);
        }),
        gatherIn: (tx, run) => gatherSnapshot({ ...db, snapshot: (_, read) => read(tx) }, { learner: studioLearner, purpose }, run),
        command: input => host.boundHandler([learner], createStudioCommandHooks())({ purpose, ...input }) });
      const revoked = await gated.read(a);
      expect(revoked.kind).toBe('insufficient');
      expect(JSON.stringify(revoked)).not.toContain('Heron waits.');
      expect((await effective()).length).toBe(beforeGate);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, { postgres: Boolean(testDatabaseUrl) });
}, 60_000);
