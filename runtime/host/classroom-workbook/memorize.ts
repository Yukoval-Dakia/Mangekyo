import type { IncomingMessage, ServerResponse } from 'node:http';
import * as anki from '@mangekyo/executor-document-extraction/anki';
import { resolveIntakeDataDir } from '@mangekyo/executor-document-extraction/original';
import { createPythonDeriverHost, type PythonDeriverHost } from '../../../executors/python-deriver/host.ts';
import {
  commandId,
  factId,
  type CommandHooks,
  type Db,
  type DbTransaction,
  type FactId,
  type Json,
  type ReadContext,
  type ReadTransaction,
} from '../../../kernel/src/host-api.ts';
import { eraseOriginal } from '../../../kernel/src/lifecycle.ts';
import { workerStorage } from '../../../kernel/src/schema.ts';
import { factSubmittedAt, todaySettings } from '../../../modules/activity/today-values.ts';
import { readFrozenQuestionText, readSubmittedFeedback } from '../../../modules/activity/workbook-study-source.ts';
import { readMistakeCrystals } from '../../../modules/companion/mistake-crystal-read.ts';
import { importVocabDeckCommand, updateVocabDeckCommand, vocabDeck, vocabDeckType } from '../../../modules/content/views/vocab-deck.ts';
import { eraseVocabDeckPlan } from '../../../modules/learner/memorize-erasure.ts';
import * as memRead from '../../../modules/learner/memorize-read.ts';
import type { AnswerReader } from '../../../modules/learner/study-mark-read.ts';
import {
  markStudyText,
  openStudyMarkForWrite,
  StudyMarkUnavailable,
  withdrawStudyMark,
  type StudyReaders,
} from '../../../modules/learner/study-mark.ts';
import { arr, rec, str, ULID_RE } from '../../../modules/learner/views/mastery.ts';
import { collectSingleConceptFaultWitnesses, type FlowGraphSnapshot } from '../../../modules/learner/views/record-flow.ts';
import type { CognitionOutput } from '../../../modules/learner/views/retention.ts';
import { recordVocabEncounterCommand, vocabEncounterId, vocabEncounterInput } from '../../../modules/learner/views/vocab-encounter.ts';
import { projectFaultMicrocardDrips } from '../../../modules/plan/asymmetric-recipe.ts';
import {
  collectCompressionInputs, compressionGapDays, projectCompressionReceipt, resolveCompressionOutcome,
} from '../../../modules/plan/fire-compression.ts';
import { computeFireCredit } from '../../../modules/plan/fire-credit.ts';
import { composeMemorizeSession } from '../../../modules/plan/vocab-deck-practice.ts';
import * as hc from '../core/index.ts';
import { purgeTtsCache } from '../knowledge/tts-route.ts';
import { isPositiveInt, optionalFact, readRevokedDripIds } from './shared.ts';

const fail = (status: number, message: string) => new hc.RequestError(status, message);
const memorizeUlid = (value: unknown, message = '标词记录无效。'): string => {
  if (typeof value !== 'string' || !ULID_RE.test(value)) throw fail(400, message);
  return value;
};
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
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw fail(400, '队列数量无效。');
  return limit;
};

