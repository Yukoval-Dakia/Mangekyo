import type { IncomingMessage, ServerResponse } from 'node:http';
import * as anki from '@mangekyo/executor-document-extraction/anki';
import { resolveIntakeDataDir } from '@mangekyo/executor-document-extraction/original';
import { createPythonDeriverHost, type PythonDeriverHost } from '@mangekyo/python-deriver';
import {
  commandId,
  eraseOriginal,
  factId,
  workerStorage,
  type CommandHooks,
  type Db,
  type DbTransaction,
  type FactId,
  type Json,
  type ReadContext,
  type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { todaySettings } from '@mangekyo/module-activity/views/today-values';
import { workbookStudyReaders } from '@mangekyo/module-activity/views/workbook-study-source';
import { readMistakeCrystals } from '@mangekyo/module-companion/views/mistake-crystal-read';
import { importVocabDeckCommand, updateVocabDeckCommand, vocabDeck, vocabDeckType } from '@mangekyo/module-content/views/vocab-deck';
import { eraseVocabDeckPlan } from '@mangekyo/module-learner/views/memorize-erasure';
import * as memRead from '@mangekyo/module-learner/views/memorize-read';
import {
  markStudyText,
  openStudyMarkForWrite,
  withdrawStudyMark,
} from '@mangekyo/module-learner/views/study-mark-values';
import { StudyMarkUnavailable } from '@mangekyo/module-learner/views/study-mark';
import { arr, rec, str } from '@mangekyo/module-learner/views/mastery';
import { collectSingleConceptFaultWitnesses, type FlowGraphSnapshot } from '@mangekyo/module-learner/views/record-flow';
import type { CognitionOutput } from '@mangekyo/module-learner/views/retention';
import { recordVocabEncounterCommand, vocabEncounterId, vocabEncounterInput } from '@mangekyo/module-learner/views/vocab-encounter';
import { projectFaultMicrocardDrips } from '@mangekyo/module-plan/views/asymmetric-recipe';
import { composeMemorizeSession } from '@mangekyo/module-plan/views/vocab-deck-practice';
import * as hc from '../core/index.ts';
import { purgeTtsCache } from '../core/tts-cache.ts';
import { isPositiveInt, optionalFact, parseUlid, readRevokedDripIds } from './shared.ts';

const fail = (status: number, message: string) => new hc.RequestError(status, message);
const reqId = (value: unknown): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > 64 || /[\u0000-\u001f\u007f]/.test(value))
    throw fail(400, '请求编号无效。');
  return value;
};
const asImportError = (error: unknown): never => {
  const failure = anki.vocabImportFailure(error);
  throw failure ? fail(failure.status, failure.message) : error;
};
const dayOf = (params: URLSearchParams): string => {
  const now = new Date().toISOString();
  try {
    return todaySettings(params, now).dayOf(now);
  } catch (error) {
    if (error instanceof RangeError) throw fail(400, '时区无效。');
    throw error;
  }
};
const limitOf = (value: string | null, fallback: number) => {
  if (value === null) return fallback;
  const limit = Number(value);
  if (!isPositiveInt(limit) || limit > 100) throw fail(400, '队列数量无效。');
  return limit;
};

