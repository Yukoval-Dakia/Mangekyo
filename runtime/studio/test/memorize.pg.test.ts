import { createServer } from 'node:net';
import { expect, it } from 'vitest';
import { testDatabaseUrl, withLearnerDatabase } from '../../../kernel/test/learner-database.ts';
import { commandId, createCommandReadContext } from '../../../kernel/src/index.ts';
import { factId } from '../../../kernel/src/index.ts';
import { stableId, studioLearner } from '../identity.ts';
import { openLibrary } from '../library.ts';
import { studioHost } from '../identity.ts';
import { createStudioCommandHooks } from '../command-hooks.ts';
import { eraseOriginal } from '../../../kernel/src/lifecycle.ts';
import { openMemorize } from '../memorize.ts';
import { readDeckCards } from '../../../modules/learner/memorize-read.ts';
import { openWorkbook } from '../workbook.ts';
import { loadStudioTestModule } from './modules.ts';

const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const addr = probe.address();
    probe.close(() => resolve(typeof addr === 'object' && addr ? addr.port : 0));
  });
});

it('memorize: 同词两题合一项各回原题，水位≥1 三种写全成功，撤权零泄漏', async () => {
  const activity = await loadStudioTestModule('activity'), capture = await loadStudioTestModule('capture');
  const content = await loadStudioTestModule('content'), plan = await loadStudioTestModule('plan'), learner = await loadStudioTestModule('learner');
  await withLearnerDatabase(studioLearner, async db => {
    const memorize = openMemorize(db), workbook = openWorkbook(db, activity, { onResearchFactsChanged: async () => {} }), library = openLibrary(db, capture, content, plan, learner);
    const api = async (method: string, path: string, payload?: unknown): Promise<{ status: number; body: any }> => {
      try {
        const q = (payload ?? {}) as Record<string, unknown>;
        if (path === '/api/memorize/marks') return { status: 201, body: await memorize.mark(q, q.deletionWatermark as string) };
        if (path === '/api/memorize/marks/withdraw') return { status: 200, body: await memorize.unmark(q, q.deletionWatermark as string) };
        if (path === '/api/memorize/complete') return { status: 200, body: await memorize.complete(q, q.deletionWatermark as string) };
        if (path === '/api/memorize/overview') return { status: 200, body: await memorize.overview(new URLSearchParams()) };
        if (path.startsWith('/api/memorize/card?id=')) { try { return { status: 200, body: await memorize.card(path.slice('/api/memorize/card?id='.length)) }; } catch { return { status: 404, body: null }; } }
        return { status: 200, body: await memorize.queue(new URLSearchParams(path.split('?')[1])) };
      } catch (error) { return { status: 500, body: { error: String(error) } }; }
    };
    const grant = (id: string, enabled: boolean, rev: number) => studioHost(db).boundHandler([activity, content], createStudioCommandHooks(), undefined,
      { crossModuleWrites: { 'activity.setWorkspaceTeaching': { set_purpose: ['activity.textMaterial'] } } })({ purpose: 'storage', type: 'activity.setWorkspaceTeaching', id: commandId(stableId('memorize-grant', id, String(rev), String(enabled))), input: { id, expectedRev: rev, enabled } });
    const watermark = async () => (await db.snapshot({ learner: studioLearner }, tx => tx.query<{ generation: string }>('SELECT COALESCE(max(generation),0)::text AS generation FROM erasure_requests WHERE learner_id=$1', [studioLearner]))).rows[0]!.generation;
    const mark = async (paperId: string, questionId: string, attemptId: string, head: string, start: number, end: number) =>
      api('POST', '/api/memorize/marks', { requestId: `mark-${paperId}-${questionId}-${head}`, kind: 'question', paperId, paperRev: 1, questionId, attemptId, language: 'en', region: 'stem', head, start, end, deletionWatermark: await watermark() });
    try {
      // 真实两道题、两次提交：同一词各标一处，个人复习只合 1 项，各自回到原作答。
      const paper = await workbook.save({ requestId: 'memorize-paper-1', title: '湿地阅读', questions: [{ id: 'q1', kind: 'exact', prompt: 'mitigate the flood risk', answers: ['reduce'] }, { id: 'q2', kind: 'exact', prompt: 'mitigate drought damage', answers: ['lessen'] }] });
      const first = (await workbook.submit(paper.id, { requestId: 'memorize-attempt-1', answers: { q1: 'reduce', q2: 'worsen' } })).attempts[0]!;
      const second = (await workbook.submit(paper.id, { requestId: 'memorize-attempt-2', answers: { q1: 'increase', q2: 'lessen' } })).attempts.find(a => a.id !== first.id)!;
      const firstMark = await mark(paper.id, 'q1', second.id, 'mitigate', 0, 8);
      expect(firstMark, JSON.stringify(firstMark)).toMatchObject({ status: 201 });
      expect((await mark(paper.id, 'q2', first.id, 'mitigate', 0, 8)).status).toBe(201);
      const before = (await api('GET', '/api/memorize/overview')).body;
      expect(before.personal).toHaveLength(1);
      expect(before.personal[0].occurrences.map((o: any) => o.questionId).sort()).toEqual(['q1', 'q2']);
      const [q1, q2] = [before.personal[0].occurrences.find((o: any) => o.questionId === 'q1'), before.personal[0].occurrences.find((o: any) => o.questionId === 'q2')];
      expect(q1.answer.text).toBe('increase');
      expect(q2.answer.text).toBe('worsen');
      expect((await api('GET', `/api/memorize/card?id=${q1.id}`)).body.sentence).toBe('mitigate the flood risk');
      expect((await api('GET', `/api/memorize/card?id=${q2.id}`)).body.sentence).toBe('mitigate drought damage');
      // 永久删除任意材料使水位 ≥1 后，三种受保护写全返回 200/201 而非 409。
      const material = await library.capture({ requestId: 'memorize-material-erase', title: '可删', text: 'A heron waits.' }, await watermark());
      await eraseOriginal(db, { learner: studioLearner }, { actor: 'learner', confirmed: true, requestId: commandId(stableId('memorize-erase', material.id)), root: factId(material.id), expectedRev: 1 }, async () => ({ ids: [factId(material.id)], commandTypes: [] }), async () => {});
      expect(BigInt(await watermark())).toBeGreaterThanOrEqual(1n);
      expect((await mark(paper.id, 'q1', second.id, 'mitigate', 0, 8)).status).toBe(201);
      expect((await api('POST', '/api/memorize/marks/withdraw', { requestId: 'memorize-withdraw-1', id: q2.id, deletionWatermark: await watermark() })).status).toBe(200);
      expect((await api('POST', '/api/memorize/complete', { requestId: 'personal-complete-1', kind: 'personal', id: q1.id, day: new Date().toISOString().slice(0, 10), deletionWatermark: await watermark() })).status).toBe(200);
      // 刷新不重复：当日已回看的项（同词多处合并为 1 项）从队列消失；长期标记仍在，单条仍可回看。
      expect((await api('GET', '/api/memorize/overview')).body.personal.map((entry: { key: string }) => entry.key)).not.toContain('mitigate');
      expect((await api('GET', `/api/memorize/card?id=${q1.id}`)).status).toBe(200);
      // 次日仍卡住可再安排。
      const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
      const nextDay = await db.snapshot({ learner: studioLearner }, tx => readDeckCards(tx, { material: createCommandReadContext(tx, 'teaching'), question: createCommandReadContext(tx, 'storage') }, createCommandReadContext(tx, 'teaching'), async () => undefined, async () => undefined, tomorrow));
      expect(nextDay.map(card => card.key)).toContain('mitigate');
      // D06：阅读材料改为仅保存后，storage 仍可读但 teaching 被撤回；背诵列表与回看必须零原句/零标题。
      const reading = await library.capture({ requestId: 'memorize-reading', title: '湿地原文', text: 'Herons wade in the shallow water.' }, await watermark());
      await grant(reading.id, true, 1);
      const readingMark = await api('POST', '/api/memorize/marks', { requestId: 'mark-reading', kind: 'material', materialId: reading.id, materialRev: 2, language: 'en', region: 'passage', head: 'Herons', start: 0, end: 6, deletionWatermark: await watermark() });
      expect(readingMark.status).toBe(201);
      expect(JSON.stringify((await api('GET', '/api/memorize/overview')).body)).toContain('Herons');
      await grant(reading.id, false, 2);
      const afterRevoke = await api('GET', '/api/memorize/overview');
      expect(JSON.stringify(afterRevoke.body)).not.toContain('Herons');
      expect(JSON.stringify(afterRevoke.body)).not.toContain('湿地原文');
      expect((await api('GET', `/api/memorize/card?id=${readingMark.body.id}`)).status).toBe(404);
      // D06 写入侧：仅保存材料即使经 storage 用途（命令 requiredPurpose）也必须拒绝标入复习；重新授权后恢复。
      const refused = await api('POST', '/api/memorize/marks', { requestId: 'mark-reading-refused', kind: 'material', materialId: reading.id, materialRev: 2, language: 'en', region: 'passage', head: 'wade', start: 7, end: 11, deletionWatermark: await watermark() });
      expect(refused.status).not.toBe(201);
      expect(String(refused.body.error)).toContain('无法标记');
      expect(JSON.stringify((await api('GET', '/api/memorize/overview')).body)).not.toContain('Herons');
      await grant(reading.id, true, 3);
      expect((await api('POST', '/api/memorize/marks', { requestId: 'mark-reading-again', kind: 'material', materialId: reading.id, materialRev: 2, language: 'en', region: 'passage', head: 'wade', start: 7, end: 11, deletionWatermark: await watermark() })).status).toBe(201);
      // 词书队列不需要任何历史即可打开并推进。
      const deck = (await api('GET', '/api/memorize/queue?deck=english-ngsl-12-core-100')).body.deck;
      expect(deck.cards[0].sentence).toBe('The river runs through the old town.');
      expect((await api('POST', '/api/memorize/complete', { requestId: 'catalog-complete-1', kind: 'catalog', id: 'english-ngsl-12-core-100', entryId: 'the', day: new Date().toISOString().slice(0, 10), deletionWatermark: await watermark() })).status).toBe(200);
    } finally { /* no server */ }
  }, { postgres: Boolean(testDatabaseUrl) });
}, 60_000);
