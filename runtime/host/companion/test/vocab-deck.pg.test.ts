import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { workerStorage } from '../../../../kernel/src/schema.ts';
import { parseVocabImport, stageVocabStaging } from '@mangekyo/executor-document-extraction/anki';
import { resolveIntakeDataDir } from '@mangekyo/executor-document-extraction/original';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openMemorize } from '../../classroom-workbook/memorize.ts';
import { vocabEncounterId, vocabEncounterType, vocabStudyKey } from '../../../../modules/learner/views/vocab-encounter.ts';

it('vocab-deck: 导入→概览含 rev→会话→encounter 升降→停用→删除级联→幂等重放', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const memorize = openMemorize(db);
    const watermark = async () => (await db.snapshot({ learner: studioLearner }, tx => tx.query<{ generation: string }>('SELECT COALESCE(max(generation),0)::text AS generation FROM erasure_requests WHERE learner_id=$1', [studioLearner]))).rows[0]!.generation;
    // 预览链路：executor 解析 + 暂存（multipart 边界解析由子任务 A 单测覆盖）。
    const parsed = parseVocabImport('sample.apkg', readFileSync(new URL('./fixtures/vocab-deck.apkg', import.meta.url)));
    expect(parsed.entries.length).toBeGreaterThanOrEqual(3);
    expect(parsed.media.length).toBeGreaterThanOrEqual(1);
    const owner = `studio:${await workerStorage(db)}`;
    const previewToken = await stageVocabStaging(resolveIntakeDataDir() + '/vocab-staging', parsed, owner);
    // commit：媒体入 store + 事实同事务。
    const commit = await memorize.commitImport({ requestId: 'wavee-import-1', previewToken, deletionWatermark: await watermark() }, await watermark());
    expect([commit.entryCount, commit.mediaCount, commit.deckId.length]).toEqual([parsed.entries.length, parsed.media.length, 26]);
    expect(existsSync(resolveIntakeDataDir() + `/vocab-staging/vocabstage-${previewToken}`)).toBe(false);
    const head = parsed.entries[0]!.head, lang = parsed.entries[0]!.lang;
    const audioKey = parsed.media.find(media => media.kind === 'audio')!.key;
    // overview.decks 含 rev/learned。
    const overview = await memorize.overview(new URLSearchParams());
    const deckRow = overview.decks.find((deck: { id: string }) => deck.id === commit.deckId);
    expect(deckRow).toMatchObject({ rev: 1, enabled: true, entryCount: parsed.entries.length, learned: 0, hasAudio: true });
    // 会话：deck 透传导入 id 或 personal；已移除的内置 catalog 返回 404。
    const day = overview.day;
    const own = await memorize.session(new URLSearchParams({ deck: commit.deckId }));
    expect(own.cards.length).toBeGreaterThanOrEqual(3);
    expect(own.cards.some((card: { head: string }) => card.head === head)).toBe(true);
    expect(own.cards.every((card: { mode: string }) => card.mode === 'recognize')).toBe(true);
    const first = own.cards.find((card: { head: string }) => card.head === head)!;
    expect((first.distractors ?? []).length).toBeLessThanOrEqual(3);
    expect(first.distractors ?? []).not.toContain(first.head);
    await expect(memorize.session(new URLSearchParams({ deck: 'english-ngsl-12-core-100' }))).rejects.toMatchObject({ status: 404 });
    expect((await memorize.session(new URLSearchParams({ deck: 'personal' }))).source.label).toBe('个人生词本');
    expect((await memorize.session(new URLSearchParams({ plan: 'today' }))).cards.length).toBeGreaterThanOrEqual(3);
    // encounter：correct → L2；incorrect → L0（由不可变 vocabEncounter 投影）。
    const key = vocabStudyKey(lang, head);
    const correct = await memorize.encounter({ requestId: 'wavee-enc-correct', key: head, lang, day, signal: { outcome: 'correct', hintUsed: false, latencyMs: 900, taskMode: 'recognize', sourceOrigin: 'imported' }, deletionWatermark: await watermark() }, await watermark());
    expect([correct.key, correct.level]).toEqual([key, 2]);
    const learnedAfterCorrect = await memorize.overview(new URLSearchParams({ day }));
    expect(learnedAfterCorrect.decks.find((deck: { id: string }) => deck.id === commit.deckId)).toMatchObject({ learned: 1 });
    const relearned = await memorize.encounter({ requestId: 'wavee-enc-wrong', key: head, lang, day, signal: { outcome: 'incorrect', hintUsed: false, latencyMs: 4000, taskMode: 'cloze', sourceOrigin: 'imported' }, deletionWatermark: await watermark() }, await watermark());
    expect(relearned.level).toBe(0);
    // 幂等：同 requestId 重放 encounter 不重复追加（vocabEncounter 仍只有 2 条 fact/rev，0 条 vocabSchedule）。
    await memorize.encounter({ requestId: 'wavee-enc-wrong', key: head, lang, day, signal: { outcome: 'incorrect', hintUsed: false, latencyMs: 4000, taskMode: 'cloze', sourceOrigin: 'imported' }, deletionWatermark: await watermark() }, await watermark());
    const encounterRows = await db.query<{ n: number; s: number }>(
      `SELECT (SELECT count(*)::int FROM fact_revs WHERE learner_id=$1 AND fact_id=ANY($2::text[])) AS n,
        (SELECT count(*)::int FROM facts WHERE learner_id=$1 AND type='learner.vocabSchedule') AS s`,
      [studioLearner, [vocabEncounterId('wavee-enc-correct'), vocabEncounterId('wavee-enc-wrong')]]);
    expect([encounterRows.rows[0]!.n, encounterRows.rows[0]!.s]).toEqual([2, 0]);
    // media GET：witness 校验 + nosniff/private cache。
    const responses: { status?: number; headers?: Record<string, unknown>; bytes?: number } = {};
    const res = { writeHead(status: number, headers: Record<string, unknown>) { responses.status = status; responses.headers = headers; return this; }, end(bytes?: Buffer) { responses.bytes = bytes?.length ?? 0; return this; } };
    await memorize.readMedia(commit.deckId, audioKey, res);
    expect([responses.status, responses.headers?.['X-Content-Type-Options'], String(responses.headers?.['Cache-Control'])]).toEqual([200, 'nosniff', 'private, max-age=3600']);
    // PATCH 停用：rev 前进。
    const patched = await memorize.updateDeck(commit.deckId, { requestId: 'wavee-patch-1', expectedRev: deckRow!.rev, enabled: false, deletionWatermark: await watermark() }, await watermark());
    expect([patched.rev, patched.enabled]).toEqual([2, false]);
    expect((await memorize.overview(new URLSearchParams())).decks[0]).toMatchObject({ rev: 2, enabled: false });
    // 幂等重放 commit：同 requestId → 同 deckId、内容一致不写新事实。
    const replay = await memorize.commitImport({ requestId: 'wavee-import-1', previewToken, deletionWatermark: await watermark() }, await watermark());
    expect(existsSync(resolveIntakeDataDir() + `/vocab-staging/vocabstage-${previewToken}`)).toBe(false);
    expect([replay.deckId, replay.entryCount, (await memorize.overview(new URLSearchParams())).decks.length]).toEqual([commit.deckId, commit.entryCount, 1]);
    // 停用不是放弃：第二本停用词书里的共享词排程仍须保留。
    const sharedParsed = parseVocabImport('shared.tsv', Buffer.from(`${head}\tshared gloss\n`));
    const sharedToken = await stageVocabStaging(resolveIntakeDataDir() + '/vocab-staging', sharedParsed, owner);
    const shared = await memorize.commitImport({ requestId: 'wavee-shared-paused-import', previewToken: sharedToken, enabled: false }, await watermark());
    await memorize.encounter({ requestId: 'wavee-shared-reactivate', key: head, lang, day, signal: { outcome: 'correct', hintUsed: false, latencyMs: 900, taskMode: 'recognize', sourceOrigin: 'imported' }, deletionWatermark: await watermark() }, await watermark());
    const keptWhilePaused = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM facts WHERE learner_id=$1 AND type=$2', [studioLearner, vocabEncounterType]);
    expect(keptWhilePaused.rows[0]!.n).toBe(3);
    await memorize.eraseDeck(commit.deckId, { requestId: 'wavee-erase-1', expectedRev: patched.rev, confirmed: true });
    const keptByShared = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM facts WHERE learner_id=$1 AND type=$2', [studioLearner, vocabEncounterType]);
    expect(keptByShared.rows[0]!.n).toBe(3);
    await memorize.eraseDeck(shared.deckId, { requestId: 'wavee-shared-erase', expectedRev: 1, confirmed: true });
    const remaining = await db.query<{ a: number; b: number; c: number }>(`SELECT (SELECT count(*)::int FROM facts WHERE learner_id=$1 AND id=$2) AS a,
      (SELECT count(*)::int FROM facts WHERE learner_id=$1 AND id=$3) AS b, (SELECT count(*)::int FROM facts WHERE learner_id=$1 AND type=$4) AS c`,
      [studioLearner, commit.deckId, shared.deckId, vocabEncounterType]);
    expect(remaining.rows[0]).toMatchObject({ a: 0, b: 0, c: 0 });
    const res2 = { writeHead() { return this; }, end() { return this; } };
    await expect(memorize.readMedia(commit.deckId, audioKey, res2)).rejects.toMatchObject({ status: 404 });
    expect((await memorize.overview(new URLSearchParams())).decks).toHaveLength(0);
  }, { postgres: Boolean(testDatabaseUrl) });
}, 60_000);
