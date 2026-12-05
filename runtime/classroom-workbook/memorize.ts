import { discardVocabStaging, parseMultipartFile, parseVocabImport, readVocabStaging, safeVocabMediaKey, scheduleVocabStagingSweep, stageVocabStaging, vocabImportFailure, vocabImportMedia, vocabImportPreview, vocabMediaMetadata } from '@mangekyo/executor-document-extraction/anki';
import { resolveIntakeDataDir } from '@mangekyo/executor-document-extraction/original';
import { readFrozenQuestionText, readSubmittedFeedback } from '@mangekyo/module-activity/facts/workbook-study-source';
import { importVocabDeckCommand, updateVocabDeckCommand, vocabDeck, vocabDeckType } from '@mangekyo/module-content/facts/vocab-deck';
import { readFactCollection } from '../../kernel/src/commands/fact-collection.ts';
import { commandId, factId, isFactNotFound, type CommandHooks, type Db, type DbTransaction, type Json, type ReadContext, type ReadTransaction } from '../../kernel/src/host-api.ts';
import { eraseOriginal } from '../../kernel/src/lifecycle.ts';
import { workerStorage } from '../../kernel/src/schema.ts';
import { todaySettings } from '../../modules/activity/today-values.ts';
import { clientRequest } from '../../modules/capture/request.ts';
import { readMistakeCrystals } from '../../modules/companion/mistake-crystal-read.ts';
import { eraseVocabDeckPlan } from '../../modules/learner/memorize-erasure.ts';
import { extractMemorizeFlowContext, memorizeCard, memorizeDay, memorizeLimit, memorizeMarkReceipt, memorizeUlid, memorizeWriteError, prepareCompletePlan, prepareMarkPlan, prepareVocabEncounterPlan, prepareWithdrawPlan } from '../../modules/learner/memorize-host-prepare.ts';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../executors/python-deriver/host.ts';
import type { CognitionOutput } from '../../modules/learner/retention.ts';
import { mergeMistakeMicrocardRows, readMemorizeConfusableMap, readMemorizeOverview, readMemorizeQueue, readMemorizeSessionRows, readVocabEncounterSchedules, type MemorizeCognitionDerive } from '../../modules/learner/memorize-read.ts';
import { markStudyText, withdrawStudyMark, type StudyReaders } from '../../modules/learner/study-mark.ts';
import { projectFaultMicrocardDrips } from '../../modules/plan/asymmetric-recipe.ts';
import { planRule, planRuleType, revokedDripIdsFromRules, type PlanRule } from '../../modules/plan/rules.ts';
import { composeMemorizeSession } from '../../modules/plan/vocab-deck-practice.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import { readJsonBody, RequestError, sendJson, type StudioRouteKit } from '../host-core/endpoint-kit.ts';
import { purpose, stableId, studioHost, studioModule } from '../host-core/identity.ts';
import { openIntakeObjects } from '../host-core/intake-objects.ts';
import { readBody } from '../host-core/intake.ts';
import { loadAuthorizedRecordFlowSnapshot } from '../host-core/record-flow.ts';
import { teachingErasure } from '../host-core/teaching-erasure.ts';

const fail = (status: number, message: string) => new RequestError(status, message);
const missing = (error: unknown) => { if (isFactNotFound(error)) return undefined; throw error; };
const asImportError = (error: unknown): never => { const failure = vocabImportFailure(error); throw failure ? fail(failure.status, failure.message) : error; };

let sharedMemorizePythonHost: PythonDeriverHost | undefined;