function extractMemorizeFlowContext(snap: FlowGraphSnapshot, today: boolean) {
  const conceptTitles = new Map<string, string>();
  const attemptPaperIds = new Map<string, string>();
  const latestByPaperItem = new Map<string, { attemptId: string; itemId: string; submittedAt: string; pending: boolean }>();
  let [texts, stems, graphTitles] = ['', '', ''];
  for (const [id, fact] of snap.factsById) {
    const data = rec(fact.data);
    const title = str(data.title) || str(data.name);
    if (title) conceptTitles.set(id, title);
    if (!today && fact.type !== 'activity.workbookAttempt') continue;
    if (fact.type === 'activity.textMaterial' && texts.length < 2000) {
      const body = str(data.text);
      if (body) texts += `\n${body.slice(0, 2000)}`;
    } else if (fact.type === 'activity.workbookPaper' && stems.length < 2000) {
      for (const rawQ of arr(data.questions)) {
        if (stems.length >= 2000) break;
        const prompt = str(rec(rawQ).prompt);
        if (prompt) stems += `\n${prompt.slice(0, 400)}`;
      }
    } else if ((fact.type === 'content.asset' || fact.type === 'content.textbookPage') && title && graphTitles.length < 2000) {
      graphTitles += `\n${title}`;
    }
    if (fact.type !== 'activity.workbookAttempt') continue;
    const paperId = str(data.paperId);
    if (paperId) attemptPaperIds.set(id, paperId);
    const submittedAt = typeof data.submittedAt === 'string' ? data.submittedAt : '';
    for (const raw of arr(data.feedback)) {
      const { questionId: itemId, result } = rec(raw);
      if (typeof itemId !== 'string' || !itemId || typeof result !== 'string' || !result) continue;
      const slotKey = `${paperId || id}:${itemId}`;
      const prev = latestByPaperItem.get(slotKey);
      if (!prev || submittedAt >= prev.submittedAt) {
        latestByPaperItem.set(slotKey, { attemptId: id, itemId, submittedAt, pending: result === 'incorrect' || result === 'partial' });
      }
    }
  }
  const pendingByAttempt = new Map<string, Set<string>>();
  for (const entry of latestByPaperItem.values()) {
    if (!entry.pending) continue;
    const set = pendingByAttempt.get(entry.attemptId) ?? new Set<string>();
    set.add(entry.itemId);
    pendingByAttempt.set(entry.attemptId, set);
  }
  const faultWitnesses = [...collectSingleConceptFaultWitnesses(snap, pendingByAttempt)].sort((a, b) =>
    b.occurredAt.localeCompare(a.occurredAt),
  );
  const contextHits = [texts, stems, graphTitles].map(text => text.slice(0, 2000).trim()).filter(Boolean);
  return { faultWitnesses, conceptTitles, attemptPaperIds, contextHits };
}

let sharedMemorizePythonHost: PythonDeriverHost | undefined;

