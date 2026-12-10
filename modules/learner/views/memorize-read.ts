import {
  createCommandReadContext, factId, listFactIds, readable, readCurrentFactValues,
  type CanonicalEvidenceSliceV2, type ConceptGraphNodeV2, type EvidenceEventV2,
  type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { vocabDeck, vocabDeckChunkId, vocabDeckType, type VocabDeck, type VocabDeckEntry } from '@mangekyo/module-content/views/vocab-deck';
import { buildCanonicalEvidenceSliceV2 } from './evidence-slice-v2.ts';
import type { CognitionBeliefSummary, CognitionOutput, CognitionStoppingSignal } from './retention.ts';
import {
  addDays, classifyMemorizeCardKind, classifyMemorizeDeck, isVocabScheduleDue, vocabEncounterType, vocabStudyKey,
  type MemorizeCardKind, type MemorizeDeckKind, type MemorizeSourceContext, type SessionRow, type VocabEncounter, type VocabEncounterSchedule,
} from './vocab-encounter.ts';
import { readStudyEntries, readStudyOccurrence, type AnswerReader, type StudyEntry } from './study-mark-read.ts';
import { markStudyText, studyMark, studyMarkId, studyMarkType, withdrawStudyMark } from './study-mark-values.ts';
import type { StudyReaders } from './study-mark.ts';
import { vocabRehearsed } from './vocab-rehearsal.ts';
import { arr, indexBeliefsByKc, rec, str } from './mastery.ts';

export type { MemorizeCardKind, MemorizeSourceContext } from './vocab-encounter.ts';

export type DeckCard = StudyEntry & { readonly kind: 'personal'; readonly title: string; readonly definition?: string };
export type MemorizeSessionRow = SessionRow & {
  readonly kind?: MemorizeCardKind; readonly conceptId?: string; readonly dripId?: string;
  readonly topic?: string; readonly sourceContext?: MemorizeSourceContext; readonly lapseStreak?: number;
};
export type MemorizeScheduleWithLapse = VocabEncounterSchedule;
export type MemorizeCognitionDerive = (slice: CanonicalEvidenceSliceV2) => Promise<CognitionOutput | null>;
export type MemorizeCognitionEncounter = {
  readonly ref: { readonly id: string; readonly rev: number }; readonly value: VocabEncounter; readonly conceptId?: string;
};
export type MemorizeCognitionProjection = { readonly events: readonly EvidenceEventV2[]; readonly nodes: readonly ConceptGraphNodeV2[] };
export type MistakeDripInput = {
  readonly dripId: string; readonly attemptId: string; readonly questionId: string;
  readonly conceptId: string; readonly conceptTitle: string; readonly errorStage: string;
};
export type MistakeCrystalInput = {
  readonly id: string; readonly conceptId: string; readonly patternKey: string;
  readonly rule: string; readonly sourceIds: readonly string[];
};

type ScheduleOpts = { readonly derive?: MemorizeCognitionDerive; readonly asOf?: string };
const CONFUSABLE_EDGE_KINDS = new Set(['contrasts_with', 'confuses_with', 'confusable']);
const STAGE_LABELS: Record<string, string> = {
  reading: '审题漏条件', modeling: '建模错位', execution: '计算/推理失误', strategy: '策略偏差', expression: '表达疏漏',
};
const FORMULA_HINT = /[$=^√∫∑±×÷≤≥≠≈]/;

export const readMemorizeOccurrence = (tx: ReadTransaction, readers: StudyReaders, answer: AnswerReader, id: string) =>
  readStudyOccurrence(tx, readers, id, answer);
export const prepareStudyMark = (input: unknown) => {
  const mark = studyMark(input);
  return { type: markStudyText, id: studyMarkId(mark), input: mark };
};
export const prepareStudyWithdraw = (id: string) => ({ type: withdrawStudyMark, id, input: { id } });

export async function readDeckCards(
  tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader, day: string, limit = 8,
): Promise<readonly DeckCard[]> {
  const personal: DeckCard[] = [];
  for (const entry of await readStudyEntries(tx, readers, answer)) {
    let rehearsed = false;
    for (const item of entry.occurrences) {
      if (await vocabRehearsed(progressRead, item.id, item.rev, day)) {
        rehearsed = true;
        break;
      }
    }
    if (rehearsed) continue;
    personal.push({ kind: 'personal', ...entry, title: entry.head });
    if (personal.length === limit) break;
  }
  return personal;
}

export async function readMemorizeOverview(
  tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader,
  day: string, limit: number, storage?: ReadContext, options?: ScheduleOpts,
) {
  const [personal, decks] = await Promise.all([
    readDeckCards(tx, readers, progressRead, answer, day, limit),
    storage ? readVocabDecks(tx, storage, day, options) : Promise.resolve([]),
  ]);
  return { day, personal, decks };
}

export async function readMemorizeQueue(
  tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader,
  day: string, deckId: string | null, size: number, options?: ScheduleOpts,
) {
  return readMemorizeOverview(tx, readers, progressRead, answer, day, deckId === 'personal' ? size : 8, undefined, options);
}

export async function prepareMemorizeCompletion(
  tx: ReadTransaction, readers: StudyReaders, _progressRead: ReadContext, answer: AnswerReader,
  input: { readonly kind: 'personal'; readonly id: string; readonly day: string },
) {
  const found = await readStudyOccurrence(tx, readers, input.id, answer);
  if (!found) return null;
  return {
    type: 'learner.completeStudyMark', id: `${found.id}:${found.rev}:${input.day}`,
    input: {
      cueId: found.id, cueRev: found.rev, day: input.day,
      materialId: found.mark.kind === 'material' ? found.mark.materialId : found.mark.paperId,
    },
  };
}

async function readVocabDeckBlocks(tx: ReadTransaction, read: ReadContext) {
  const blocks: { id: string; rev: number; deck: VocabDeck; entries: VocabDeckEntry[] }[] = [];
  for (const id of await listFactIds(tx, { types: [vocabDeckType], purpose: 'storage', order: 'created_desc' })) {
    const fact = await readable(() => read.fact(id, { mode: 'following' }));
    if (fact?.type !== vocabDeckType) continue;
    const deck = vocabDeck(fact.value);
    const chunkCount = Math.ceil(deck.entryCount / 200);
    const chunks = await Promise.all(
      Array.from({ length: chunkCount }, (_, index) =>
        readable(() => read.fact(vocabDeckChunkId(String(id), index), { mode: 'following' })),
      ),
    );
    const entries: VocabDeckEntry[] = [];
    for (const chunk of chunks) {
      if (chunk) entries.push(...(chunk.value as { entries: readonly VocabDeckEntry[] }).entries);
    }
    blocks.push({ id: String(id), rev: fact.ref.rev, deck, entries });
  }
  return blocks;
}

function trailingLapses(outcomes: readonly string[]): number {
  let streak = 0;
  for (let i = outcomes.length - 1; i >= 0 && outcomes[i] !== 'correct'; i -= 1) streak += 1;
  return streak;
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = keyOf(item);
    const bucket = map.get(k);
    if (bucket) bucket.push(item);
    else map.set(k, [item]);
  }
  return map;
}

