import { parseMultipartFile, parseVocabImport, readVocabStaging, scheduleVocabStagingSweep, stageVocabStaging, type AnkiParseResult } from '@mangekyo/executor-document-extraction/anki';
import { commandId, factId, isFactNotFound, type CommandHooks, type Db, type DbTransaction, type Json, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { eraseOriginal } from '../../kernel/src/lifecycle.ts';
import { workerStorage } from '../../kernel/src/schema.ts';
import { readFrozenQuestionText, readSubmittedFeedback } from '@mangekyo/module-activity/facts/workbook-study-source';
import { importVocabDeckCommand, updateVocabDeckCommand, vocabDeck, vocabDeckType } from '@mangekyo/module-content/facts/vocab-deck';
import { memorizeCard, memorizeDay, memorizeLimit, memorizeMarkReceipt, memorizeUlid, memorizeWriteError, prepareCompletePlan, prepareMarkPlan, prepareVocabEncounterPlan, prepareWithdrawPlan } from '../../modules/learner/memorize-host-prepare.ts';
import { readMemorizeOverview, readMemorizeQueue, readMemorizeSessionRows } from '../../modules/learner/memorize-read.ts';
import { eraseVocabDeckPlan } from '../../modules/learner/memorize-erasure.ts';
import { vocabScheduleId } from '../../modules/learner/memorize-schedule.ts';
import { composeMemorizeSession } from '../../modules/plan/vocab-deck-practice.ts';
import { markStudyText, withdrawStudyMark, type StudyReaders } from '../../modules/learner/study-mark.ts';
import { todaySettings } from '../../modules/activity/today-values.ts';
import { clientRequest } from '../../modules/capture/request.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { readJsonBody, sendJson, type StudioRouteKit } from './endpoint-kit.ts';
import { purpose, stableId, studioHost, studioModule } from './identity.ts';
import { readBody } from './intake.ts';
import { resolveIntakeDataDir } from '@mangekyo/executor-document-extraction/original';
import { openIntakeObjects } from './intake-objects.ts';
import { teachingErasure } from './teaching-erasure.ts';
import { RequestError } from './sessions.ts';
const fail = (status: number, message: string) => new RequestError(status, message);
const missing = (error: unknown) => { if (isFactNotFound(error)) return undefined; throw error; };
const asImportError = (error: unknown): never => {
  const typed = error as { status?: number; code?: string; message?: string };
  if (typed?.status === 400 || typed?.status === 413 || typed?.status === 422) throw fail(typed.status, typed.message ?? '导入文件无效。');
  if (typed?.code === 'missing' || typed?.code === 'conflict' || typed?.code === 'expired')
    throw fail(typed.code === 'conflict' ? 409 : typed.code === 'expired' ? 410 : 404, typed.message ?? '导入暂存无效。');
  throw error;
};
const mediaMeta = (value: unknown) => {
  const meta = value as { name?: unknown; mediaType?: unknown; size?: unknown; sha256?: unknown };
  if (typeof meta?.name !== 'string' || typeof meta.mediaType !== 'string' || typeof meta.size !== 'number' || typeof meta.sha256 !== 'string') throw fail(409, '原件的存储归属或内容不匹配。');
  return { name: meta.name, mediaType: meta.mediaType, size: meta.size, sha256: meta.sha256 };
};
export function openMemorize(db: Db, hooks: CommandHooks = createStudioCommandHooks()) {
  const host = studioHost(db), modules = async () => [await studioModule('learner'), await studioModule('content')];
  const stagingRoot = resolveIntakeDataDir() + '/vocab-staging';
  scheduleVocabStagingSweep(stagingRoot);
  const owner = async () => `studio:${await workerStorage(db)}`;
  const vocabObjects = openIntakeObjects(db, { maximumPages: 512, decode: mediaMeta });
  const answerOf = (tx: ReadTransaction) => (attemptId: string, questionId: string) => readSubmittedFeedback(host.read(tx, 'storage'), attemptId, questionId);
  const questionSource = (tx: ReadTransaction) => readFrozenQuestionText.bind(undefined, tx, host.read(tx, 'storage'), host.read(tx, purpose));
  const readers = (tx: ReadTransaction): StudyReaders => ({ material: host.read(tx, purpose), question: { fact: host.read(tx, 'storage').fact, questionSource: questionSource(tx) } });
  const run = async (tx: DbTransaction, plan: { type: string; id: string; input: unknown }, requestId: string, watermark?: string) =>
    host.boundHandler(await modules(), hooks, tx, { bindCommandRead: (inner, _request, base) => ({ ...base, questionSource: questionSource(inner) }) })({ purpose: plan.type === markStudyText || plan.type === withdrawStudyMark || plan.type.startsWith('content.') ? 'storage' : purpose, type: plan.type, id: commandId(stableId(plan.type, plan.id, requestId)), input: plan.input as Json, ...(watermark === undefined ? {} : { deletionWatermark: watermark }) }).catch(error => memorizeWriteError(error, fail));
  const mark = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const plan = prepareMarkPlan(input, fail);
    return memorizeMarkReceipt(await run(tx, plan, plan.requestId, watermark), host.read(tx, 'storage'), plan.id);
  });
  const unmark = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(tx => { const plan = prepareWithdrawPlan(input, fail); return run(tx, plan, plan.requestId, watermark); });
  const complete = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const plan = await prepareCompletePlan(tx, readers(tx), host.read(tx, purpose), answerOf(tx), input, fail);
    if (plan) await run(tx, plan, plan.requestId, watermark);
    return { completed: true };
  });
  const card = (id: string) => host.snapshot(tx => memorizeCard(tx, readers(tx), answerOf(tx), id, fail));
  const dayOf = (params: URLSearchParams) => memorizeDay(todaySettings, params, fail);
  const overview = (params: URLSearchParams) => host.snapshot(tx => readMemorizeOverview(tx, readers(tx), host.read(tx, purpose), answerOf(tx), dayOf(params), memorizeLimit(params.get('limit'), 8, fail), host.read(tx, 'storage')));
  const queue = (params: URLSearchParams) => host.snapshot(tx => readMemorizeQueue(tx, readers(tx), host.read(tx, purpose), answerOf(tx), dayOf(params), params.get('deck'), memorizeLimit(params.get('size'), 20, fail)));
  const session = (params: URLSearchParams) => host.snapshot(async tx => {
    const day = dayOf(params);
    const found = await readMemorizeSessionRows(tx, readers(tx), host.read(tx, 'storage'), answerOf(tx), { deckId: params.get('deck') });
    if (!found) throw fail(404, '这本词书不存在或已删除。');
    return { cards: composeMemorizeSession(found.rows, found.schedules, day, memorizeLimit(params.get('size'), 8, fail)), day, source: found.source };
  });
  const encounter = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const plan = prepareVocabEncounterPlan(input, fail);
    if (!(await host.read(tx, purpose).fact(plan.id, { mode: 'following' }).catch(missing))) await run(tx, plan, plan.requestId, watermark);
    const value = (await host.read(tx, purpose).fact(vocabScheduleId(plan.input.key), { mode: 'following' }).catch(missing))?.value as { level?: number; dueDay?: string } | undefined;
    return { key: plan.input.key, level: value?.level ?? 0, dueDay: value?.dueDay ?? plan.input.day };
  });
  const previewImport = async (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
    const file = parseMultipartFile(await readBody(req, 50 * 1024 * 1024 + 256 * 1024), String(req.headers['content-type'] ?? ''));
    let parsed: AnkiParseResult;
    try { parsed = parseVocabImport(file.filename, file.bytes); } catch (error) { asImportError(error); throw error; }
    sendJson(res, 200, {
      previewToken: await stageVocabStaging(stagingRoot, parsed, await owner()), deckName: parsed.deckName, lang: parsed.lang, warnings: parsed.warnings, mapping: parsed.mapping ?? {},
      counts: { total: parsed.stats.total, merged: parsed.stats.merged, skipped: parsed.stats.skipped, kept: parsed.entries.length },
      sample: parsed.entries.slice(0, 3).map(entry => ({ head: entry.head, gloss: entry.gloss, ...(entry.example === undefined ? {} : { example: entry.example }),
        hasAudio: entry.mediaKeys.some(key => parsed.media.some(media => media.key === key && media.kind === 'audio')), ...(entry.phonetic === undefined ? {} : { phonetic: entry.phonetic }) })),
    });
  };
  const commitImport = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const requestKey = clientRequest(input.requestId);
    if (typeof input.previewToken !== 'string') throw fail(400, '导入令牌无效。');
    const staged = await readVocabStaging(stagingRoot, input.previewToken, await owner()).catch(error => asImportError(error));
    const deckId = stableId('vocab-deck', requestKey);
    const sorted = [...staged.media].sort((a, b) => a.key.localeCompare(b.key));
    const media = sorted.map((item, index) => ({ key: item.key, kind: item.kind, sha256: item.sha256, size: item.size, mediaType: item.mediaType, page: index + 1 }));
    const commandInput = { deckId, lang: staged.result.lang, entries: staged.result.entries, media, enabled: input.enabled !== false,
      title: typeof input.title === 'string' && input.title.trim() ? input.title.trim() : staged.result.deckName };
    const writeFacts = async () => {
      if (await host.read(tx, 'storage').fact(factId(deckId), { mode: 'following' }).catch(missing)) return;
      await run(tx, { type: importVocabDeckCommand, id: deckId, input: commandInput }, requestKey, watermark);
    };
    if (!sorted.length) await writeFacts();
    else await vocabObjects.withOriginals(deckId, sorted.map(item => ({ bytes: item.bytes, original: { name: item.key, mediaType: item.mediaType, size: item.size, sha256: item.sha256 } })), async (_paths, install) => { await writeFacts(); await install(); });
    return { deckId, title: commandInput.title, entryCount: staged.result.entries.length, mediaCount: sorted.length, merged: staged.result.stats.merged, skipped: staged.result.stats.skipped };
  });
  const updateDeck = (deckId: string, input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const receipt = await run(tx, { type: updateVocabDeckCommand, id: deckId, input: { deckId, expectedRev: input.expectedRev, ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...(input.title === undefined ? {} : { title: input.title }) } }, clientRequest(input.requestId), watermark);
    const ref = receipt.wrote[0];
    const fact = ref ? undefined : await host.read(tx, 'storage').fact(factId(deckId), { mode: 'following' }).catch(missing);
    return { id: deckId, rev: ref?.rev ?? fact?.ref.rev ?? 0, ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...(typeof input.title === 'string' ? { title: input.title } : {}) };
  });
  const eraseDeck = (deckId: string, input: Record<string, unknown>) => {
    const rev = input.expectedRev;
    if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1 || input.confirmed !== true) throw fail(400, '删除确认无效。');
    return eraseOriginal(db, host.scope, { actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-vocab-deck', clientRequest(input.requestId))), root: factId(deckId), expectedRev: rev },
      tx => eraseVocabDeckPlan(tx, deckId), () => vocabObjects.erase(deckId), teachingErasure);
  };
  const readMedia = async (deckId: string, mediaKey: string, res: import('node:http').ServerResponse) => {
    const manifest = await host.snapshot(async tx => {
      const fact = await host.read(tx, 'storage').fact(factId(deckId), { mode: 'following' }).catch(missing);
      return fact?.type === vocabDeckType ? vocabDeck(fact.value).mediaManifest.find(media => media.key === mediaKey) : undefined;
    });
    if (!manifest) throw fail(404, '这份媒体不存在或已删除。');
    const bytes = await vocabObjects.readPage(deckId, manifest.page, { sha256: manifest.sha256, size: manifest.size }).catch(() => { throw fail(404, '这份媒体不存在或已删除。'); });
    res.writeHead(200, { 'Content-Type': manifest.mediaType, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600', 'Content-Length': bytes.length }).end(bytes);
  };
  return { mark, unmark, complete, overview, queue, card, session, encounter, previewImport, commitImport, updateDeck, eraseDeck, readMedia, routes(kit: StudioRouteKit) {
    kit.get('/api/memorize/overview', (_p, url) => overview(new URLSearchParams(url.search)));
    kit.get('/api/memorize/queue', (_p, url) => queue(new URLSearchParams(url.search)));
    kit.get('/api/memorize/card', (_p, url) => card(memorizeUlid(new URLSearchParams(url.search).get('id'), fail, '标词记录无效。')));
    kit.get('/api/memorize/session', (_p, url) => session(new URLSearchParams(url.search)));
    kit.offline('/api/memorize/marks', (input, wm) => mark(input, wm), 201);
    kit.offline('/api/memorize/marks/withdraw', (input, wm) => unmark(input, wm));
    kit.offline('/api/memorize/complete', (input, wm) => complete(input, wm));
    kit.offline('/api/memorize/encounter', (input, wm) => encounter(input, wm));
    kit.offline('/api/memorize/import/commit', (input, wm) => commitImport(input, wm), 201);
    kit.raw('POST', '/api/memorize/import/preview', (req, res) => previewImport(req, res));
    kit.raw('PATCH', '/api/memorize/decks/:ulid', async (req, res, [id]) => {
      const body = await readJsonBody(req);
      sendJson(res, 200, await updateDeck(id!, body, typeof body.deletionWatermark === 'string' ? body.deletionWatermark : undefined));
    });
    kit.raw('DELETE', '/api/memorize/decks/:ulid', async (req, res, [id]) => sendJson(res, 200, { erased: true, ...(await eraseDeck(id!, await readJsonBody(req))) }));
    kit.raw('GET', '/api/memorize/decks/:ulid/media/:seg', (_req, res, [id, key]) => readMedia(id!, decodeURIComponent(key!), res));
  } };
}