export function openMemorize(db: Db, hooks: CommandHooks = createStudioCommandHooks(), pythonHost?: PythonDeriverHost) {
  const host = studioHost(db), modules = async () => [await studioModule('learner'), await studioModule('content')];
  const deriveMemorizeCognition: MemorizeCognitionDerive = async slice => {
    const worker = pythonHost ?? (sharedMemorizePythonHost ??= createPythonDeriverHost());
    const result = await worker.derive('learner/cognition@6.1', slice, { priorBundle: 'shipped' });
    return result.kind === 'ok' && result.outcome.kind === 'value' ? result.outcome.value as CognitionOutput : null;
  };
  const stagingRoot = resolveIntakeDataDir() + '/vocab-staging';
  scheduleVocabStagingSweep(stagingRoot);
  const owner = async () => `studio:${await workerStorage(db)}`;
  const vocabObjects = openIntakeObjects(db, { maximumPages: 512, decode: vocabMediaMetadata });
  const answerOf = (tx: ReadTransaction) => (attemptId: string, questionId: string) => readSubmittedFeedback(host.read(tx, 'storage'), attemptId, questionId);
  const questionSource = (tx: ReadTransaction) => readFrozenQuestionText.bind(undefined, tx, host.read(tx, 'storage'), host.read(tx, purpose));
  const readers = (tx: ReadTransaction): StudyReaders => ({ material: host.read(tx, purpose), question: { fact: host.read(tx, 'storage').fact, questionSource: questionSource(tx) } });
  const run = async (tx: DbTransaction, plan: { type: string; id: string; input: unknown }, requestId: string, watermark?: string) => {
    const options = { bindCommandRead: (inner: DbTransaction, _request: unknown, base: ReadContext) => ({ ...base, questionSource: questionSource(inner) }) };
    const handler = host.boundHandler(await modules(), hooks, tx, options);
    const command = { purpose: plan.type === markStudyText || plan.type === withdrawStudyMark || plan.type.startsWith('content.') ? 'storage' : purpose,
      type: plan.type, id: commandId(stableId(plan.type, plan.id, requestId)), input: plan.input as Json, ...(watermark === undefined ? {} : { deletionWatermark: watermark }) };
    return handler(command).catch(error => memorizeWriteError(error, fail));
  };
  const mark = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const plan = prepareMarkPlan(input, fail);
    return memorizeMarkReceipt(await run(tx, plan, plan.requestId, watermark), host.read(tx, 'storage'), plan.id);
  });
  const unmark = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => { const plan = prepareWithdrawPlan(input, fail); return run(tx, plan, plan.requestId, watermark); });
  const complete = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const plan = await prepareCompletePlan(tx, readers(tx), host.read(tx, purpose), answerOf(tx), input, fail);
    if (plan) await run(tx, plan, plan.requestId, watermark);
    return { completed: true };
  });
  const card = (id: string) => host.snapshot(tx => memorizeCard(tx, readers(tx), answerOf(tx), id, fail));
  const dayOf = (params: URLSearchParams) => memorizeDay(todaySettings, params, fail);
  const overview = (params: URLSearchParams) => host.snapshot(tx => readMemorizeOverview(
    tx, readers(tx), host.read(tx, purpose), answerOf(tx), dayOf(params), memorizeLimit(params.get('limit'), 8, fail),
    host.read(tx, 'storage'), { derive: deriveMemorizeCognition, asOf: new Date().toISOString() },
  ));
  const queue = (params: URLSearchParams) => host.snapshot(tx => readMemorizeQueue(
    tx, readers(tx), host.read(tx, purpose), answerOf(tx), dayOf(params), params.get('deck'),
    memorizeLimit(params.get('size'), 20, fail), { derive: deriveMemorizeCognition, asOf: new Date().toISOString() },
  ));
  const session = (params: URLSearchParams) => host.snapshot(async tx => {
    const day = dayOf(params), deckId = params.get('deck'), teach = host.read(tx, purpose);
    const asOf = new Date().toISOString();
    const found = await readMemorizeSessionRows(tx, readers(tx), host.read(tx, 'storage'), answerOf(tx), {
      deckId, derive: deriveMemorizeCognition, asOf,
    });
    if (!found) throw fail(404, '这本词书不存在或已删除。');
    const confusableMap = await readMemorizeConfusableMap(tx, teach);
    let rows = found.rows;
    if (!deckId || deckId === 'personal') {
      const planRules: PlanRule[] = [];
      for await (const fact of readFactCollection(tx, host.read(tx, 'storage'), [planRuleType])) {
        try { planRules.push(planRule(fact.value)); } catch { /* ignore invalid rule */ }
      }
      const revokedIds = revokedDripIdsFromRules(planRules);
      const [{ snap }, { crystals }] = await Promise.all([
        loadAuthorizedRecordFlowSnapshot(tx, { purpose }),
        readMistakeCrystals(tx, () => true),
      ]);
      const { faultWitnesses, conceptTitles, attemptPaperIds } = extractMemorizeFlowContext(snap);
      const drips = projectFaultMicrocardDrips(faultWitnesses, { maxDrips: 4, revokedIds });
      rows = mergeMistakeMicrocardRows(rows, {
        drips, revokedIds, confusableMap, conceptTitles, attemptPaperIds,
        crystals: crystals.map(({ fact, value }) => ({ id: fact.ref.id, conceptId: value.conceptId, patternKey: value.patternKey, rule: value.rule, sourceIds: value.sourceRefs.map(r => r.id) })),
      });
    }
    return {
      cards: composeMemorizeSession(rows, found.schedules, day, memorizeLimit(params.get('size'), 8, fail), { confusableMap }),
      day,
      source: found.source,
      ...(found.stoppingSignal ? { stoppingSignal: found.stoppingSignal } : {}),
    };
  });
  const encounter = (input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const plan = prepareVocabEncounterPlan(input, fail);
    if (!(await host.read(tx, purpose).fact(plan.id, { mode: 'following' }).catch(missing))) await run(tx, plan, plan.requestId, watermark);
    const value = (await readVocabEncounterSchedules(tx, { derive: deriveMemorizeCognition, asOf: plan.input.createdAt })).get(plan.input.key);
    return {
      key: plan.input.key,
      level: value?.level ?? 0,
      dueDay: value?.dueDay ?? plan.input.day,
      ...(typeof value?.lapseStreak === 'number' ? { lapseStreak: value.lapseStreak } : {}),
      ...(typeof value?.rLong === 'number' ? { rLong: value.rLong } : {}),
      ...(typeof value?.rMrr === 'number' ? { rMrr: value.rMrr } : {}),
      ...(typeof value?.stabilityDays === 'number' ? { stabilityDays: value.stabilityDays } : {}),
    };
  });
  const previewImport = async (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
    const file = parseMultipartFile(await readBody(req, 50 * 1024 * 1024 + 256 * 1024), String(req.headers['content-type'] ?? ''));
    let parsed;
    try { parsed = parseVocabImport(file.filename, file.bytes); } catch (error) { asImportError(error); throw error; }
    sendJson(res, 200, vocabImportPreview(parsed, await stageVocabStaging(stagingRoot, parsed, await owner())));
  };
  const commitImport = async (input: Record<string, unknown>, watermark?: string) => {
    const requestKey = clientRequest(input.requestId);
    if (typeof input.previewToken !== 'string') throw fail(400, '导入令牌无效。');
    const deckId = stableId('vocab-deck', requestKey);
    const prior = await host.snapshot(tx => host.read(tx, 'storage').fact(factId(deckId), { mode: 'following' }).catch(missing));
    if (prior) {
      const deck = vocabDeck(prior.value);
      return { deckId, title: deck.title, entryCount: deck.entryCount, mediaCount: deck.mediaCount, merged: 0, skipped: 0 };
    }
    const staged = await readVocabStaging(stagingRoot, input.previewToken, await owner()).catch(error => asImportError(error));
    const { sorted, manifest } = vocabImportMedia(staged.media);
    const commandInput = { deckId, lang: staged.result.lang, entries: staged.result.entries, media: manifest, enabled: input.enabled !== false,
      title: typeof input.title === 'string' && input.title.trim() ? input.title.trim() : staged.result.deckName };
    const writeFacts = (install?: () => Promise<void>) => host.lockedTx(async tx => {
      if (!(await host.read(tx, 'storage').fact(factId(deckId), { mode: 'following' }).catch(missing))) await run(tx, { type: importVocabDeckCommand, id: deckId, input: commandInput }, requestKey, watermark);
      if (install) await install();
    });
    if (!sorted.length) await writeFacts();
    else await vocabObjects.withOriginals(deckId, sorted.map(item => ({ bytes: item.bytes, original: { name: item.key, mediaType: item.mediaType, size: item.size, sha256: item.sha256 } })), (_paths, install) => writeFacts(install));
    await discardVocabStaging(stagingRoot, input.previewToken);
    return { deckId, title: commandInput.title, entryCount: staged.result.entries.length, mediaCount: sorted.length, merged: staged.result.stats.merged, skipped: staged.result.stats.skipped };
  };
  const updateDeck = (deckId: string, input: Record<string, unknown>, watermark?: string) => host.lockedTx(async tx => {
    const receipt = await run(tx, { type: updateVocabDeckCommand, id: deckId, input: { deckId, expectedRev: input.expectedRev, ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...(input.title === undefined ? {} : { title: input.title }) } }, clientRequest(input.requestId), watermark);
    const ref = receipt.wrote[0];
    const fact = ref ? undefined : await host.read(tx, 'storage').fact(factId(deckId), { mode: 'following' }).catch(missing);
    return { id: deckId, rev: ref?.rev ?? fact?.ref.rev ?? 0, ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...(typeof input.title === 'string' ? { title: input.title } : {}) };
  });
  const eraseDeck = (deckId: string, input: Record<string, unknown>) => {
    const rev = input.expectedRev;
    if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1 || input.confirmed !== true) throw fail(400, '删除确认无效。');
    let hasMedia = true;
    const resolvePlan = (tx: ReadTransaction) => eraseVocabDeckPlan(tx, deckId, rev).then(plan => { hasMedia = plan.hasMedia; return plan; });
    return eraseOriginal(db, host.scope, { actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-vocab-deck', clientRequest(input.requestId))), root: factId(deckId), expectedRev: rev },
      resolvePlan, async () => { if (hasMedia) await vocabObjects.erase(deckId); }, teachingErasure);
  };
  const readMedia = async (deckId: string, mediaKey: string, res: {
    writeHead(status: number, headers: Record<string, string | number>): { end(bytes: Buffer): unknown };
  }) => {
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
    kit.raw('GET', '/api/memorize/decks/:ulid/media/:seg', (_req, res, [id, key]) => {
      const decoded = safeVocabMediaKey(key!);
      if (decoded === undefined) throw fail(400, '媒体标识无效。');
      return readMedia(id!, decoded, res);
    });
  } };
}