export function deriveLapseStreaks(
  encounters: readonly Pick<VocabEncounter, 'key' | 'createdAt' | 'signal'>[],
): ReadonlyMap<string, number> {
  const streaks = new Map<string, number>();
  for (const [key, list] of groupBy(encounters, e => e.key)) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const streak = trailingLapses(list.map(e => e.signal.outcome));
    if (streak > 0) streaks.set(key, streak);
  }
  return streaks;
}

export function countStabilizedDripEncounters(
  encounters: readonly Pick<VocabEncounter, 'dripId' | 'createdAt' | 'day' | 'signal'>[],
): ReadonlyMap<string, number> {
  const latest = new Map<string, { readonly stamp: string; readonly stabilized: boolean }>();
  for (const enc of encounters) {
    if (!enc.dripId) continue;
    const stamp = enc.createdAt || enc.day;
    const prev = latest.get(enc.dripId);
    if (!prev || stamp >= prev.stamp) {
      latest.set(enc.dripId, { stamp, stabilized: enc.signal.outcome === 'correct' && !enc.signal.hintUsed });
    }
  }
  const counts = new Map<string, number>();
  for (const [dripId, state] of latest) {
    if (state.stabilized) counts.set(dripId, 1);
  }
  return counts;
}

function cognitionLevelFromBelief(belief: CognitionBeliefSummary | undefined, last: VocabEncounter): VocabEncounterSchedule['level'] {
  if (last.signal.outcome !== 'correct') return 0;
  if (!belief || belief.state !== 'observed') return last.signal.hintUsed ? 0 : 1;
  const prob = belief.probability ?? 0.5;
  const sLong = belief.control_state?.s_long ?? 0;
  return prob < 0.45 ? 0 : sLong >= 18 && prob >= 0.85 ? 4 : sLong >= 7 && prob >= 0.75 ? 3 : sLong >= 1.65 && prob >= 0.6 ? 2 : 1;
}

