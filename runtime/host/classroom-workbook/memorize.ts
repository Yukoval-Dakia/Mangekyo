import type { IncomingMessage, ServerResponse } from 'node:http';
import * as anki from '@mangekyo/executor-document-extraction/anki';
import { resolveIntakeDataDir } from '@mangekyo/executor-document-extraction/original';
import { readFrozenQuestionText, readSubmittedFeedback } from '../../../modules/activity/workbook-study-source.ts';
import { importVocabDeckCommand, updateVocabDeckCommand, vocabDeck, vocabDeckType } from '@mangekyo/module-content/views/vocab-deck';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../../executors/python-deriver/host.ts';
import { commandId, factId, type CommandHooks, type Db, type DbTransaction, type Json, type ReadContext, type ReadTransaction } from '../../../kernel/src/host-api.ts';
import { eraseOriginal } from '../../../kernel/src/lifecycle.ts';
import { workerStorage } from '../../../kernel/src/schema.ts';
import { todaySettings } from '../../../modules/activity/today-values.ts';
import { readMistakeCrystals } from '../../../modules/companion/mistake-crystal-read.ts';
import { eraseVocabDeckPlan } from '../../../modules/learner/memorize-erasure.ts';
import * as memPrep from './memorize-host-prepare.ts';
import * as memRead from '../../../modules/learner/memorize-read.ts';
import type { CognitionOutput } from '../../../modules/learner/views/retention.ts';
import { markStudyText, withdrawStudyMark, type StudyReaders } from '../../../modules/learner/study-mark.ts';
import { projectFaultMicrocardDrips } from '../../../modules/plan/asymmetric-recipe.ts';
import { composeMemorizeSession } from '../../../modules/plan/vocab-deck-practice.ts';
import * as hc from '../core/index.ts';
import { isPositiveInt, optionalFact, readRevokedDripIds } from './shared.ts';

const fail = (status: number, message: string) => new hc.RequestError(status, message);
const asImportError = (error: unknown): never => {
  const failure = anki.vocabImportFailure(error);
  throw failure ? fail(failure.status, failure.message) : error;
};
let sharedMemorizePythonHost: PythonDeriverHost | undefined;