export function openMemorize(db: Db, hooks: CommandHooks = hc.createStudioCommandHooks(), pythonHost?: PythonDeriverHost) {
  const host = hc.studioHost(db);
  const modules = async () => [await hc.studioModule('learner'), await hc.studioModule('content'), await hc.studioModule('activity')];
  const deriveMemorizeCognition: memRead.MemorizeCognitionDerive = async slice => {
    const result = await (pythonHost ?? (sharedMemorizePythonHost ??= createPythonDeriverHost())).derive('learner/cognition@6.1', slice, {
      priorBundle: 'shipped',
    });
    return result.kind === 'ok' && result.outcome.kind === 'value' ? (result.outcome.value as CognitionOutput) : null;
  };
  const schedule = (asOf = new Date().toISOString()) => ({ derive: deriveMemorizeCognition, asOf });
  const stagingRoot = resolveIntakeDataDir() + '/vocab-staging';
  anki.scheduleVocabStagingSweep(stagingRoot);
  const owner = async () => `studio:${await workerStorage(db)}`;
  const vocabObjects = hc.openIntakeObjects(db, { maximumPages: 512, decode: anki.vocabMediaMetadata });
  const storage = (tx: ReadTransaction) => host.read(tx, 'storage');
  const teaching = (tx: ReadTransaction) => host.read(tx, hc.purpose);
  const readers = (tx: ReadTransaction) => workbookStudyReaders(tx, storage(tx), teaching(tx));
  const storageFact = (tx: ReadTransaction, id: string) => optionalFact(storage(tx), factId(id));
  const run = async (tx: DbTransaction, plan: { type: string; id: string; input: unknown }, requestId: string, watermark?: string) => {
    const handler = host.boundHandler(await modules(), hooks, tx, {
      bindCommandRead: (inner: DbTransaction, _req: unknown, base: ReadContext) =>
        ({ ...base, questionSource: readers(inner).question.questionSource }),
    });
    const use = plan.type === markStudyText || plan.type === withdrawStudyMark || plan.type.startsWith('content.') ? 'storage' : hc.purpose;
    return handler({
      purpose: use,
      type: plan.type,
      id: commandId(hc.stableId(plan.type, plan.id, requestId)),
      input: plan.input as Json,
      ...(watermark === undefined ? {} : { deletionWatermark: watermark }),
    }).catch(error => {
      if (error instanceof StudyMarkUnavailable) throw fail(error.status, error.message);
      throw error;
    });
  };
  const mark = (input: Record<string, unknown>, watermark?: string) =>
    host.lockedTx(async tx => {
      const key = reqId(input.requestId);
      if ('withdrawn' in input) throw fail(400, '标词记录无效。');
      const plan = hc.parseRequest(() => memRead.prepareStudyMark(input), '标词记录无效。');
      const receipt = await run(tx, plan, key, watermark);
      const written = receipt.wrote[0];
      if (written) return { id: written.id, rev: written.rev };
      const { current } = await openStudyMarkForWrite(storage(tx), plan.id as FactId);
      if (!current) throw new Error('找不到标词回执。');
      return { id: current.ref.id, rev: current.ref.rev };
    });
  const unmark = (input: Record<string, unknown>, watermark?: string) =>
    host.lockedTx(async tx => {
      const plan = memRead.prepareStudyWithdraw(parseUlid(input.id, '标词记录无效。'));
      return run(tx, plan, reqId(input.requestId), watermark);
    });
  const complete = (input: Record<string, unknown>, watermark?: string) =>
    host.lockedTx(async tx => {
      const key = reqId(input.requestId);
      const { kind, day } = input;
      if (kind !== 'personal' || typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)
        || new Date(day).toJSON()?.slice(0, 10) !== day)
        throw fail(400, '回看记录无效。');
      const completion = { kind, id: parseUlid(input.id, '标词记录无效。'), day } as const;
      const study = readers(tx);
      const plan = await memRead.prepareMemorizeCompletion(tx, study, teaching(tx), study.answer, completion);
      if (plan === null) throw fail(404, '这条原句当前无法回看。');
      await run(tx, plan, key, watermark);
      return { completed: true };
    });
  const card = (id: string) =>
    host.snapshot(async tx => {
      const study = readers(tx);
      const found = await memRead.readMemorizeOccurrence(tx, study, study.answer, id);
      if (!found) throw fail(404, '这处原句当前无法回看。');
      return found;
    });
  const overview = (params: URLSearchParams) =>
    host.snapshot(tx => {
      const study = readers(tx);
      return memRead.readMemorizeOverview(
        tx, study, teaching(tx), study.answer, dayOf(params), limitOf(params.get('limit'), 8), storage(tx), schedule(),
      );
    });
  const queue = (params: URLSearchParams) =>
    host.snapshot(tx => {
      const study = readers(tx);
      return memRead.readMemorizeQueue(
        tx, study, teaching(tx), study.answer, dayOf(params), params.get('deck'), limitOf(params.get('size'), 20), schedule(),
      );
    });
  const session = (params: URLSearchParams) =>
    host.snapshot(async tx => {
      const day = dayOf(params);
      const deckId = params.get('deck');
      const plan = params.get('plan') ?? undefined;
      const contextHits = [...params.getAll('contextHit'), ...params.getAll('contextHits')]
        .flatMap(v => v.split('\n'))
        .map(v => v.trim())
        .filter(Boolean);
      const study = readers(tx);
      const found = await memRead.readMemorizeSessionRows(tx, study, storage(tx), study.answer, { deckId, ...schedule() });
      if (!found) throw fail(404, '这本词书不存在或已删除。');
      const confusableMap = await memRead.readMemorizeConfusableMap(tx, teaching(tx));
      let rows = found.rows;
      if (!deckId || deckId === 'personal') {
        const [revokedIds, { snap }, { crystals }] = await Promise.all([
          readRevokedDripIds(tx),
          hc.loadAuthorizedRecordFlowSnapshot(tx, { purpose: hc.purpose }),
          readMistakeCrystals(tx, () => true),
        ]);
        const { faultWitnesses, contextHits: hits, ...context } = extractMemorizeFlowContext(snap, plan === 'today');
        contextHits.push(...hits);
        rows = memRead.mergeMistakeMicrocardRows(rows, {
          drips: projectFaultMicrocardDrips(faultWitnesses, { maxDrips: 4, revokedIds }),
          revokedIds,
          confusableMap,
          ...context,
          crystals: crystals.map(({ fact, value }) => ({
            id: fact.ref.id,
            conceptId: value.conceptId,
            patternKey: value.patternKey,
            rule: value.rule,
            sourceIds: value.sourceRefs.map(r => r.id),
          })),
        });
      }
      return {
        cards: composeMemorizeSession(rows, found.schedules, day, limitOf(params.get('size'), 8), {
          confusableMap,
          ...(contextHits.length ? { contextHits } : {}),
          ...(plan ? { plan } : {}),
        }),
        day,
        source: found.source,
        ...(found.stoppingSignal ? { stoppingSignal: found.stoppingSignal } : {}),
      };
    });
  const encounter = (input: Record<string, unknown>, watermark?: string) =>
    host.lockedTx(async tx => {
      const requestKey = reqId(input.requestId);
      const encounterData = hc.parseRequest(
        () => vocabEncounterInput({ ...input, requestKey, createdAt: new Date().toISOString() }), '记忆记录无效。',
      );
      const id = vocabEncounterId(encounterData.requestKey);
      if (!(await optionalFact(teaching(tx), id)))
        await run(tx, { type: recordVocabEncounterCommand, id, input: encounterData }, requestKey, watermark);
      let stabilizedCardCount: number | undefined;
      if (encounterData.dripId) {
        const { signal } = encounterData;
        const microOutcome = signal.outcome !== 'correct' ? 'incorrect' : signal.hintUsed ? 'partial' : 'correct';
        stabilizedCardCount = microOutcome === 'correct' ? 1 : 0;
        const microId = factId(hc.stableId('fault-microcard-encounter', encounterData.requestKey));
        if (!(await optionalFact(teaching(tx), microId))) {
          const payload = {
            kind: 'fault_microcard',
            taskId: encounterData.dripId,
            day: encounterData.day,
            recordedAt: encounterData.createdAt,
            outcome: microOutcome,
            ...(encounterData.conceptId ? { conceptId: encounterData.conceptId } : {}),
          };
          const outcomeLabel = microOutcome === 'correct' ? '通过' : microOutcome === 'partial' ? '受助通过' : '未通过';
          const text = `结果：${outcomeLabel} · 题目：${encounterData.dripId}\n[micro-drill:v1] ${JSON.stringify(payload)}`;
          const data = { title: `错因微卡复练 · ${encounterData.key.slice(0, 60)}`, text };
          await run(tx, { type: 'activity.recordEvidence', id: microId, input: { id: microId, data } }, `${requestKey}:micro`, watermark);
        }
      }
      const value = (await memRead.readVocabEncounterSchedules(tx, schedule(encounterData.createdAt))).get(encounterData.key);
      return {
        key: encounterData.key,
        level: value?.level ?? 0,
        dueDay: value?.dueDay ?? encounterData.day,
        ...(encounterData.conceptId ? { conceptId: encounterData.conceptId } : {}),
        ...(encounterData.dripId ? { dripId: encounterData.dripId } : {}),
        ...(stabilizedCardCount !== undefined ? { stabilizedCardCount } : {}),
        ...(typeof value?.lapseStreak === 'number' ? { lapseStreak: value.lapseStreak } : {}),
        ...(typeof value?.rLong === 'number' ? { rLong: value.rLong } : {}),
        ...(typeof value?.rMrr === 'number' ? { rMrr: value.rMrr } : {}),
        ...(typeof value?.stabilityDays === 'number' ? { stabilityDays: value.stabilityDays } : {}),
      };
    });
  const previewImport = async (req: IncomingMessage, res: ServerResponse) => {
    let parsed: anki.AnkiParseResult;
    try {
      const raw = await hc.readBody(req, anki.vocabApkgFileLimit + 256 * 1024);
      const file = anki.parseMultipartFile(raw, String(req.headers['content-type'] ?? ''));
      parsed = anki.parseVocabImport(file.filename, file.bytes);
    } catch (error) {
      asImportError(error);
    }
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
    const commandInput = {
      deckId,
      lang: staged.result.lang,
      entries: staged.result.entries,
      media: manifest,
      enabled: input.enabled !== false,
      title: typeof input.title === 'string' && input.title.trim() ? input.title.trim() : staged.result.deckName,
    };
    const writeFacts = (install?: () => Promise<void>) =>
      host.lockedTx(async tx => {
        if (!(await storageFact(tx, deckId)))
          await run(tx, { type: importVocabDeckCommand, id: deckId, input: commandInput }, requestKey, watermark);
        await install?.();
      });
    if (!sorted.length) await writeFacts();
    else
      await vocabObjects.withOriginals(
        deckId,
        sorted.map(item => ({
          bytes: item.bytes,
          original: { name: item.key, mediaType: item.mediaType, size: item.size, sha256: item.sha256 },
        })),
        (_paths, install) => writeFacts(install),
      );
    await anki.discardVocabStaging(stagingRoot, input.previewToken);
    return {
      deckId,
      title: commandInput.title,
      entryCount: staged.result.entries.length,
      mediaCount: sorted.length,
      merged: staged.result.stats.merged,
      skipped: staged.result.stats.skipped,
    };
  };
  const updateDeck = (deckId: string, input: Record<string, unknown>, watermark?: string) =>
    host.lockedTx(async tx => {
      const changes = {
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.title === undefined ? {} : { title: input.title }),
      };
      const plan = {
        type: updateVocabDeckCommand, id: deckId, input: { deckId, expectedRev: input.expectedRev, ...changes },
      };
      const receipt = await run(tx, plan, hc.clientRequest(input.requestId), watermark);
      const ref = receipt.wrote[0];
      const fact = ref ? undefined : await storageFact(tx, deckId);
      return {
        id: deckId,
        rev: ref?.rev ?? fact?.ref.rev ?? 0,
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(typeof input.title === 'string' ? { title: input.title } : {}),
      };
    });
  const eraseDeck = (deckId: string, input: Record<string, unknown>) => {
    if (!isPositiveInt(input.expectedRev) || input.confirmed !== true) throw fail(400, '删除确认无效。');
    let hasMedia = true;
    return eraseOriginal(
      db,
      host.scope,
      {
        actor: 'learner',
        confirmed: true,
        requestId: commandId(hc.stableId('erase-vocab-deck', hc.clientRequest(input.requestId))),
        root: factId(deckId),
        expectedRev: input.expectedRev,
      },
      async tx => {
        const plan = await eraseVocabDeckPlan(tx, deckId, input.expectedRev as number);
        hasMedia = plan.hasMedia;
        return plan;
      },
      async () => {
        if (hasMedia) await vocabObjects.erase(deckId);
        await purgeTtsCache();
      },
      hc.teachingErasure,
    );
  };
  const readMedia = async (
    deckId: string,
    mediaKey: string,
    res: { writeHead(status: number, headers: Record<string, string | number>): { end(bytes: Buffer): unknown } },
  ) => {
    const manifest = await host.snapshot(async tx => {
      const fact = await storageFact(tx, deckId);
      return fact?.type === vocabDeckType ? vocabDeck(fact.value).mediaManifest.find(media => media.key === mediaKey) : undefined;
    });
    if (!manifest) throw fail(404, '这份媒体不存在或已删除。');
    const bytes = await vocabObjects.readPage(deckId, manifest.page, { sha256: manifest.sha256, size: manifest.size }).catch(() => {
      throw fail(404, '这份媒体不存在或已删除。');
    });
    res
      .writeHead(200, {
        'Content-Type': manifest.mediaType,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
        'Content-Length': bytes.length,
      })
      .end(bytes);
  };
  return {
    mark,
    unmark,
    complete,
    overview,
    queue,
    card,
    session,
    encounter,
    previewImport,
    commitImport,
    updateDeck,
    eraseDeck,
    readMedia,
    routes(kit: hc.StudioRouteKit) {
      kit.get('/api/memorize/overview', (_p, url) => overview(url.searchParams));
      kit.get('/api/memorize/card', (_p, url) => card(parseUlid(url.searchParams.get('id'), '标词记录无效。')));
      kit.get('/api/memorize/session', (_p, url) => session(url.searchParams));
      kit.offline('/api/memorize/marks', mark, 201);
      kit.offline('/api/memorize/marks/withdraw', unmark);
      kit.offline('/api/memorize/complete', complete);
      kit.offline('/api/memorize/encounter', encounter);
      kit.offline('/api/memorize/import/commit', commitImport, 201);
      kit.raw('POST', '/api/memorize/import/preview', previewImport);
      kit.raw('PATCH', '/api/memorize/decks/:ulid', async (req, res, [id]) => {
        const body = await hc.readJsonBody(req);
        hc.sendJson(res, 200, await updateDeck(id!, body, typeof body.deletionWatermark === 'string' ? body.deletionWatermark : undefined));
      });
      kit.raw('DELETE', '/api/memorize/decks/:ulid', async (req, res, [id]) =>
        hc.sendJson(res, 200, { erased: true, ...(await eraseDeck(id!, await hc.readJsonBody(req))) }),
      );
      kit.raw('GET', '/api/memorize/decks/:ulid/media/:seg', (_req, res, [id, key]) => {
        const decoded = anki.safeVocabMediaKey(key!);
        if (decoded === undefined) throw fail(400, '媒体标识无效。');
        return readMedia(id!, decoded, res);
      });
    },
  };
}