function projectSchedulesFromCognition(
  encounters: readonly MemorizeCognitionEncounter[], cognitionOutput: CognitionOutput | null, asOfDay?: string,
) {
  const beliefByKc = indexBeliefsByKc(cognitionOutput);
  const schedules = new Map<string, VocabEncounterSchedule>();
  for (const [key, list] of groupBy(encounters, e => e.value.key)) {
    list.sort((a, b) => a.value.createdAt.localeCompare(b.value.createdAt) || a.ref.id.localeCompare(b.ref.id));
    const lastEntry = list[list.length - 1]!;
    const last = lastEntry.value;
    const belief = beliefByKc.get(lastEntry.conceptId?.trim() || `vocab:${last.lang}:${last.key}`);
    const cs = belief?.state === 'observed' ? belief.control_state : undefined;
    const dueDay = cs
      ? (cs.r_long < cs.r_mrr ? (asOfDay ?? last.day) : cs.crossing_at ? cs.crossing_at.slice(0, 10) : addDays(last.day, Math.max(1, Math.min(365, Math.round(cs.s_long)))))
      : (last.signal.outcome === 'correct' && !last.signal.hintUsed ? addDays(last.day, 1) : last.day);
    const csFields = cs
      ? { rLong: cs.r_long, rMrr: cs.r_mrr, stabilityDays: cs.s_long, ...(cs.crossing_at ? { crossingAt: cs.crossing_at } : {}) }
      : {};
    schedules.set(key, {
      key, lang: last.lang, level: cognitionLevelFromBelief(belief, last), dueDay,
      lastOutcome: last.signal.outcome, updatedAt: last.createdAt, encounters: list.length,
      lapseStreak: trailingLapses(list.map(e => e.value.signal.outcome)), ...csFields,
    });
  }
  return { schedules, ...(cognitionOutput?.stopping_signal ? { stoppingSignal: cognitionOutput.stopping_signal } : {}) };
}

async function readScheduleState(tx: ReadTransaction, options?: ScheduleOpts) {
  const ids = await listFactIds(tx, { types: [vocabEncounterType], purpose: 'teaching', order: 'created_desc' });
  if (!ids.length) return { schedules: new Map<string, VocabEncounterSchedule>() };
  const byId = new Map((await readCurrentFactValues(tx, ids)).map(row => [row.id, row]));
  const encounters: MemorizeCognitionEncounter[] = [];
  let latestCreatedAt = '';
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    const row = byId.get(ids[i]!);
    const v = row?.value as VocabEncounter | undefined;
    if (row && v && typeof v.key === 'string' && v.signal && typeof v.createdAt === 'string') {
      if (v.createdAt > latestCreatedAt) latestCreatedAt = v.createdAt;
      encounters.push({ ref: { id: row.id, rev: 1 }, value: v, ...(v.conceptId ? { conceptId: v.conceptId } : {}) });
    }
  }
  if (!encounters.length) return { schedules: new Map<string, VocabEncounterSchedule>() };
  const asOf = options?.asOf ?? (latestCreatedAt || new Date().toISOString());
  const effectiveAsOf = latestCreatedAt && asOf < latestCreatedAt ? latestCreatedAt : asOf;
  let output: CognitionOutput | null = null;
  if (options?.derive) {
    const { events, nodes } = projectMemorizeEvidenceForCognition(encounters);
    const slice = buildCanonicalEvidenceSliceV2({
      clock_watermark: '0' as Tick, as_of_at: effectiveAsOf,
      authorization: { purpose: ['teaching'], recipient_id: 'memorize-cognition', inputs: [] },
      concept_graph: { nodes, edges: [] }, events, constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [],
    });
    output = await options.derive(slice).catch(() => null);
  }
  return projectSchedulesFromCognition(encounters, output, effectiveAsOf.slice(0, 10));
}

