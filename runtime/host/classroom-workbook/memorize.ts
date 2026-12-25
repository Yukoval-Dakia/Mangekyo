import { alignMemorizeEntryKind, classifyMemorizeDeck, parseMemorizeDeckKind } from '@mangekyo/contracts';
import { refreshCatalog } from '../core/catalog-recovery.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as anki from '@mangekyo/executor-document-extraction/anki';
import { resolveIntakeDataDir } from '@mangekyo/executor-document-extraction/original';
import { createPythonDeriverHost, type PythonDeriverHost } from '@mangekyo/python-deriver';
import {
  commandId,
  eraseOriginal,
  factId,
  isFactMemoryHeld,
  LifecycleError,
  listFactIds,
  listLiveFactRows,
  snapshotFactReaders,
  workerStorage,
  type CommandHooks,
  type Db,
  type DbTransaction,
  type FactRef,
  type Json,
  type ReadContext,
  type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { factSubmittedAt } from '@mangekyo/module-activity/views/today-values';
import { workbookStudyReaders } from '@mangekyo/module-activity/views/workbook-study-source';
import { learnerMisconceptions, readMisconceptions } from '../knowledge/misconceptions.ts';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { importVocabDeckCommand, updateVocabDeckCommand, vocabDeck, vocabDeckType } from '@mangekyo/module-content/views/vocab-deck';
import studyMark from '@mangekyo/module-learner/facts/study-mark';
import vocabEncounter from '@mangekyo/module-learner/facts/vocab-encounter';
import { eraseVocabDeckPlan } from '@mangekyo/module-learner/views/memorize-erasure';
import * as memRead from '@mangekyo/module-learner/views/memorize-read';
import { markStudyText, readCurrentStudyMark, studyMarkId, withdrawStudyMark } from '@mangekyo/module-learner/views/study-mark-values';
import { StudyMarkUnavailable } from '@mangekyo/module-learner/views/study-mark';
import { arr, rec, str } from '@mangekyo/module-learner/views/mastery';
import {
  collectSingleConceptFaultWitnesses, FLOW_DERIVATION_SLOT_TYPES, type FlowGraphSnapshot,
} from '@mangekyo/module-learner/views/record-flow';
import {
  recordVocabEncounterCommand, vocabEncounterId, vocabEncounterType, vocabScheduleKey, type VocabEncounter,
} from '@mangekyo/module-learner/views/vocab-encounter';
import { projectFaultMicrocardDrips } from '@mangekyo/module-plan/views/asymmetric-recipe';
import {
  collectCompressionInputs, compressReviewCards, projectCompressionReceipt, resolveCompressionOutcome, selectCompressionMotif,
} from '@mangekyo/module-plan/views/fire-compression';
import { computeFireCredit } from '@mangekyo/module-plan/views/fire-credit';
import {
  assessScheduleBacklog, composeMemorizeSession, resolveMemorizeCarryoverCards,
} from '@mangekyo/module-plan/views/vocab-deck-practice';
import { todaySettings } from '../core/activity-requests.ts';
import * as hc from '../core/index.ts';
import { readVocabSchedules, todayVocabularyTitles } from '../knowledge/organizer.ts';
import { vocabularyPaperStems, vocabularyReader, vocabularyTexts, vocabularyTitleAllowed } from '../knowledge/source-read.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { permittedMaterialIds } from '../core/learning-materials.ts';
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
const revisitKeysOf = (params: URLSearchParams): readonly string[] => {
  const seen = new Set<string>();
  for (const raw of params.getAll('revisit')) {
    const key = raw.trim();
    if (!key || key.length > 200 || /[\u0000-\u001f\u007f]/.test(key)) continue;
    seen.add(key);
    if (seen.size >= 24) break;
  }
  return [...seen];
};

async function extractMemorizeFlowContext(
  tx: ReadTransaction, snap: FlowGraphSnapshot, permitted: ReadonlySet<string>, todayTitles?: () => Promise<string>,
) {
  const attemptPaperIds = new Map<string, string>();
  const latestByPaperItem = new Map<string, { attemptId: string; itemId: string; submittedAt: string; pending: boolean }>();
  const texts = todayTitles ? vocabularyTexts(snap.factsById.values(), permitted) : '';
  let hasConcepts = false;
  let stems = '';
  function indexAttempt(id: string, data: Record<string, unknown>) {
    const paperId = str(data.paperId);
    if (paperId) attemptPaperIds.set(id, paperId);
    const submittedAt = typeof data.submittedAt === 'string' ? data.submittedAt : '';
    for (const raw of arr(data.feedback)) {
      const { questionId: itemId, result } = rec(raw);
      if (typeof itemId !== 'string' || !itemId || typeof result !== 'string' || !result) continue;
      const slotKey = `${paperId || id}:${itemId}`;
      const prev = latestByPaperItem.get(slotKey);
      if (prev && prev.submittedAt > submittedAt) continue;
      latestByPaperItem.set(slotKey, { attemptId: id, itemId, submittedAt, pending: result === 'incorrect' || result === 'partial' });
    }
  }
  for (const [id, fact] of snap.factsById) {
    const data = rec(fact.data);
    if (fact.type === 'activity.workbookAttempt') {
      indexAttempt(id, data);
      continue;
    }
    if (!todayTitles) continue;
    if (data.kind === 'concept') hasConcepts = true;
    if (fact.type === 'activity.workbookPaper' && stems.length < 2000) {
      stems += await vocabularyPaperStems(tx, data, () => true, permitted);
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
  const graphTitles = todayTitles && hasConcepts ? await todayTitles() : '';
  const contextHits = [texts, stems, graphTitles].map(text => text.slice(0, 2000).trim()).filter(Boolean);
  return { faultWitnesses, attemptPaperIds, contextHits };
}

function reviewCompression(snap: FlowGraphSnapshot, now: string) {
  let lastOpenedAt = '';
  for (const fact of snap.factsById.values()) {
    if (fact.type !== 'activity.workbookAttempt' && fact.type !== 'activity.studyRecord') continue;
    const at = factSubmittedAt(fact.data);
    if (at && at > lastOpenedAt) lastOpenedAt = at;
  }
  if (!lastOpenedAt) return null;
  const inputs = collectCompressionInputs(snap, now);
  const selection = selectCompressionMotif({ ...inputs, lastOpenedAt, now });
  return selection && { ...inputs, selection };
}

async function reviewTitles(
  snap: FlowGraphSnapshot, read: ReadContext, permitted: ReadonlySet<string>,
  concepts: ReadonlySet<string>, revoked: ReadonlySet<string>,
) {
  const revokedIds = new Set(revoked);
  const conceptTitles = new Map<string, string>();
  for (const id of concepts) {
    const fact = snap.factsById.get(id);
    if (!fact || !await vocabularyTitleAllowed(read, fact, permitted)) {
      revokedIds.add(id);
      continue;
    }
    const data = rec(fact.data);
    const title = str(data.title) || str(data.name);
    if (title) conceptTitles.set(id, title);
  }
  return { revokedIds, conceptTitles };
}

async function loadEncounterCompression(tx: ReadTransaction, card: VocabEncounter, teaching: ReadContext) {
  const { conceptId, createdAt } = card;
  const stale = () => fail(409, '这张卡已经更新，请刷新后继续。');
  const held = await listMemoryHolds(tx);
  if (!conceptId || held.has(conceptId)) throw stale();
  const { snap } = await hc.loadFlowDirectorySnapshot(tx, {
    purpose: hc.purpose, directory: 'memorize', includeDerivations: FLOW_DERIVATION_SLOT_TYPES,
    excludedIds: held, propagateHolds: true,
  });
  // 旧页面仍可能带着合法的作答机会。入账、重放和同机会竞争均须核对原错题仍可用。
  const permitted = await permittedMaterialIds(tx, snap.factsById.values(), Date.now(), held);
  const { faultWitnesses } = await extractMemorizeFlowContext(tx, snap, permitted);
  const compression = reviewCompression(snap, createdAt);
  const candidates = compression?.selection.motifConceptId === conceptId ? compression.selection.coveredPrereqIds : [];
  const requested = new Set([conceptId, ...candidates]);
  const relevant = faultWitnesses.filter(w => requested.has(w.conceptId));
  const concepts = new Set(relevant.map(w => w.conceptId));
  const batch = snapshotFactReaders(tx)(hc.purpose, () => true);
  await batch.preloadFollowing([...concepts].flatMap(id =>
    arr(rec(snap.factsById.get(id)?.data).basis).length ? [factId(id)] : []));
  const read = vocabularyReader(tx, { ...teaching, fact: batch.fact as ReadContext['fact'] }, permitted);
  const { revokedIds, conceptTitles } = await reviewTitles(snap, read, permitted, concepts, await readRevokedDripIds(tx));
  const rows = memRead.mergeMistakeMicrocardRows([], {
    drips: projectFaultMicrocardDrips(relevant, { maxDrips: concepts.size, revokedIds }), revokedIds, conceptTitles,
  });
  if (!rows.some(row => row.dripId === card.dripId && row.conceptId === conceptId &&
    row.key === card.key && row.lang === card.lang)) throw stale();
  if (compression?.selection.motifConceptId !== conceptId) return null;
  const eligible = new Set(rows.map(row => row.conceptId));
  return { ...compression, nodes: compression.nodes.filter(node => eligible.has(node.conceptId)) };
}

function compressionFeedback(
  compression: NonNullable<ReturnType<typeof reviewCompression>>, { signal, key }: VocabEncounter, submission: FactRef,
) {
  const resolution = resolveCompressionOutcome({
    ...compression, submissionId: submission.id, submissionRev: submission.rev, stepIds: [key],
    outcome: signal.outcome === 'revealed' ? 'partial' : signal.outcome,
    helpLevel: signal.outcome === 'revealed' ? 'solution_seen' : signal.hintUsed ? 'hinted' : 'independent',
  });
  if (resolution.kind === 'fallback') return { compressionFallback: resolution };
  if (resolution.kind !== 'credit') return {};
  const candidates = projectCompressionReceipt(computeFireCredit(resolution.fireInput));
  return candidates ? { compressionCandidates: candidates } : {};
}

let sharedMemorizePythonHost: PythonDeriverHost | undefined;

export function openMemorize(db: Db, hooks: CommandHooks = hc.createStudioCommandHooks(), pythonHost?: PythonDeriverHost) {
  const host = hc.studioHost(db);
  const modules = async () => [await hc.studioModule('learner'), await hc.studioModule('content'), await hc.studioModule('activity')];
  const engine = () => pythonHost ?? (sharedMemorizePythonHost ??= createPythonDeriverHost());
  const schedule = (tx: ReadTransaction, asOf = new Date().toISOString()) => readVocabSchedules(tx, asOf, engine);
  const stagingRoot = resolveIntakeDataDir() + '/vocab-staging';
  anki.scheduleVocabStagingSweep(stagingRoot);
  const owner = async () => `studio:${await workerStorage(db)}`;
  const vocabObjects = hc.openIntakeObjects(db, { maximumPages: 512, decode: anki.vocabMediaMetadata });
  const storage = (tx: ReadTransaction) => host.read(tx, 'storage');
  const teaching = (tx: ReadTransaction) => host.read(tx, hc.purpose);
  const readers = (tx: ReadTransaction, permitted?: ReadonlySet<string>) =>
    workbookStudyReaders(tx, storage(tx), vocabularyReader(tx, teaching(tx), permitted));
  const storageFact = (tx: ReadTransaction, id: string) => optionalFact(storage(tx), factId(id));
  const run = async (tx: DbTransaction, plan: { type: string; id: string; input: unknown }, requestId: string, watermark?: string) => {
    const handler = host.boundHandler(await modules(), hooks, tx, {
      bindCommandRead: (inner: DbTransaction, _req: unknown, base: ReadContext) =>
        ({ ...base, questionSource: readers(inner).question.questionSource }),
    });
    const use = plan.type === markStudyText || plan.type === withdrawStudyMark || plan.type.startsWith('content.') ? 'storage' : hc.purpose;
    const id = hc.stableId(plan.type, plan.id, requestId);
    return handler(hc.endpointCommand(use, plan.type, id, plan.input as Json, watermark)).catch(error => {
      if (error instanceof StudyMarkUnavailable) throw fail({ denied: 403, missing: 404, mismatch: 422 }[error.reason], error.message);
      throw error;
    });
  };
  const mark = (input: Record<string, unknown>, watermark?: string) =>
    host.lockedTx(async tx => {
      const key = reqId(input.requestId);
      if ('withdrawn' in input) throw fail(400, '标词记录无效。');
      const value = hc.parseRequest(() => studyMark.schema.parse(input), '标词记录无效。');
      const id = studyMarkId(value);
      const receipt = await run(tx, { type: markStudyText, id, input: value }, key, watermark);
      const written = receipt.wrote[0];
      if (written) return { id: written.id, rev: written.rev };
      const { current } = await readCurrentStudyMark(storage(tx), id);
      if (!current) throw new Error('找不到标词回执。');
      return { id: current.ref.id, rev: current.ref.rev };
    });
  const unmark = (input: Record<string, unknown>, watermark?: string) =>
    host.lockedTx(async tx => {
      const id = parseUlid(input.id, '标词记录无效。', 'id');
      return run(tx, { type: withdrawStudyMark, id, input: { id } }, reqId(input.requestId), watermark);
    });
  async function occurrence(tx: ReadTransaction, id: string, unavailable: string) {
    const study = readers(tx);
    const found = await memRead.readMemorizeOccurrence(tx, study, study.answer, id);
    if (!found) throw fail(404, unavailable);
    return found;
  }
  const complete = (input: Record<string, unknown>, watermark?: string) =>
    host.lockedTx(async tx => {
      const key = reqId(input.requestId);
      const { kind, day } = input;
      if (kind !== 'personal' || typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)
        || new Date(day).toJSON()?.slice(0, 10) !== day)
        throw fail(400, '回看记录无效。');
      const { id, rev, mark } = await occurrence(tx, parseUlid(input.id, '标词记录无效。', 'id'), '这条原句当前无法回看。');
      await run(tx, {
        type: 'learner.completeStudyMark', id: `${id}:${rev}:${day}`,
        input: { cueId: id, cueRev: rev, day, materialId: mark.kind === 'material' ? mark.materialId : mark.paperId },
      }, key, watermark);
      return { completed: true };
    });
  const card = (id: string) => host.snapshot(tx => occurrence(tx, id, '这处原句当前无法回看。'));
  const overview = (params: URLSearchParams) =>
    host.snapshot(async tx => {
      const study = readers(tx);
      const day = dayOf(params);
      const limit = limitOf(params.get('limit'), 8);
      const { schedules } = await schedule(tx);
      const [personal, decks, activeRows] = await Promise.all([
        memRead.readDeckCards(tx, study, teaching(tx), study.answer, day, limit),
        memRead.readVocabDecks(tx, storage(tx), day, schedules),
        memRead.readMemorizeSessionRows(tx, study, storage(tx), study.answer, null),
      ]);
      // MAN-122：积压态只按当前启用范围内的词卡评估并仅下发「是否生效 + 可救条数」，原始逾期总数始终留在宿主内。
      const activeKeys = new Set((activeRows?.rows ?? []).map(vocabScheduleKey));
      const backlog = assessScheduleBacklog(schedules, day, activeKeys);
      return { day, personal, decks, ...(backlog.active ? { backlog } : {}) };
    });
  const queue = (params: URLSearchParams) =>
    host.snapshot(tx => {
      const study = readers(tx);
      return memRead.readMemorizeQueue(
        tx, study, teaching(tx), study.answer, dayOf(params), params.get('deck'), limitOf(params.get('size'), 20),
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
      const asOf = new Date().toISOString();
      const held = !deckId || deckId === 'personal' ? await listMemoryHolds(tx) : undefined;
      const reviewSnapshot = held
        ? (await hc.loadFlowDirectorySnapshot(tx, {
          purpose: hc.purpose,
          directory: 'memorize',
          includeDerivations: FLOW_DERIVATION_SLOT_TYPES,
          excludedIds: held, propagateHolds: true,
        })).snap : undefined;
      const permitted = reviewSnapshot && await permittedMaterialIds(
        tx, reviewSnapshot.factsById.values(), Date.parse(asOf), held,
      );
      const snapshots = snapshotFactReaders(tx);
      const local = snapshots('storage', () => true);
      const teachingBatch = snapshots(hc.purpose, () => true);
      const stored = { ...storage(tx), fact: local.fact as ReadContext['fact'] };
      const taught = { ...teaching(tx), fact: teachingBatch.fact as ReadContext['fact'] };
      const study = workbookStudyReaders(tx, stored, vocabularyReader(tx, taught, permitted));
      const found = await memRead.readMemorizeSessionRows(tx, study, stored, study.answer, deckId);
      if (!found) throw fail(404, '这本词书不存在或已删除。');
      const { schedules, stoppingSignal } = await schedule(tx, asOf);
      await teachingBatch.preloadFollowing(await listFactIds(tx, { types: [knowledgeEdgeType], purpose: hc.purpose }));
      const confusableMap = await memRead.readMemorizeConfusableMap(tx, study.material);
      let rows = found.rows;
      if (reviewSnapshot && permitted && held) {
        const scope = [...reviewSnapshot.factsById].flatMap(([id, fact]) =>
          rec(fact.data).kind === 'concept' && !held.has(id) ? [id] : []);
        // 只有今日标题还需要同快照的 C5 全局证据。其他会话只读各概念的根及跨概念替代记录。
        const causes = plan === 'today' ? learnerMisconceptions(tx, held) : undefined;
        const [revoked, { items: crystals }] = await Promise.all([
          readRevokedDripIds(tx),
          scope.length ? readMisconceptions(tx, causes ?? (() => true), scope, { held, scopeRootsToConcepts: !causes })
            : { items: [] },
        ]);
        const titles = plan === 'today'
          ? () => todayVocabularyTitles(
            tx, asOf, todaySettings(params, asOf).timeZone, study.material, permitted, held, causes,
          )
          : undefined;
        const { faultWitnesses, contextHits: hits, ...context } = await extractMemorizeFlowContext(tx, reviewSnapshot, permitted, titles);
        contextHits.push(...hits);
        // 仅复核微卡实际依赖的概念。受限时连同旧错因携带的备用标题一起排除。
        const concepts = new Set([...faultWitnesses.map(w => w.conceptId), ...crystals.map(c => c.value.conceptId)]);
        const titlesWithBasis = [...concepts].flatMap(id =>
          arr(rec(reviewSnapshot.factsById.get(id)?.data).basis).length ? [factId(id)] : []);
        await teachingBatch.preloadFollowing(titlesWithBasis);
        const { revokedIds, conceptTitles } = await reviewTitles(reviewSnapshot, study.material, permitted, concepts, revoked);
        rows = memRead.mergeMistakeMicrocardRows(rows, {
          drips: projectFaultMicrocardDrips(faultWitnesses, { maxDrips: 4, revokedIds }),
          revokedIds, conceptTitles,
          confusableMap,
          ...context,
          crystals: crystals.map(({ value }) => ({
            id: value.id,
            conceptId: value.conceptId,
            patternKey: value.patternKey,
            rule: value.rule,
            sourceIds: value.sourceRefs.map(r => r.id),
          })),
        });
      }
      const cards = composeMemorizeSession(rows, schedules, day, limitOf(params.get('size'), 8), {
        confusableMap,
        ...(contextHits.length ? { contextHits } : {}),
        ...(plan ? { plan } : {}),
      });
      const compression = reviewSnapshot && cards.some(card => card.conceptId) && reviewCompression(reviewSnapshot, asOf);
      const selectedCards = compression ? compressReviewCards(cards, compression.selection) : cards;
      const revisit = revisitKeysOf(params);
      const carryover = revisit.length
        ? resolveMemorizeCarryoverCards(rows, schedules, revisit, { confusableMap })
        : [];
      const targetByKey = new Map<string, (typeof selectedCards)[number]>();
      for (const card of [...selectedCards, ...carryover]) {
        if (!targetByKey.has(card.key)) targetByKey.set(card.key, card);
      }
      const versionIds = [...targetByKey.values()].flatMap(card => [card.deckId, card.conceptId, ...card.backtrace ?? []]);
      await local.preloadFollowing(versionIds.flatMap(id => id ? [factId(id)] : []));
      const versionCache = new Map<string, string | null>();
      const factVersion = async (id: string) => {
        if (versionCache.has(id)) return versionCache.get(id) ?? null;
        const snap = await optionalFact(stored, factId(id));
        const value = snap ? `${snap.ref.rev}:${snap.accessEpoch}` : null;
        versionCache.set(id, value);
        return value;
      };
      const cardVersionOf = async (card: (typeof cards)[number]) => {
        const parts: string[] = [];
        if (card.deckId) {
          const v = await factVersion(card.deckId);
          if (v) parts.push(`deck:${card.deckId}@${v}`);
        }
        if (card.conceptId) {
          const v = await factVersion(card.conceptId);
          if (v) parts.push(`concept:${card.conceptId}@${v}`);
        }
        for (const refId of card.backtrace ?? []) {
          const v = await factVersion(refId);
          if (v) parts.push(`ref:${refId}@${v}`);
        }
        return parts.length ? parts.join('|') : undefined;
      };
      const holdRead = stored;
      const isHeldId = (id: string) =>
        hc.ulidExact.test(id) ? isFactMemoryHeld(holdRead, factId(id)) : Promise.resolve(true);
      const latestByKey = new Map<string, {
        readonly deckId?: string; readonly conceptId?: string;
        readonly summary: {
          readonly day: string; readonly outcome: VocabEncounter['signal']['outcome'];
          readonly opportunity?: string; readonly requestId?: string;
        };
      }>();
      for (const key of revisit) {
        const target = targetByKey.get(key);
        if (!target) continue;
        const [latest] = await listLiveFactRows(tx, {
          types: [vocabEncounterType], purpose: 'teaching', jsonField: ['key', key],
          jsonClauses: target.deckId ? [{ field: 'deckId', op: 'eq', value: target.deckId }]
            : [{ field: 'deckId', op: 'inOrMissing', values: [] }],
          order: 'created_desc', limit: 1,
        });
        const enc = latest?.type === vocabEncounterType ? latest.data as VocabEncounter | undefined : undefined;
        if (!latest || enc?.key !== key || !enc.signal || typeof enc.day !== 'string') continue;
        if (enc.deckId !== target.deckId || enc.conceptId !== target.conceptId) continue;
        if (enc.lang !== target.lang || enc.signal.sourceOrigin !== target.origin) continue;
        if (target.mode === 'recall' && enc.signal.taskMode !== 'recall') continue;
        if (await isFactMemoryHeld(holdRead, latest.id)) continue;
        if (enc.conceptId && await isHeldId(enc.conceptId)) continue;
        if (enc.deckId && await isHeldId(enc.deckId)) continue;
        latestByKey.set(key, {
          ...(enc.deckId ? { deckId: enc.deckId } : {}),
          ...(enc.conceptId ? { conceptId: enc.conceptId } : {}),
          summary: {
            day: enc.day,
            outcome: enc.signal.outcome,
            ...(enc.opportunity ? { opportunity: enc.opportunity } : {}),
            ...(enc.requestId ? { requestId: enc.requestId } : {}),
          },
        });
      }
      const decorate = async (list: readonly (typeof cards)[number][], includeLatest: boolean) =>
        Promise.all(list.map(async card => {
          const cardVersion = await cardVersionOf(card);
          const hit = includeLatest ? latestByKey.get(card.key) : undefined;
          const latestEncounter = hit && hit.deckId === card.deckId && hit.conceptId === card.conceptId
            ? hit.summary : undefined;
          return {
            ...card,
            ...(cardVersion ? { cardVersion } : {}),
            ...(latestEncounter ? { latestEncounter } : {}),
          };
        }));
      const decoratedCards = await decorate(selectedCards, revisit.length > 0);
      const first = decoratedCards[0];
      const targets = compression && first?.conceptId === compression.selection.motifConceptId && first.dripId && !first.deckId
        ? decoratedCards.filter(card => card.dripId && !card.deckId && card.conceptId &&
          compression.selection.coveredPrereqIds.includes(card.conceptId) &&
          decoratedCards.filter(other => other.conceptId === card.conceptId).length === 1)
        : [];
      const sessionCards = first && targets.length
        ? [{ ...first, compressionTargets: targets.map(({ key, conceptId, dripId }) => ({ key, conceptId, dripId })) },
          ...decoratedCards.slice(1)]
        : decoratedCards;
      const revisitCards = revisit.length ? await decorate(carryover, true) : undefined;
      return {
        cards: sessionCards,
        ...(revisitCards ? { revisitCards } : {}),
        day,
        source: found.source,
        ...(stoppingSignal ? { stoppingSignal } : {}),
      };
    });
  const encounter = (input: Record<string, unknown>, watermark?: string) =>
    host.lockedTx(async tx => {
      const requestKey = reqId(input.requestId);
      const data = hc.parseRequest(
        () => vocabEncounter.schema.parse({ ...input, createdAt: new Date().toISOString() }), '记忆记录无效。',
      );
      const clientKey = hc.clientRequest(requestKey);
      const id = vocabEncounterId(clientKey);
      const existing = await optionalFact(teaching(tx), id);
      let recorded = existing ? vocabEncounter.schema.parse(existing.value) : data;
      const locked = !existing && data.opportunity
        ? await listLiveFactRows(tx, {
          types: [vocabEncounterType], purpose: 'teaching', jsonField: ['opportunity', data.opportunity], limit: 1,
        }).then(rows => rows.find(row => row.type === vocabEncounterType))
        : undefined;
      if (locked) recorded = vocabEncounter.schema.parse(locked.data);
      if (vocabScheduleKey(recorded) !== vocabScheduleKey(data)) throw fail(409, '这次作答与卡片不符，请重新取卡。');
      if (!existing && !locked) {
        const opportunity = await memRead.readMemorizeOpportunity(tx, data);
        if (!opportunity || data.opportunity && opportunity !== data.opportunity)
          throw fail(409, '这张卡已经更新，请刷新后继续。');
      }
      const encounterData = { ...recorded, requestKey: clientKey };
      const current = encounterData.dripId && !encounterData.deckId
        ? await loadEncounterCompression(tx, encounterData, teaching(tx)) : null;
      const compression = locked ? null : current;
      let submission = existing?.ref;
      if (!existing && !locked) {
        const receipt = await run(tx, { type: recordVocabEncounterCommand, id, input: encounterData }, requestKey, watermark);
        submission = receipt.wrote.find(ref => ref.id === id);
      }
      const feedback = compression && submission ? compressionFeedback(compression, encounterData, submission) : {};
      const stabilizedCardCount = recorded.dripId
        ? memRead.countStabilizedDripEncounters([recorded]).get(recorded.dripId) ?? 0 : undefined;
      const { schedules } = await schedule(tx, encounterData.createdAt);
      const value = schedules.get(vocabScheduleKey(encounterData));
      return {
        ...feedback,
        ...(locked ? { converged: true } : {}),
        ...(encounterData.requestId ? { requestId: encounterData.requestId } : {}),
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
    const requestedKind = input.deckKind === undefined
      ? staged.result.deckKind
      : parseMemorizeDeckKind(input.deckKind);
    if (input.deckKind !== undefined && !requestedKind) throw fail(400, '卡包类型无效。');
    const entries = requestedKind === 'qa' || requestedKind === 'vocab'
      ? staged.result.entries.map(entry => ({ ...entry, kind: alignMemorizeEntryKind(entry.kind, requestedKind)! }))
      : staged.result.entries;
    const deckKind = classifyMemorizeDeck(entries, requestedKind);
    const commandInput = {
      deckId,
      lang: staged.result.lang,
      deckKind,
      entries,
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
  const eraseDeck = async (deckId: string, input: Record<string, unknown>) => {
    const { expectedRev } = input;
    if (!isPositiveInt(expectedRev) || input.confirmed !== true) throw fail(400, '删除确认无效。');
    let hasMedia = true;
    const receipt = await eraseOriginal(
      db,
      host.scope,
      {
        actor: 'learner',
        confirmed: true,
        requestId: commandId(hc.stableId('erase-vocab-deck', hc.clientRequest(input.requestId))),
        root: factId(deckId),
        expectedRev,
      },
      async tx => {
        const plan = await eraseVocabDeckPlan(tx, deckId, expectedRev);
        if (plan.kind !== 'ready') throw new LifecycleError(plan.kind === 'missing' ? 404 : 409, plan.message);
        hasMedia = plan.hasMedia;
        return plan;
      },
      async () => {
        if (hasMedia) await vocabObjects.erase(deckId);
        await purgeTtsCache();
      },
      hc.teachingErasure,
    );
    refreshCatalog(db, host.scope);
    return receipt;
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
      kit.get('/api/memorize/card', (_p, url) => card(parseUlid(url.searchParams.get('id') ?? undefined, '标词记录无效。', 'id')));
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
