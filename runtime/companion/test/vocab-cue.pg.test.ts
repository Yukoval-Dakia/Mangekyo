import { expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { commandId, factId, revalidateManifest, parseManifest, type CommandReceipt } from '../../../kernel/src/index.ts';
import { vocabCueFactId, vocabCueSlotType, vocabCueType } from '../../../modules/learner/vocab-cue.ts';
import { gatherSnapshot } from '../../../kernel/src/derivations/gather.ts';
import { openVocabCueHost } from '../../classroom-workbook/library.ts';
import { createStudioCommandHooks } from '../../host-core/command-hooks.ts';
import { purpose, stableId, studioHost, studioLearner } from '../../host-core/identity.ts';
import { openLibrary } from '../../classroom-workbook/library.ts';
import { loadStudioTestModules } from './modules.ts';
import { openIntake } from '../../host-core/intake.ts';
import { intakeIdFor } from '../../host-core/intake-lifecycle.ts';
import { openOrganizer } from '../../knowledge/organizer.ts';
import { RequestError } from '../sessions.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';

const text = 'The river carries cold water past the old mill. Heron waits.'; const known = ['the', 'river', 'cold', 'water', 'old', 'mill'];
const offsetIn = (source: string, word: string) => source.toLowerCase().search(new RegExp(`\\b${word}\\b`, 'i'));
it('vocab cue: 版本生效、未知字段拒绝、跨材料缓存失效、永久删除零残留', async () => {
  const [activity, capture, content, plan, learner] = await loadStudioTestModules('activity', 'capture', 'content', 'plan', 'learner');
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db), library = openLibrary(db, capture, content, plan, learner), intake = openIntake(db, capture, content, createStudioCommandHooks());
    let now = '2026-12-01T12:00:00Z';
    const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => now);
    const { origin, close } = await startStudioHttp(db, { intake, organizer }, { library });
    const api = studioJsonApi<any>(origin);
    const teaching = (id: string, enabled: boolean, rev: number) => { if (id === undefined || enabled === undefined || rev === undefined) throw new Error('TEACHING UNDEF ' + JSON.stringify({ id, enabled, rev })); return host.boundHandler([activity, content], createStudioCommandHooks(), undefined,
      { crossModuleWrites: { 'activity.setWorkspaceTeaching': { set_purpose: ['activity.textMaterial'] } } })({
      purpose: 'storage', type: 'activity.setWorkspaceTeaching', id: commandId(stableId('vocab', id, String(rev), String(enabled))), input: { id, expectedRev: rev, enabled },
    }) as Promise<CommandReceipt>; };
    const effective = () => db.query<{ manifest: unknown }>(`SELECT manifest FROM derivations WHERE learner_id=$1 AND slot_type=$2 AND lifecycle='effective'`, [studioLearner, vocabCueSlotType]);
    const cueCount = () => db.query<{ count: number }>('SELECT count(*)::int AS count FROM facts WHERE learner_id=$1 AND type=$2', [studioLearner, vocabCueType]);
    const watermark = async () => String((await (await fetch(`${origin}/api/lifecycle`)).json() as { watermark: string | number }).watermark);
    const mark = async (id: string, rev: number, requestId: string, word: string, state: string, source = text) => api('POST', `/api/materials/${id}/vocab-cue`, { requestId, deletionWatermark: await watermark(), word, state, materialRev: rev, ...(state === 'cleared' ? {} : { offset: offsetIn(source, word) }) });
    const today = async () => (await api('GET', '/api/today?timeZone=UTC&duration=3min')).body.items.map((item: any) => item.candidate.open).find((ref: any) => ref?.kind === 'vocab');
    const open = (ref: Record<string, string>) => api('GET', '/api/today/open?' + new URLSearchParams({ ...ref, timeZone: 'UTC' }));
    const complete = async (ref: unknown, day = now.slice(0, 10)) => api('POST', '/api/today/submit', { ...(ref as object), day, timeZone: 'UTC', deletionWatermark: await watermark() });
    const receipts = async () => (await db.query("SELECT data FROM fact_revs r JOIN facts f ON (f.learner_id,f.id)=(r.learner_id,r.fact_id) WHERE f.learner_id=$1 AND f.type='learner.vocabRehearsal'", [studioLearner])).rows;
    const plaintextCopies = async (sentence: string, title: string | null) => (await db.query<{ table: string; id: string }>(
      `SELECT 'fact_revs' AS table, fact_id AS id FROM fact_revs WHERE learner_id=$1 AND fact_id IN (SELECT id FROM facts WHERE learner_id=$1 AND type='learner.vocabCue') AND (data::text LIKE $2 OR ($3::text IS NOT NULL AND data::text LIKE $3))
       UNION ALL SELECT 'commands', id FROM commands WHERE learner_id=$1 AND type='learner.declareVocabCue' AND (input::text LIKE $2 OR ($3::text IS NOT NULL AND input::text LIKE $3))
       UNION ALL SELECT 'derivations', id FROM derivations WHERE learner_id=$1 AND slot_type=$4 AND (value::text LIKE $2 OR ($3::text IS NOT NULL AND value::text LIKE $3))`,
      [studioLearner, `%${sentence}%`, title === null ? null : `%${title}%`, vocabCueSlotType])).rows;
    try {
      const a = (await api('POST', '/api/materials', { requestId: 'vocab-material-a', title: '河边', text })).body.id as string;
      expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ body: { kind: 'insufficient', reason: expect.stringContaining('仅保存') } });
      expect((await mark(a, 1, 'vocab-mark-denied', 'heron', 'stuck')).status).toBe(403);
      await teaching(a, true, 1);
      const rev = (await api('GET', `/api/materials/${a}/vocab-cue`)).body.materialRev as number;
      // 未知字段白名单：sentence/title 等未知字段直接 400，命令载荷不放原始 input。
      expect((await api('POST', `/api/materials/${a}/vocab-cue`, { requestId: 'vocab-bad-field', word: 'heron', state: 'stuck', materialId: a, materialRev: rev, offset: 0, sentence: 'x' })).status).toBe(400);
      for (const [index, word] of known.entries()) expect((await mark(a, rev, `vocab-known-${index}`, word, 'known')).status).toBe(201);
      const stuck = await mark(a, rev, 'vocab-stuck-heron', 'heron', 'stuck');
      expect(stuck.body.reading).toMatchObject({ kind: 'evidence', uniqueWords: 10, summary: { known: 6, stuck: 1, unknown: 3 } });
      expect(stuck.body.reading.words.find((entry: { word: string }) => entry.word === 'heron')).toMatchObject({ sentence: 'Heron waits.', title: '河边', materialId: a });
      expect((await cueCount()).rows[0]!.count).toBe(7);
      const marked = parseManifest((await effective()).rows[0]!.manifest);
      expect(marked.inputs).toEqual(expect.arrayContaining([{ kind: 'fact', id: vocabCueFactId(a, 'heron'), rev: 1, accessEpoch: expect.any(String), mode: 'pinned' }]));
      expect(marked.inputs.filter(input => input.kind === 'fact').length).toBeGreaterThanOrEqual(8);
      expect(await plaintextCopies('Heron waits.', '河边')).toEqual([]);
      expect(JSON.stringify((await db.query('SELECT data FROM fact_revs WHERE learner_id=$1 AND fact_id=$2', [studioLearner, vocabCueFactId(a, 'heron')])).rows)).not.toContain('Heron');
      const before = (await db.query('SELECT id FROM derivations WHERE learner_id=$1 AND slot_type=$2', [studioLearner, vocabCueSlotType])).rows.length;
      expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ body: { summary: { known: 6, stuck: 1, unknown: 3 } } });
      expect((await db.query('SELECT id FROM derivations WHERE learner_id=$1 AND slot_type=$2', [studioLearner, vocabCueSlotType])).rows.length).toBe(before);
      const firstReview = await today();
      expect({ view: await open(firstReview), saved: await receipts() })
        .toMatchObject({ view: { body: { sentence: 'Heron waits.', wordIndex: 0, materialId: a, materialRev: rev, completed: false } }, saved: [] });
      expect((await Promise.all([complete(firstReview), complete(firstReview)])).map(result => result.body)).toEqual([{ completed: true }, { completed: true }]);
      expect(await receipts()).toEqual([{ data: { cueId: firstReview.id, cueRev: firstReview.rev, materialId: a, day: '2026-12-01' } }]);
      expect({ candidate: await today(), view: await open(firstReview) }).toMatchObject({ candidate: undefined, view: { body: { completed: true } } });
      now = '2026-12-02T12:00:00Z';
      expect(await today()).toEqual(firstReview);
      // cueRev≥2 修复：rev≥3 的新修订当天完成出队；撤标再标升 rev 不误判已读，立即重返队列。
      expect((await mark(a, rev, 'vocab-clear-heron', 'heron', 'cleared')).body.reading.summary).toEqual({ known: 6, stuck: 0, unknown: 4 });
      expect((await mark(a, rev, 'vocab-restuck-heron', 'heron', 'stuck')).body.cue.rev).toBeGreaterThanOrEqual(3);
      const reactivated = await today(); expect([reactivated.rev, (await complete(reactivated, now.slice(0, 10))).status, (await today())?.rev]).toEqual([expect.any(Number), 200, undefined]);
      await mark(a, rev, 'vocab-clear-heron-again', 'heron', 'cleared'); await mark(a, rev, 'vocab-stuck-heron-again', 'heron', 'stuck');
      expect([(await today())?.rev !== reactivated.rev, (await open(firstReview)).status]).toEqual([true, 404]);
      await mark(a, rev, 'vocab-clear-heron-final', 'heron', 'cleared'); await teaching(a, false, 2);
      expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ body: { kind: 'insufficient' } });
      await teaching(a, true, 3); expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ body: { materialRev: 4, summary: { known: 6, stuck: 0, unknown: 4 } } });
      // P1-2 跨材料缓存失效：B 标词 → B 撤权 → 读 A 缓存 → B 恢复 → 读 A 立即包含 B。
      const b = (await api('POST', '/api/materials', { requestId: 'vocab-material-b', title: '鹭', text: 'A heron stands by the river.' })).body.id as string;
      await teaching(b, true, 1);
      expect((await mark(b, 2, 'vocab-stuck-heron-b', 'heron', 'stuck', 'A heron stands by the river.')).body.reading.summary).toEqual({ known: 2, stuck: 1, unknown: 3 });
      await teaching(b, false, 2);
      expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ body: { summary: { known: 6, stuck: 0, unknown: 4 }, words: expect.not.arrayContaining([expect.objectContaining({ word: 'heron' })]) } });
      await teaching(b, true, 3);
      expect(await api('GET', `/api/materials/${a}/vocab-cue`)).toMatchObject({ body: { summary: { known: 6, stuck: 1, unknown: 3 }, words: expect.arrayContaining([expect.objectContaining({ word: 'heron', materialId: b })]) } });
      // D06 永久删除：词汇事实、命令、推导值零原句残留。
      const form = new FormData(); form.set('requestId', 'vocab-erasure-intake'); form.set('deletionWatermark', '0');
      form.set('file', new Blob([text], { type: 'text/plain' }), 'river.txt'); form.set('purposePreset', 'learning');
      const erased = (await (await fetch(`${origin}/api/intake`, { method: 'POST', body: form })).json() as { id: string }).id;
      const erasedRev = (await api('GET', `/api/materials/${erased}/vocab-cue`)).body.materialRev as number;
      expect((await mark(erased, erasedRev, 'vocab-stuck-erased', 'heron', 'stuck')).status).toBe(201);
      const erasedReview = await today();
      expect(await complete(erasedReview)).toMatchObject({ body: { completed: true } });
      expect(await plaintextCopies('Heron waits.', null)).toEqual([]);
      expect((await api('POST', `/api/materials/${erased}/erasure`, { confirmation: 'permanently-delete-original', expectedRev: erasedRev, requestId: 'vocab-erase-1' })).status).toBe(200);
      expect((await db.query('SELECT id FROM facts WHERE learner_id=$1 AND id = ANY($2::text[])', [studioLearner, [erased, intakeIdFor(factId(erased))]])).rows).toEqual([]);
      expect(await plaintextCopies('Heron waits.', null)).toEqual([]);
      expect((await api('GET', `/api/materials/${erased}/vocab-cue`)).status).toBe(404);
      expect(await open(erasedReview)).toMatchObject({ status: 404 });
      expect(await receipts()).toHaveLength(2);
      // P0-1 水位≥1 不再 409；P1-2 同词改标新修订不撞已删墓碑。
      expect(BigInt(await watermark())).toBeGreaterThanOrEqual(1n);
      expect((await complete(erasedReview, now.slice(0, 10))).status).toBe(404);
      const second = (await api('POST', '/api/materials', { requestId: 'vocab-material-second', title: '第二份', text: 'A heron waits again.', deletionWatermark: await watermark() })).body.id as string; await teaching(second, true, 1);
      expect((await mark(second, 2, 'vocab-stuck-second', 'heron', 'stuck', 'A heron waits again.')).status).toBe(201);
      const secondReview = await today();
      expect(secondReview).toBeDefined();
      expect((await complete(secondReview)).status).toBe(200); expect(await receipts()).toHaveLength(3);
      // 并发撤权闸门：发布时材料已收窄，旧证据不返回。
      await host.boundHandler([learner], createStudioCommandHooks())({ purpose, type: 'learner.declareVocabCue', id: commandId(stableId('vocab-gate', 'waits')), input: { word: 'waits', state: 'known', materialId: a, materialRev: 4, offset: offsetIn(text, 'waits') } });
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
    } finally { await close(); }
  }, { postgres: Boolean(testDatabaseUrl) });
}, 60_000);