export const readVocabEncounterSchedules = async (tx: ReadTransaction, options?: ScheduleOpts): Promise<ReadonlyMap<string, VocabEncounterSchedule>> =>
  (await readScheduleState(tx, options)).schedules;

async function readVocabDecks(tx: ReadTransaction, read: ReadContext, day: string, options?: ScheduleOpts) {
  const schedules = await readVocabEncounterSchedules(tx, options);
  return (await readVocabDeckBlocks(tx, read)).map(({ id, rev, deck, entries }) => {
    const deckKind = classifyMemorizeDeck(entries);
    let learned = 0;
    let dueCount = 0;
    for (const e of entries) {
      const s = schedules.get(vocabStudyKey(e.lang, e.head));
      if ((s?.level ?? 0) >= (deckKind === 'qa' ? 2 : 1)) learned += 1;
      if (!s || isVocabScheduleDue(s, day)) dueCount += 1;
    }
    return {
      id, rev, title: deck.title, lang: deck.lang, entryCount: deck.entryCount, mediaCount: deck.mediaCount, enabled: deck.enabled,
      deckKind, learned, dueCount, hasAudio: deck.mediaManifest.some(m => m.kind === 'audio'), hasExamples: entries.some(e => e.example !== undefined),
    };
  });
}

type StudyMarkFactValue = {
  kind?: string; materialId?: string; materialRev?: number; paperId?: string; paperRev?: number;
  key?: string; head?: string; language?: 'en' | 'zh'; withdrawn?: boolean;
};

export async function readVocabPracticeWords(tx: ReadTransaction, read: ReadContext, day: string, options?: ScheduleOpts) {
  const schedules = await readVocabEncounterSchedules(tx, options);
  const teach = createCommandReadContext(tx, 'teaching');
  const words: {
    key: string; head: string; lang: 'en' | 'zh'; origin: 'imported' | 'personal';
    dueLevel?: number; deckKind?: MemorizeDeckKind; deckTitle?: string;
  }[] = [];
  const seenKeys = new Set<string>();
  const pushWord = (
    key: string, head: string, lang: 'en' | 'zh', origin: 'imported' | 'personal',
    extra?: { deckKind?: MemorizeDeckKind; deckTitle?: string },
  ) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    const schedule = schedules.get(key);
    if (schedule && !isVocabScheduleDue(schedule, day)) return;
    words.push({ key, head, lang, origin, ...(schedule ? { dueLevel: schedule.level } : {}), ...extra });
  };
  for (const row of await readCurrentFactValues(tx, await listFactIds(tx, { types: [studyMarkType], purpose: 'teaching' }))) {
    const v = row.value as StudyMarkFactValue;
    if (typeof v.key !== 'string' || typeof v.head !== 'string' || !v.language || v.withdrawn === true) continue;
    if (v.kind === 'material') {
      const ok = v.materialId && v.materialRev && (await readable(() =>
        teach.fact(factId(v.materialId!), { mode: 'pinned', rev: v.materialRev as Revision, requirePurpose: 'teaching' }),
      ));
      if (!ok) continue;
    } else if (v.kind === 'question') {
      const paper = v.paperId && v.paperRev
        ? await readable(() => read.fact(factId(v.paperId!), { mode: 'pinned', rev: v.paperRev as Revision }))
        : undefined;
      const srcId = (paper?.value as { materialId?: string | null } | undefined)?.materialId;
      if (!paper || (srcId && !(await readable(() => teach.fact(factId(srcId), { mode: 'following', requirePurpose: 'teaching' }))))) continue;
    }
    pushWord(vocabStudyKey(v.language, v.key), v.head, v.language, 'personal');
  }
  for (const { deck, entries } of await readVocabDeckBlocks(tx, read)) {
    if (!deck.enabled) continue;
    const deckKind = classifyMemorizeDeck(entries);
    for (const entry of entries) {
      pushWord(vocabStudyKey(entry.lang, entry.head), entry.head, entry.lang, 'imported', { deckKind, deckTitle: deck.title });
    }
  }
  return words;
}