export function openMemorize(db: Db, hooks: CommandHooks = hc.createStudioCommandHooks(), pythonHost?: PythonDeriverHost) {
  const host = hc.studioHost(db);
  const modules = async () => [await hc.studioModule('learner'), await hc.studioModule('content')];
  const deriveMemorizeCognition: memRead.MemorizeCognitionDerive = async slice => {
    const result = await (pythonHost ?? (sharedMemorizePythonHost ??= createPythonDeriverHost())).derive('learner/cognition@6.1', slice, { priorBundle: 'shipped' });
    return result.kind === 'ok' && result.outcome.kind === 'value' ? (result.outcome.value as CognitionOutput) : null;
  };
  const stagingRoot = resolveIntakeDataDir() + '/vocab-staging';
  anki.scheduleVocabStagingSweep(stagingRoot);
  const owner = async () => `studio:${await workerStorage(db)}`;
  const vocabObjects = hc.openIntakeObjects(db, { maximumPages: 512, decode: anki.vocabMediaMetadata });
  const storage = (tx: ReadTransaction) => host.read(tx, 'storage');
  const teaching = (tx: ReadTransaction) => host.read(tx, hc.purpose);
  const answerOf = (tx: ReadTransaction) => (attemptId: string, questionId: string) => readSubmittedFeedback(storage(tx), attemptId, questionId);
  const questionSource = (tx: ReadTransaction) => readFrozenQuestionText.bind(undefined, tx, storage(tx), teaching(tx));
  const readers = (tx: ReadTransaction): StudyReaders => ({ material: teaching(tx), question: { fact: storage(tx).fact, questionSource: questionSource(tx) } });
  const storageFact = (tx: ReadTransaction, id: string) => optionalFact(storage(tx), factId(id));
  const dayOf = (params: URLSearchParams) => memPrep.memorizeDay(todaySettings, params, fail);
  const run = async (tx: DbTransaction, plan: { type: string; id: string; input: unknown }, requestId: string, watermark?: string) => {
    const handler = host.boundHandler(await modules(), hooks, tx, { bindCommandRead: (inner: DbTransaction, _req: unknown, base: ReadContext) => ({ ...base, questionSource: questionSource(inner) }) });
    const use = plan.type === markStudyText || plan.type === withdrawStudyMark || plan.type.startsWith('content.') ? 'storage' : hc.purpose;
    return handler({ purpose: use, type: plan.type, id: commandId(hc.stableId(plan.type, plan.id, requestId)), input: plan.input as Json, ...(watermark === undefined ? {} : { deletionWatermark: watermark }) }).catch(error => memPrep.memorizeWriteError(error, fail));
  };
  const mark = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const plan = memPrep.prepareMarkPlan(input, fail);
    return memPrep.memorizeMarkReceipt(await run(tx, plan, plan.requestId, watermark), storage(tx), plan.id);
  });
  const unmark = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(tx => {
    const plan = memPrep.prepareWithdrawPlan(input, fail);
    return run(tx, plan, plan.requestId, watermark);
  });
  const complete = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const plan = await memPrep.prepareCompletePlan(tx, readers(tx), teaching(tx), answerOf(tx), input, fail);
    if (plan) await run(tx, plan, plan.requestId, watermark);
    return { completed: true };
  });
  const card = (id: string) => host.snapshot(tx => memPrep.memorizeCard(tx, readers(tx), answerOf(tx), id, fail));
  const overview = (params: URLSearchParams) => host.snapshot(tx => memRead.readMemorizeOverview(tx, readers(tx), teaching(tx), answerOf(tx), dayOf(params), memPrep.memorizeLimit(params.get('limit'), 8, fail), storage(tx), { derive: deriveMemorizeCognition, asOf: new Date().toISOString() }));
  const queue = (params: URLSearchParams) => host.snapshot(tx => memRead.readMemorizeQueue(tx, readers(tx), teaching(tx), answerOf(tx), dayOf(params), params.get('deck'), memPrep.memorizeLimit(params.get('size'), 20, fail), { derive: deriveMemorizeCognition, asOf: new Date().toISOString() }));
  const session = (params: URLSearchParams) => host.snapshot(async tx => {
    const day = dayOf(params);
    const deckId = params.get('deck');
    const found = await memRead.readMemorizeSessionRows(tx, readers(tx), storage(tx), answerOf(tx), { deckId, derive: deriveMemorizeCognition, asOf: new Date().toISOString() });
    if (!found) throw fail(404, '这本词书不存在或已删除。');
    const confusableMap = await memRead.readMemorizeConfusableMap(tx, teaching(tx));
    let rows = found.rows;
    if (!deckId || deckId === 'personal') {
      const [revokedIds, { snap }, { crystals }] = await Promise.all([readRevokedDripIds(tx), hc.loadAuthorizedRecordFlowSnapshot(tx, { purpose: hc.purpose }), readMistakeCrystals(tx, () => true)]);
      const { faultWitnesses, conceptTitles, attemptPaperIds } = memPrep.extractMemorizeFlowContext(snap);
      rows = memRead.mergeMistakeMicrocardRows(rows, {
        drips: projectFaultMicrocardDrips(faultWitnesses, { maxDrips: 4, revokedIds }), revokedIds, confusableMap, conceptTitles, attemptPaperIds,
        crystals: crystals.map(({ fact, value }) => ({ id: fact.ref.id, conceptId: value.conceptId, patternKey: value.patternKey, rule: value.rule, sourceIds: value.sourceRefs.map(r => r.id) })),
      });
    }
    return { cards: composeMemorizeSession(rows, found.schedules, day, memPrep.memorizeLimit(params.get('size'), 8, fail), { confusableMap }), day, source: found.source, ...(found.stoppingSignal ? { stoppingSignal: found.stoppingSignal } : {}) };
  });
  const encounter = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const plan = memPrep.prepareVocabEncounterPlan(input, fail);
    if (!(await optionalFact(teaching(tx), plan.id))) await run(tx, plan, plan.requestId, watermark);
    const value = (await memRead.readVocabEncounterSchedules(tx, { derive: deriveMemorizeCognition, asOf: plan.input.createdAt })).get(plan.input.key);
    return {
      key: plan.input.key, level: value?.level ?? 0, dueDay: value?.dueDay ?? plan.input.day,
      ...(typeof value?.lapseStreak === 'number' ? { lapseStreak: value.lapseStreak } : {}),
      ...(typeof value?.rLong === 'number' ? { rLong: value.rLong } : {}),
      ...(typeof value?.rMrr === 'number' ? { rMrr: value.rMrr } : {}),
      ...(typeof value?.stabilityDays === 'number' ? { stabilityDays: value.stabilityDays } : {}),
    };
  });
  const previewImport = async (req: IncomingMessage, res: ServerResponse) => {
    const file = anki.parseMultipartFile(await hc.readBody(req, 50 * 1024 * 1024 + 256 * 1024), String(req.headers['content-type'] ?? ''));
    let parsed;
    try { parsed = anki.parseVocabImport(file.filename, file.bytes); } catch (error) { asImportError(error); }
    hc.sendJson(res, 200, anki.vocabImportPreview(parsed!, await anki.stageVocabStaging(stagingRoot, parsed!, await owner())));
  };
  const commitImport = async (input: Record<string, unknown>, watermark?: string) => {
    const requestKey = hc.clientRequest(input.requestId);
    if (typeof input.previewToken !== 'string') throw fail(400, '导入令牌无效。');
    const deckId = hc.stableId('vocab-deck', requestKey);
    const prior = await host.snapshot(tx => storageFact(tx, deckId));
    if (prior) {
      const deck = vocabDeck(prior.value);
      return { deckId, title: deck.title, entryCount: deck.entryCount, mediaCount: deck.mediaCount, merged: 0, skipped: 0 };
    }
    const staged = await anki.readVocabStaging(stagingRoot, input.previewToken, await owner()).catch(asImportError);
    const { sorted, manifest } = anki.vocabImportMedia(staged.media);
    const commandInput = { deckId, lang: staged.result.lang, entries: staged.result.entries, media: manifest, enabled: input.enabled !== false, title: typeof input.title === 'string' && input.title.trim() ? input.title.trim() : staged.result.deckName };
    const writeFacts = (install?: () => Promise<void>) => host.lockedTx(async tx => {
      if (!(await storageFact(tx, deckId))) await run(tx, { type: importVocabDeckCommand, id: deckId, input: commandInput }, requestKey, watermark);
      await install?.();
    });
    if (!sorted.length) await writeFacts();
    else await vocabObjects.withOriginals(deckId, sorted.map(item => ({ bytes: item.bytes, original: { name: item.key, mediaType: item.mediaType, size: item.size, sha256: item.sha256 } })), (_paths, install) => writeFacts(install));
    await anki.discardVocabStaging(stagingRoot, input.previewToken);
    return { deckId, title: commandInput.title, entryCount: staged.result.entries.length, mediaCount: sorted.length, merged: staged.result.stats.merged, skipped: staged.result.stats.skipped };
  };
  const updateDeck = (deckId: string, input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const receipt = await run(tx, { type: updateVocabDeckCommand, id: deckId, input: { deckId, expectedRev: input.expectedRev, ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...(input.title === undefined ? {} : { title: input.title }) } }, hc.clientRequest(input.requestId), watermark);
    const ref = receipt.wrote[0];
    const fact = ref ? undefined : await storageFact(tx, deckId);
    return { id: deckId, rev: ref?.rev ?? fact?.ref.rev ?? 0, ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...(typeof input.title === 'string' ? { title: input.title } : {}) };
  });
  const eraseDeck = (deckId: string, input: Record<string, unknown>) => {
    if (!isPositiveInt(input.expectedRev) || input.confirmed !== true) throw fail(400, '删除确认无效。');
    let hasMedia = true;
    return eraseOriginal(
      db, host.scope,
      { actor: 'learner', confirmed: true, requestId: commandId(hc.stableId('erase-vocab-deck', hc.clientRequest(input.requestId))), root: factId(deckId), expectedRev: input.expectedRev },
      async tx => {
        const plan = await eraseVocabDeckPlan(tx, deckId, input.expectedRev as number);
        hasMedia = plan.hasMedia;
        return plan;
      },
      async () => { if (hasMedia) await vocabObjects.erase(deckId); }, hc.teachingErasure,
    );
  };
  const readMedia = async (deckId: string, mediaKey: string, res: { writeHead(status: number, headers: Record<string, string | number>): { end(bytes: Buffer): unknown } }) => {
    const manifest = await host.snapshot(async tx => {
      const fact = await storageFact(tx, deckId);
      return fact?.type === vocabDeckType ? vocabDeck(fact.value).mediaManifest.find(media => media.key === mediaKey) : undefined;
    });
    if (!manifest) throw fail(404, '这份媒体不存在或已删除。');
    const bytes = await vocabObjects.readPage(deckId, manifest.page, { sha256: manifest.sha256, size: manifest.size }).catch(() => { throw fail(404, '这份媒体不存在或已删除。'); });
    res.writeHead(200, { 'Content-Type': manifest.mediaType, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600', 'Content-Length': bytes.length }).end(bytes);
  };
  return {
    mark, unmark, complete, overview, queue, card, session, encounter, previewImport, commitImport, updateDeck, eraseDeck, readMedia,
    routes(kit: hc.StudioRouteKit) {
      kit.get('/api/memorize/overview', (_p, url) => overview(url.searchParams));
      kit.get('/api/memorize/queue', (_p, url) => queue(url.searchParams));
      kit.get('/api/memorize/card', (_p, url) => card(memPrep.memorizeUlid(url.searchParams.get('id'), fail, '标词记录无效。')));
      kit.get('/api/memorize/session', (_p, url) => session(url.searchParams));
      kit.offline('/api/memorize/marks', (input, wm) => mark(input, wm), 201);
      kit.offline('/api/memorize/marks/withdraw', (input, wm) => unmark(input, wm));
      kit.offline('/api/memorize/complete', (input, wm) => complete(input, wm));
      kit.offline('/api/memorize/encounter', (input, wm) => encounter(input, wm));
      kit.offline('/api/memorize/import/commit', (input, wm) => commitImport(input, wm), 201);
      kit.raw('POST', '/api/memorize/import/preview', (req, res) => previewImport(req, res));
      kit.raw('PATCH', '/api/memorize/decks/:ulid', async (req, res, [id]) => {
        const body = await hc.readJsonBody(req);
        hc.sendJson(res, 200, await updateDeck(id!, body, typeof body.deletionWatermark === 'string' ? body.deletionWatermark : undefined));
      });
      kit.raw('DELETE', '/api/memorize/decks/:ulid', async (req, res, [id]) => hc.sendJson(res, 200, { erased: true, ...(await eraseDeck(id!, await hc.readJsonBody(req))) }));
      kit.raw('GET', '/api/memorize/decks/:ulid/media/:seg', (_req, res, [id, key]) => {
        const decoded = anki.safeVocabMediaKey(key!);
        if (decoded === undefined) throw fail(400, '媒体标识无效。');
        return readMedia(id!, decoded, res);
      });
    },
  };
}