function extractMemorizeFlowContext(snap: FlowGraphSnapshot) {
  const conceptTitles = new Map<string, string>();
  const attemptPaperIds = new Map<string, string>();
  const latestByPaperItem = new Map<string, { attemptId: string; itemId: string; submittedAt: string; pending: boolean }>();
  let [texts, stems, graphTitles] = ['', '', ''];
  for (const [id, fact] of snap.factsById) {
    const data = rec(fact.data);
    const title = str(data.title) || str(data.name);
    if (title) conceptTitles.set(id, title);
    if (fact.type === 'activity.textMaterial' && texts.length < 2000) {
      const body = str(data.text);
      if (body) texts += `\n${body.slice(0, 2000)}`;
    } else if (fact.type === 'activity.workbookPaper' && stems.length < 2000) {
      for (const rawQ of arr(data.questions)) {
        const prompt = str(rec(rawQ).prompt);
        if (prompt && stems.length < 2000) stems += `\n${prompt.slice(0, 400)}`;
      }
    } else if ((fact.type === 'content.asset' || fact.type === 'content.textbookPage') && title && graphTitles.length < 2000) {
      graphTitles += `\n${title}`;
    }
    if (fact.type !== 'activity.workbookAttempt') continue;
    const paperId = str(data.paperId);
    if (paperId) attemptPaperIds.set(id, paperId);
    const submittedAt = typeof data.submittedAt === 'string' ? data.submittedAt : '';
    for (const raw of arr(data.feedback)) {
      const fb = rec(raw);
      const itemId = typeof fb.questionId === 'string' ? fb.questionId : '';
      const result = typeof fb.result === 'string' ? fb.result : '';
      if (!itemId || !result) continue;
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
  const contextHits = [texts.slice(0, 2000).trim(), stems.slice(0, 2000).trim(), graphTitles.slice(0, 2000).trim()].filter(Boolean);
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
  const stagingRoot = resolveIntakeDataDir() + '/vocab-staging';
  anki.scheduleVocabStagingSweep(stagingRoot);
  const owner = async () => `studio:${await workerStorage(db)}`;
  const vocabObjects = hc.openIntakeObjects(db, { maximumPages: 512, decode: anki.vocabMediaMetadata });
  const storage = (tx: ReadTransaction) => host.read(tx, 'storage');
  const teaching = (tx: ReadTransaction) => host.read(tx, hc.purpose);
  const answerOf =
    (tx: ReadTransaction): AnswerReader =>
    (attemptId, questionId) =>
      readSubmittedFeedback(storage(tx), attemptId, questionId);
  const questionSource = (tx: ReadTransaction) => readFrozenQuestionText.bind(undefined, tx, storage(tx), teaching(tx));
  const readers = (tx: ReadTransaction): StudyReaders => ({
    material: teaching(tx),
    question: { fact: storage(tx).fact, questionSource: questionSource(tx) },
  });
  const storageFact = (tx: ReadTransaction, id: string) => optionalFact(storage(tx), factId(id));
  const run = async (tx: DbTransaction, plan: { type: string; id: string; input: unknown }, requestId: string, watermark?: string) => {
    const handler = host.boundHandler(await modules(), hooks, tx, {
      bindCommandRead: (inner: DbTransaction, _req: unknown, base: ReadContext) => ({ ...base, questionSource: questionSource(inner) }),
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
      let plan: ReturnType<typeof memRead.prepareStudyMark>;
      try {
        plan = memRead.prepareStudyMark(input);
      } catch (error) {
        throw fail(400, error instanceof Error ? error.message : '标词记录无效。');
      }
      const receipt = await run(tx, plan, key, watermark);
      const written = receipt.wrote[0];
      if (written) return { id: written.id, rev: written.rev };
      const { current } = await openStudyMarkForWrite(storage(tx), plan.id as FactId);
      if (!current) throw new Error('找不到标词回执。');
      return { id: current.ref.id, rev: current.ref.rev };
    });
  const unmark = (input: Record<string, unknown>, watermark?: string) =>
    host.lockedTx(async tx => {
      const plan = memRead.prepareStudyWithdraw(memorizeUlid(input.id));
      return run(tx, plan, reqId(input.requestId), watermark);
    });
  const complete = (input: Record<string, unknown>, watermark?: string) =>
    host.lockedTx(async tx => {
      const key = reqId(input.requestId);
      const { kind, day } = input;
      if (
        kind !== 'personal' ||
        typeof day !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
        !Number.isFinite(Date.parse(day)) ||
        new Date(day).toISOString().slice(0, 10) !== day
      )
        throw fail(400, '回看记录无效。');
      const completion = { kind, id: memorizeUlid(input.id), day } as const;
      const plan = await memRead.prepareMemorizeCompletion(tx, readers(tx), teaching(tx), answerOf(tx), completion);
      if (plan === null) throw fail(404, '这条原句当前无法回看。');
      if (plan) await run(tx, plan, key, watermark);
      return { completed: true };
    });
  const card = (id: string) =>
    host.snapshot(async tx => {
      const found = await memRead.readMemorizeOccurrence(tx, readers(tx), answerOf(tx), id);
      if (!found) throw fail(404, '这处原句当前无法回看。');
      return found;
    });
  const overview = (params: URLSearchParams) =>
    host.snapshot(tx =>
      memRead.readMemorizeOverview(
        tx,
        readers(tx),
        teaching(tx),
        answerOf(tx),
        dayOf(params),
        limitOf(params.get('limit'), 8),
        storage(tx),
        { derive: deriveMemorizeCognition, asOf: new Date().toISOString() },
      ),
    );
  const queue = (params: URLSearchParams) =>
    host.snapshot(tx =>
      memRead.readMemorizeQueue(tx, readers(tx), teaching(tx), answerOf(tx), dayOf(params), params.get('deck'), limitOf(params.get('size'), 20), {
        derive: deriveMemorizeCognition,
        asOf: new Date().toISOString(),
      }),
    );
  const session = (params: URLSearchParams) =>
    host.snapshot(async tx => {
      const day = dayOf(params);
      const deckId = params.get('deck');
      const plan = params.get('plan') ?? undefined;
      const queryHits = [...params.getAll('contextHit'), ...params.getAll('contextHits')]
        .flatMap(v => v.split('\n'))
        .map(v => v.trim())
        .filter(Boolean);
      const found = await memRead.readMemorizeSessionRows(tx, readers(tx), storage(tx), answerOf(tx), {
        deckId,
        derive: deriveMemorizeCognition,
        asOf: new Date().toISOString(),
      });
      if (!found) throw fail(404, '这本词书不存在或已删除。');
      const confusableMap = await memRead.readMemorizeConfusableMap(tx, teaching(tx));
      let rows = found.rows;
      let flowHits: readonly string[] = [];
      if (!deckId || deckId === 'personal') {
        const [revokedIds, { snap }, { crystals }] = await Promise.all([
          readRevokedDripIds(tx),
          hc.loadAuthorizedRecordFlowSnapshot(tx, { purpose: hc.purpose }),
          readMistakeCrystals(tx, () => true),
        ]);
        const { faultWitnesses, conceptTitles, attemptPaperIds, contextHits: snapHits } = extractMemorizeFlowContext(snap);
        flowHits = snapHits;
        rows = memRead.mergeMistakeMicrocardRows(rows, {
          drips: projectFaultMicrocardDrips(faultWitnesses, { maxDrips: 4, revokedIds }),
          revokedIds,
          confusableMap,
          conceptTitles,
          attemptPaperIds,
          crystals: crystals.map(({ fact, value }) => ({
            id: fact.ref.id,
            conceptId: value.conceptId,
            patternKey: value.patternKey,
            rule: value.rule,
            sourceIds: value.sourceRefs.map(r => r.id),
          })),
        });
      }
      const contextHits = [...queryHits, ...(plan === 'today' ? flowHits : [])];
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
      let encounterData: ReturnType<typeof vocabEncounterInput>;
      try {
        encounterData = vocabEncounterInput({ ...input, requestKey, createdAt: new Date().toISOString() });
      } catch (error) {
        throw fail(400, error instanceof Error ? error.message : '记忆记录无效。');
      }
      const id = vocabEncounterId(encounterData.requestKey);
      if (!(await optionalFact(teaching(tx), id)))
        await run(tx, { type: recordVocabEncounterCommand, id, input: encounterData }, requestKey, watermark);
      let stabilizedCardCount: number | undefined;
      if (encounterData.dripId) {
        const microOutcome =
          encounterData.signal.outcome === 'correct' && !encounterData.signal.hintUsed
            ? 'correct'
            : encounterData.signal.outcome === 'correct'
              ? 'partial'
              : 'incorrect';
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
      const value = (await memRead.readVocabEncounterSchedules(tx, { derive: deriveMemorizeCognition, asOf: encounterData.createdAt })).get(
        encounterData.key,
      );
      let compressionReceipt: ReturnType<typeof projectCompressionReceipt> | undefined;
      if (encounterData.conceptId && encounterData.signal.outcome === 'correct' && !encounterData.signal.hintUsed) {
        const { snap } = await hc.loadAuthorizedRecordFlowSnapshot(tx, { purpose: hc.purpose }).catch(() => ({ snap: null }));
        if (snap) {
          const conceptLabels = new Map<string, string>();
          let latestSubmittedAt = '';
          for (const [fid, fact] of snap.factsById) {
            const data = rec(fact.data);
            const title = str(data.title) || str(data.name) || str(data.canonicalName);
            if (title) conceptLabels.set(fid, title);
            if (fact.type !== 'activity.workbookAttempt' && fact.type !== 'activity.studyRecord') continue;
            const submittedAt = factSubmittedAt(fact.data);
            if (submittedAt !== undefined && submittedAt > latestSubmittedAt) latestSubmittedAt = submittedAt;
          }
          const { edges } = collectCompressionInputs(
            [...snap.factsById.values()].map(f => ({ id: f.id, type: f.type, data: f.data })),
            [],
          );
          const motifConceptId = encounterData.conceptId;
          const labels = Object.fromEntries(conceptLabels);
          const gapMs = latestSubmittedAt ? Date.parse(encounterData.createdAt) - Date.parse(latestSubmittedAt) : 0;
          const coveredIds = gapMs >= compressionGapDays * 86_400_000
            ? edges
                .filter(e =>
                  e.verified &&
                  ((e.kind !== 'encompasses' && e.toConceptId === motifConceptId) || (e.kind === 'encompasses' && e.fromConceptId === motifConceptId)))
                .map(e => (e.kind === 'encompasses' ? e.toConceptId : e.fromConceptId))
            : [];
          if (coveredIds.length) {
            const coveredPrereqIds = [...new Set(coveredIds)].sort();
            const resolution = resolveCompressionOutcome({
              selection: { motifConceptId, coveredPrereqIds, coveredCount: coveredPrereqIds.length, leverageScore: 0, badgeLabel: '', minMinutes: 3 },
              edges, nodes: [], outcome: 'correct', helpLevel: 'independent',
              submissionId: vocabEncounterId(encounterData.requestKey), stepIds: [encounterData.key],
              conceptLabels: labels,
            });
            if (resolution.kind === 'credit') {
              const receipt = projectCompressionReceipt(computeFireCredit(resolution.fireInput));
              if (receipt && receipt.stabilizedCount >= 2) compressionReceipt = receipt;
            }
          }
        }
      }
      return {
        key: encounterData.key,
        level: value?.level ?? 0,
        dueDay: value?.dueDay ?? encounterData.day,
        ...(encounterData.conceptId ? { conceptId: encounterData.conceptId } : {}),
        ...(encounterData.dripId ? { dripId: encounterData.dripId } : {}),
        ...(stabilizedCardCount !== undefined ? { stabilizedCardCount } : {}),
        ...(compressionReceipt ? { compressionReceipt } : {}),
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
      const receipt = await run(
        tx,
        {
          type: updateVocabDeckCommand,
          id: deckId,
          input: {
            deckId,
            expectedRev: input.expectedRev,
            ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
            ...(input.title === undefined ? {} : { title: input.title }),
          },
        },
        hc.clientRequest(input.requestId),
        watermark,
      );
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
      kit.get('/api/memorize/card', (_p, url) => card(memorizeUlid(url.searchParams.get('id'))));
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