export async function readMemorizeSessionRows(
  tx: ReadTransaction, readers: StudyReaders, read: ReadContext, answer: AnswerReader,
  options: { readonly deckId?: string | null; readonly derive?: MemorizeCognitionDerive; readonly asOf?: string },
): Promise<
  | {
      rows: readonly MemorizeSessionRow[]; schedules: ReadonlyMap<string, MemorizeScheduleWithLapse>;
      stoppingSignal?: CognitionStoppingSignal; source: { kind: string; label: string };
    }
  | undefined
> {
  const blocks =
    options.deckId === 'personal'
      ? []
      : (await readVocabDeckBlocks(tx, read)).filter(b => (options.deckId ? b.id === options.deckId : b.deck.enabled));
  if (options.deckId && options.deckId !== 'personal' && !blocks.length) return undefined;
  const rows = new Map<string, MemorizeSessionRow>();
  const backtraces = new Map<string, readonly string[]>();
  const includePersonal = !options.deckId || options.deckId === 'personal';
  for (const entry of await readStudyEntries(tx, readers, answer)) {
    const first = entry.occurrences[0];
    const key = vocabStudyKey(entry.language, entry.key);
    const trace = entry.occurrences.slice(0, 4).map(o => o.id);
    if (trace.length) backtraces.set(key, trace);
    if (!includePersonal) continue;
    rows.set(key, {
      key, head: entry.head, lang: entry.language, origin: 'personal', gloss: '',
      ...(first
        ? {
            example: first.sentence, backtrace: trace,
            sourceContext: {
              label: first.title || (first.mark.kind === 'question' ? '原题出处' : '学习材料'),
              href: first.mark.kind === 'question' ? `/papers/${first.mark.paperId}` : `/materials/records/${first.mark.materialId}`,
            },
          }
        : {}),
    });
  }
  for (const block of blocks) {
    const audio = new Set(block.deck.mediaManifest.filter(m => m.kind === 'audio').map(m => m.key));
    const deckKind = classifyMemorizeDeck(block.entries);
    for (const entry of block.entries) {
      const key = vocabStudyKey(entry.lang, entry.head);
      const prev = rows.get(key);
      const audioKey = entry.mediaKeys.find(k => audio.has(k)) ?? prev?.audioKey;
      const backtrace = prev?.backtrace ?? backtraces.get(key);
      const phonetic = entry.phonetic ?? prev?.phonetic;
      const example = entry.example ?? prev?.example;
      const kind = prev?.kind ?? classifyMemorizeCardKind(entry, deckKind);
      rows.set(key, {
        key, head: prev?.head ?? entry.head, lang: entry.lang, gloss: entry.gloss || prev?.gloss || '',
        origin: 'imported', deckId: block.id, ...(kind !== 'vocab' ? { kind } : {}),
        ...(phonetic !== undefined ? { phonetic } : {}),
        ...(example !== undefined ? { example } : {}),
        ...(entry.cloze !== undefined ? { cloze: entry.cloze } : {}),
        ...(audioKey !== undefined ? { audioKey } : {}),
        ...(backtrace !== undefined ? { backtrace } : {}),
        ...(prev?.sourceContext !== undefined ? { sourceContext: prev.sourceContext } : {}),
      });
    }
  }
  const scheduleState = await readScheduleState(tx, options);
  return {
    rows: [...rows.values()], schedules: scheduleState.schedules,
    ...(scheduleState.stoppingSignal ? { stoppingSignal: scheduleState.stoppingSignal } : {}),
    source: {
      kind: options.deckId ? 'deck' : 'today',
      label: options.deckId === 'personal' ? '个人生词本' : (blocks[0]?.deck.title ?? '今日一组'),
    },
  };
}

export function projectMemorizeEvidenceForCognition(encounters: readonly MemorizeCognitionEncounter[]): MemorizeCognitionProjection {
  const seenRefs = new Set<string>();
  const events: EvidenceEventV2[] = [];
  const kcIds = new Set<string>();
  for (const { ref, value, conceptId } of encounters) {
    const dedup = `${ref.id}@${ref.rev}`;
    if (seenRefs.has(dedup)) continue;
    seenRefs.add(dedup);
    const kcId = conceptId?.trim() || `vocab:${value.lang}:${value.key}`;
    kcIds.add(kcId);
    const { outcome: rawOutcome, hintUsed, latencyMs, taskMode } = value.signal;
    events.push({
      ref: ref.id, rev: ref.rev, fact_ref: { id: ref.id, rev: ref.rev }, occurred_at: value.createdAt, concept_ids: [kcId],
      item_novelty: taskMode === 'transfer' ? 'transfer' : taskMode === 'cloze' || taskMode === 'shadow' ? 'isomorphic' : 'same',
      help_level: rawOutcome === 'revealed' ? 'solution_seen' : hintUsed ? 'hinted' : 'independent',
      outcome: rawOutcome === 'correct' ? 'correct' : 'incorrect', claim_ids: [], effective_duration_ms: latencyMs,
      representation: taskMode, context: 'memory_discrimination', attribution_status: 'single_kc_fallback',
    });
  }
  events.sort((a, b) => {
    const ta = Date.parse(a.occurred_at);
    const tb = Date.parse(b.occurred_at);
    return (
      (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb ? ta - tb : a.occurred_at.localeCompare(b.occurred_at)) ||
      a.ref.localeCompare(b.ref) ||
      a.rev - b.rev
    );
  });
  return { events, nodes: [...kcIds].sort().map(kc_id => ({ kc_id, kli_profile: 'memory_discrimination' })) };
}

export async function readMemorizeConfusableMap(
  tx: ReadTransaction,
  teachRead: ReadContext,
): Promise<ReadonlyMap<string, readonly string[]>> {
  const cache = new Map<string, { readonly title: string; readonly aliases: readonly string[] } | null>();
  const readEndpoint = async (id: string) => {
    if (cache.has(id)) return cache.get(id) ?? undefined;
    const snap = await readable(() => teachRead.fact(factId(id), { mode: 'following', requirePurpose: 'teaching' }));
    const v = rec(snap?.value);
    const title = str(v.title) || str(v.name) || str(v.head);
    const labels = title ? { title, aliases: arr(v.aliases).map(str).filter(Boolean) } : undefined;
    cache.set(id, labels ?? null);
    return labels;
  };
  const neighbors = new Map<string, Set<string>>();
  const link = (sourceId: string, source: { readonly title: string; readonly aliases: readonly string[] }, targetTitle: string) => {
    const keys = [sourceId, source.title, source.title.toLowerCase(), vocabStudyKey('en', source.title), vocabStudyKey('zh', source.title), ...source.aliases];
    for (const k of keys) {
      if (!k) continue;
      (neighbors.get(k) ?? neighbors.set(k, new Set()).get(k)!).add(targetTitle);
    }
  };
  for (const edgeId of await listFactIds(tx, { types: [knowledgeEdgeType], purpose: 'teaching' })) {
    const edge = await readable(() => teachRead.fact(edgeId, { mode: 'following', requirePurpose: 'teaching' }));
    if (edge?.type !== knowledgeEdgeType) continue;
    const raw = rec(edge.value);
    const fromId = str(rec(rec(raw.from).sourceUse).id);
    const toId = str(rec(rec(raw.to).sourceUse).id);
    if (!CONFUSABLE_EDGE_KINDS.has(str(raw.kind)) || !fromId || !toId || fromId === toId) continue;
    const [fromLabels, toLabels] = await Promise.all([readEndpoint(fromId), readEndpoint(toId)]);
    if (fromLabels && toLabels) {
      link(fromId, fromLabels, toLabels.title);
      link(toId, toLabels, fromLabels.title);
    }
  }
  return new Map([...neighbors].map(([k, set]) => [k, [...set].sort()]));
}

export function mergeMistakeMicrocardRows(
  baseRows: readonly MemorizeSessionRow[],
  input: {
    readonly drips?: readonly MistakeDripInput[];
    readonly crystals?: readonly MistakeCrystalInput[];
    readonly revokedIds?: ReadonlySet<string>;
    readonly confusableMap?: ReadonlyMap<string, readonly string[]>;
    readonly conceptTitles?: ReadonlyMap<string, string>;
    readonly attemptPaperIds?: ReadonlyMap<string, string>;
  },
): readonly MemorizeSessionRow[] {
  const revoked = input.revokedIds;
  const byConcept = new Map<
    string,
    { head: string; gloss: string; example?: string; dripId?: string; backtrace: string[]; sourceContext: MemorizeSourceContext }
  >();
  const hrefFor = (attemptId?: string) =>
    !attemptId
      ? '/review'
      : input.attemptPaperIds?.get(attemptId)
        ? `/papers/${input.attemptPaperIds.get(attemptId)}`
        : `/materials/records/${attemptId}`;
  for (const drip of input.drips ?? []) {
    if (revoked && (revoked.has(drip.dripId) || revoked.has(drip.conceptId) || revoked.has(drip.attemptId) || revoked.has(drip.questionId)))
      continue;
    const head = input.conceptTitles?.get(drip.conceptId) ?? drip.conceptTitle.trim();
    if (!head) continue;
    const stage = STAGE_LABELS[drip.errorStage] ?? '易错点';
    byConcept.set(drip.conceptId, {
      head, gloss: `近期错题易错点（${stage}）：先核对适用条件再作答。`, dripId: drip.dripId,
      backtrace: [drip.attemptId], sourceContext: { label: `来自近期错题 · ${stage}`, href: hrefFor(drip.attemptId) },
    });
  }
  for (const crystal of input.crystals ?? []) {
    if (revoked && (revoked.has(crystal.id) || revoked.has(crystal.conceptId))) continue;
    const head = input.conceptTitles?.get(crystal.conceptId) ?? crystal.patternKey.trim();
    const rule = crystal.rule.trim();
    if (!head || !rule) continue;
    const prev = byConcept.get(crystal.conceptId);
    byConcept.set(crystal.conceptId, {
      head: prev?.head ?? head, gloss: rule, example: rule,
      ...(prev?.dripId ? { dripId: prev.dripId } : {}),
      backtrace: [...new Set([...(prev?.backtrace ?? []), ...crystal.sourceIds])].slice(0, 4),
      sourceContext: prev?.sourceContext ?? {
        label: `错因微卡 · ${Math.max(1, crystal.sourceIds.length)} 次错题归纳`,
        href: hrefFor(crystal.sourceIds[0]),
      },
    });
  }
  if (!byConcept.size) return baseRows;
  const existingByKey = new Map(baseRows.map((row, idx) => [row.key, idx]));
  const updatedBase = [...baseRows];
  const prepended: MemorizeSessionRow[] = [];
  for (const [conceptId, card] of byConcept) {
    const lang: 'en' | 'zh' = /^[\x20-\x7E]+$/.test(card.head) && /[A-Za-z]/.test(card.head) ? 'en' : 'zh';
    const key = vocabStudyKey(lang, card.head) || `concept:${conceptId}`;
    const kind: MemorizeCardKind =
      FORMULA_HINT.test(card.head) || FORMULA_HINT.test(card.gloss)
        ? 'formula'
        : input.confusableMap?.has(conceptId) || input.confusableMap?.has(card.head) || input.confusableMap?.has(card.head.toLowerCase())
          ? 'concept_pair'
          : 'fact';
    const idx = existingByKey.get(key);
    if (idx !== undefined) {
      const prev = updatedBase[idx]!;
      const dripId = prev.dripId ?? card.dripId;
      updatedBase[idx] = {
        ...prev, kind: prev.kind ?? kind, conceptId: prev.conceptId ?? conceptId,
        ...(dripId ? { dripId } : {}),
        backtrace: prev.backtrace?.length ? prev.backtrace : card.backtrace,
        sourceContext: prev.sourceContext ?? card.sourceContext,
      };
    } else {
      prepended.push({
        key, head: card.head, lang, gloss: card.gloss, origin: 'personal', kind, conceptId,
        ...(card.dripId ? { dripId: card.dripId } : {}),
        ...(card.example ? { example: card.example } : {}),
        ...(card.backtrace.length ? { backtrace: card.backtrace } : {}),
        sourceContext: card.sourceContext,
      });
    }
  }
  return [...prepended, ...updatedBase];
}
