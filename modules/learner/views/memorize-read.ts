import {
  createCommandReadContext, factId, listFactIds, listLiveFactRows, readable,
  type CanonicalEvidenceSliceV2, type ConceptGraphNodeV2, type EvidenceEventV2,
  type ReadContext, type ReadTransaction, type Tick,
} from '@mangekyo/kernel';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import {
  vocabDeck, vocabDeckChunkCount, vocabDeckChunkId, vocabDeckChunkType, vocabDeckType, type VocabDeckChunk, type VocabDeckEntry,
} from '@mangekyo/module-content/views/vocab-deck';
import { buildCanonicalEvidenceSliceV2 } from './evidence-slice-v2.ts';
import type { CognitionBeliefSummary, CognitionOutput, CognitionStoppingSignal } from './retention.ts';
import {
  addDays, classifyMemorizeCardKind, classifyMemorizeDeck, isQaMemorizeCard, isVocabScheduleDue, memorizeOpportunity,
  vocabEncounterType, vocabScheduleKey, vocabStudyKey, type MemorizeCardKind, type MemorizeDeckKind, type MemorizeSourceContext,
  type SessionRow, type VocabEncounter, type VocabEncounterSchedule,
} from './vocab-encounter.ts';
import {
  readPracticeStudyMarks, readStudyEntriesBounded, readStudyOccurrence, type AnswerReader, type StudyEntry,
} from './study-mark-read.ts';
import type { StudyReaders } from './study-mark.ts';
import { vocabRehearsed } from './vocab-rehearsal.ts';
import { arr, formatErrorStageLabel, indexBeliefsByKc, rec, str } from './mastery.ts';

export type { MemorizeCardKind, MemorizeSourceContext } from './vocab-encounter.ts';

export type DeckCard = StudyEntry & { readonly kind: 'personal'; readonly title: string; readonly definition?: string };
export type MemorizeSessionRow = SessionRow & { readonly topic?: string };
export type MemorizeScheduleWithLapse = VocabEncounterSchedule;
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

type VocabScheduleEvidence = { readonly encounters: readonly MemorizeCognitionEncounter[]; readonly slice: CanonicalEvidenceSliceV2 };
type VocabSchedules = ReadonlyMap<string, MemorizeScheduleWithLapse>;
const CONFUSABLE_EDGE_KINDS = new Set(['contrasts_with', 'confuses_with', 'confusable']);

async function practiceEntries(tx: ReadTransaction, readers: StudyReaders, answer: AnswerReader) {
  // 按教学用途筛标词，详情仍经原有存储读取器及题源权限复核。
  return (await readStudyEntriesBounded(tx, readers, answer, { purpose: 'teaching' })).entries;
}
export async function readMemorizeOccurrence(tx: ReadTransaction, readers: StudyReaders, answer: AnswerReader, id: string) {
  const occurrence = await readStudyOccurrence(tx, readers, id, answer);
  const grants = occurrence?.purpose;
  return grants?.includes('teaching') || grants?.includes('all') ? occurrence : undefined;
}

export async function readDeckCards(
  tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader, day: string, limit = 8,
): Promise<readonly DeckCard[]> {
  const personal: DeckCard[] = [];
  for (const entry of await practiceEntries(tx, readers, answer)) {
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

export async function readMemorizeQueue(
  tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader,
  day: string, deckId: string | null, size: number,
) {
  const personal = await readDeckCards(tx, readers, progressRead, answer, day, deckId === 'personal' ? size : 8);
  return { day, personal, decks: [] };
}

async function readVocabDeckBlock(read: ReadContext, id: string, enabledOnly = false) {
  const fact = await readable(() => read.fact(factId(id), { mode: 'following' }));
  if (fact?.type !== vocabDeckType) return;
  const deck = vocabDeck(fact.value);
  if (enabledOnly && !deck.enabled) return;
  const chunks = await Promise.all(
    Array.from({ length: vocabDeckChunkCount(deck.entryCount) }, (_, index) =>
      readable(() => read.fact<VocabDeckChunk>(vocabDeckChunkId(id, index), { mode: 'following' })),
    ),
  );
  const entries = chunks.flatMap((chunk, index) =>
    chunk?.type === vocabDeckChunkType && chunk.value.deckId === id && chunk.value.index === index ? chunk.value.entries : []);
  return { id, rev: fact.ref.rev, deck, entries };
}

async function readVocabDeckBlocks(tx: ReadTransaction, read: ReadContext, selection: 'all' | 'enabled' | { id: string } = 'all') {
  const blocks = [];
  for (const id of await listFactIds(tx, { types: [vocabDeckType], purpose: 'storage', order: 'created_desc' })) {
    if (typeof selection === 'object' && selection.id !== id) continue;
    const block = await readVocabDeckBlock(read, id, selection === 'enabled');
    if (block) blocks.push(block);
  }
  return blocks;
}

const entryKey = (deckId: string, entry: VocabDeckEntry) =>
  vocabScheduleKey({ deckId, lang: entry.lang, key: vocabStudyKey(entry.lang, entry.head) });
const targetText = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
function conflictingCloze({ head, cloze }: VocabDeckEntry) {
  return !!cloze && targetText(cloze.target) !== targetText(head) && targetText(cloze.formOf ?? '') !== targetText(head);
}

// 仅按作答实际引用的书重开，单次读取内复用索引。旧版冲突题不进入重算，仍保留原始事实。
function encounterValidator(tx: ReadTransaction) {
  const read = createCommandReadContext(tx, 'storage');
  const decks = new Map<string, Map<string, VocabDeckEntry>>();
  return async (value: VocabEncounter) => {
    const { deckId, signal } = value;
    if (!deckId) return signal.sourceOrigin === 'personal';
    if (signal.sourceOrigin !== 'imported') return false;
    let entries = decks.get(deckId);
    if (!entries) {
      const block = await readVocabDeckBlock(read, deckId);
      entries = new Map(block?.entries.map(entry => [entryKey(deckId, entry), entry]));
      decks.set(deckId, entries);
    }
    const entry = entries.get(vocabScheduleKey(value));
    return !!entry && (signal.taskMode === 'recall' || !conflictingCloze(entry));
  };
}

function trailingLapses(outcomes: readonly string[]): number {
  return outcomes.length - 1 - outcomes.lastIndexOf('correct');
}

export function deriveLapseStreaks(
  encounters: readonly Pick<VocabEncounter, 'key' | 'createdAt' | 'signal'>[],
): ReadonlyMap<string, number> {
  const streaks = new Map<string, number>();
  for (const [key, list] of Map.groupBy(encounters, e => e.key)) {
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
  if (belief?.state !== 'observed') return last.signal.hintUsed ? 0 : 1;
  const prob = belief.probability ?? 0.5;
  const sLong = belief.control_state?.s_long ?? 0;
  if (prob < 0.45) return 0;
  if (sLong >= 18 && prob >= 0.85) return 4;
  if (sLong >= 7 && prob >= 0.75) return 3;
  return sLong >= 1.65 && prob >= 0.6 ? 2 : 1;
}

function nextReviewDay(last: VocabEncounter, cs: CognitionBeliefSummary['control_state'], asOfDay?: string) {
  if (!cs) return last.signal.outcome === 'correct' && !last.signal.hintUsed ? addDays(last.day, 1) : last.day;
  if (cs.r_long < cs.r_mrr) return asOfDay ?? last.day;
  if (cs.crossing_at) return cs.crossing_at.slice(0, 10);
  return addDays(last.day, Math.max(1, Math.min(365, Math.round(cs.s_long))));
}

export function projectVocabSchedule(
  evidence: VocabScheduleEvidence | undefined, cognitionOutput: CognitionOutput | null,
): { schedules: VocabSchedules; stoppingSignal?: CognitionStoppingSignal } {
  const schedules = new Map<string, VocabEncounterSchedule>();
  if (!evidence) return { schedules };
  const { encounters, slice } = evidence;
  const asOfDay = slice.as_of_at.slice(0, 10);
  const beliefByKc = indexBeliefsByKc(cognitionOutput);
  for (const [key, list] of Map.groupBy(encounters, e => vocabScheduleKey(e.value))) {
    list.sort((a, b) => a.value.createdAt.localeCompare(b.value.createdAt) || a.ref.id.localeCompare(b.ref.id));
    const lastEntry = list[list.length - 1]!;
    const last = lastEntry.value;
    const belief = beliefByKc.get(encounterConcept(lastEntry));
    const cs = belief?.state === 'observed' ? belief.control_state : undefined;
    const dueDay = nextReviewDay(last, cs, asOfDay);
    const csFields = cs && {
      rLong: cs.r_long, rMrr: cs.r_mrr, stabilityDays: cs.s_long, ...(cs.crossing_at && { crossingAt: cs.crossing_at }),
    };
    schedules.set(key, {
      key, lang: last.lang, level: cognitionLevelFromBelief(belief, last), dueDay,
      lastOutcome: last.signal.outcome, updatedAt: last.createdAt, encounters: list.length,
      lapseStreak: trailingLapses(list.map(e => e.value.signal.outcome)), ...csFields,
    });
  }
  return { schedules, ...(cognitionOutput?.stopping_signal ? { stoppingSignal: cognitionOutput.stopping_signal } : {}) };
}

export async function readMemorizeOpportunity(tx: ReadTransaction, card: VocabEncounter): Promise<string | undefined> {
  const valid = encounterValidator(tx);
  if (!await valid(card)) return;
  const key = vocabScheduleKey(card);
  const query = { types: [vocabEncounterType], purpose: 'teaching', jsonField: ['key', card.key] } as const;
  const rows = await listLiveFactRows(tx, query);
  let updatedAt = '';
  let encounters = 0;
  for (const row of rows) {
    const value = row.data as VocabEncounter | undefined;
    if (!value?.signal || vocabScheduleKey(value) !== key || typeof value.createdAt !== 'string' || !await valid(value)) continue;
    encounters += 1;
    if (value.createdAt > updatedAt) updatedAt = value.createdAt;
  }
  return memorizeOpportunity(key, encounters ? { updatedAt, encounters } : undefined);
}

export async function readVocabScheduleEvidence(tx: ReadTransaction, asOf?: string): Promise<VocabScheduleEvidence | undefined> {
  const rows = await listLiveFactRows(tx, { types: [vocabEncounterType], purpose: 'teaching', order: 'created_desc' });
  const encounters: MemorizeCognitionEncounter[] = [];
  const valid = encounterValidator(tx);
  let latestCreatedAt = '';
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    const v = row.data as VocabEncounter | undefined;
    if (!v || typeof v.key !== 'string' || !v.signal || typeof v.createdAt !== 'string' || !await valid(v)) continue;
    if (v.createdAt > latestCreatedAt) latestCreatedAt = v.createdAt;
    encounters.push({ ref: { id: row.id, rev: row.currentRev }, value: v, ...(v.conceptId && { conceptId: v.conceptId }) });
  }
  if (!encounters.length) return undefined;
  const at = asOf ?? (latestCreatedAt || new Date().toISOString());
  const { events, nodes } = projectMemorizeEvidenceForCognition(encounters);
  const slice = buildCanonicalEvidenceSliceV2({
    clock_watermark: '0' as Tick, as_of_at: latestCreatedAt > at ? latestCreatedAt : at,
    authorization: { purpose: ['teaching'], recipient_id: 'memorize-cognition', inputs: [] },
    concept_graph: { nodes, edges: [] }, events, constraints: { budget_min: null, locks: [], deadlines: [] }, candidate_pool: [],
  });
  return { encounters, slice };
}

export async function readVocabDecks(tx: ReadTransaction, read: ReadContext, day: string, schedules: VocabSchedules) {
  return (await readVocabDeckBlocks(tx, read)).map(({ id, rev, deck, entries }) => {
    const deckKind = classifyMemorizeDeck(entries, deck.deckKind);
    let learned = 0;
    let dueCount = 0;
    for (const e of entries) {
      const s = schedules.get(entryKey(id, e));
      if ((s?.level ?? 0) >= (isQaMemorizeCard(e, deck.deckKind) ? 2 : 1)) learned += 1;
      if (!s || isVocabScheduleDue(s, day)) dueCount += 1;
    }
    return {
      id, rev, title: deck.title, lang: deck.lang, entryCount: deck.entryCount, mediaCount: deck.mediaCount, enabled: deck.enabled,
      deckKind, learned, dueCount, hasAudio: deck.mediaManifest.some(m => m.kind === 'audio'), hasExamples: entries.some(e => e.example !== undefined),
    };
  });
}

export async function readVocabPracticeWords(
  tx: ReadTransaction, readers: StudyReaders, read: ReadContext, answer: AnswerReader, day: string, schedules: VocabSchedules,
) {
  type Word = Pick<SessionRow, 'key' | 'head' | 'lang' | 'origin' | 'kind'> & {
    deckKind?: MemorizeDeckKind; deckTitle?: string; deckId?: string;
  };
  const words = new Map<string, Word>();
  for (const mark of await readPracticeStudyMarks(tx, readers, answer)) {
    const key = vocabStudyKey(mark.language, mark.key);
    if (!words.has(key)) {
      words.set(key, { key, head: mark.head, lang: mark.language, origin: 'personal', kind: 'vocab' });
    }
  }
  for (const { id, deck, entries } of await readVocabDeckBlocks(tx, read, 'enabled')) {
    const deckKind = classifyMemorizeDeck(entries, deck.deckKind);
    for (const entry of entries) {
      const key = vocabStudyKey(entry.lang, entry.head);
      const kind = classifyMemorizeCardKind(entry, deck.deckKind);
      words.set(entryKey(id, entry), {
        key, head: entry.head, lang: entry.lang, origin: 'imported', deckId: id, deckKind, deckTitle: deck.title, kind,
      });
    }
  }
  return Array.from(words.values(), word => {
    const schedule = schedules.get(vocabScheduleKey(word));
    return {
      ...word, ...(schedule ? { schedule } : {}),
      ...(schedule && isVocabScheduleDue(schedule, day) ? { dueLevel: schedule.level } : {}),
    };
  });
}

export async function readMemorizeSessionRows(
  tx: ReadTransaction, readers: StudyReaders, read: ReadContext, answer: AnswerReader, deckId?: string | null,
): Promise<{ rows: readonly MemorizeSessionRow[]; source: { kind: string; label: string } } | undefined> {
  const blocks = deckId === 'personal' ? [] : await readVocabDeckBlocks(tx, read, deckId ? { id: deckId } : 'enabled');
  const includePersonal = !deckId || deckId === 'personal';
  if (!includePersonal && !blocks.length) return undefined;
  const rows = new Map<string, MemorizeSessionRow>();
  const marks = new Map<string, Pick<SessionRow, 'backtrace' | 'contexts'>>();
  for (const entry of await practiceEntries(tx, readers, answer)) {
    // 标词按最近变更倒序读出，以最早仍可读的句子起步，后加的标词可在到期时轮入。
    const contexts = entry.occurrences.map(o => ({ id: o.id, sentence: o.sentence, at: o.wordIndex })).reverse();
    const key = vocabStudyKey(entry.language, entry.key);
    const source = { contexts, backtrace: contexts.slice(0, 4).map(o => o.id) };
    marks.set(`${entry.language}:${targetText(entry.head)}`, source);
    if (!includePersonal) continue;
    rows.set(key, {
      key, head: entry.head, lang: entry.language, origin: 'personal', kind: 'vocab', gloss: '', ...source,
      example: contexts[0]!.sentence,
    });
  }

  blocks.forEach(block => {
    const audio = new Set(block.deck.mediaManifest.filter(m => m.kind === 'audio').map(m => m.key));
    for (const entry of block.entries) {
      const key = vocabStudyKey(entry.lang, entry.head);
      const { head, lang, gloss, phonetic, example, cloze } = entry;
      const audioKey = entry.mediaKeys.find(k => audio.has(k));
      const kind = classifyMemorizeCardKind(entry, block.deck.deckKind);
      const selfCheck = conflictingCloze(entry) && !isQaMemorizeCard(entry, block.deck.deckKind);
      rows.set(entryKey(block.id, entry), {
        key, head, lang, gloss, ...marks.get(`${lang}:${targetText(head)}`),
        origin: 'imported', deckId: block.id, kind,
        ...(phonetic !== undefined && { phonetic }),
        ...(!selfCheck && example !== undefined && { example }),
        ...(selfCheck ? { selfCheck: true } : cloze && { cloze }),
        ...(audioKey !== undefined && { audioKey }),
      });
    }
  });
  return {
    rows: [...rows.values()],
    source: {
      kind: deckId ? 'deck' : 'today',
      label: !deckId ? '今日一组' : deckId === 'personal' ? '个人生词本' : blocks[0]!.deck.title,
    },
  };
}

function encounterConcept({ value, conceptId }: MemorizeCognitionEncounter) {
  if (value.deckId) return `vocab:${vocabScheduleKey(value)}`;
  return conceptId?.trim() || `vocab:${value.lang}:${value.key}`;
}

export function projectMemorizeEvidenceForCognition(encounters: readonly MemorizeCognitionEncounter[]): MemorizeCognitionProjection {
  const seenRefs = new Set<string>();
  const events: EvidenceEventV2[] = [];
  const kcIds = new Set<string>();
  for (const encounter of encounters) {
    const { ref, value } = encounter;
    const dedup = `${ref.id}@${ref.rev}`;
    if (seenRefs.has(dedup)) continue;
    seenRefs.add(dedup);
    const kcId = encounterConcept(encounter);
    kcIds.add(kcId);
    const { outcome: rawOutcome, hintUsed, latencyMs, taskMode } = value.signal;
    const assistance = hintUsed || taskMode === 'shadow' ? 'hinted' : 'independent';
    events.push({
      ref: ref.id, rev: ref.rev, fact_ref: { id: ref.id, rev: ref.rev }, occurred_at: value.createdAt, concept_ids: [kcId],
      // 任务模式不证明实际出现了此前未见的题目。旧离线记录也按同一规则重算。
      item_novelty: 'same',
      help_level: rawOutcome === 'revealed' ? 'solution_seen' : assistance,
      outcome: rawOutcome === 'correct' ? 'correct' : 'incorrect', claim_ids: [], effective_duration_ms: latencyMs,
      representation: taskMode, context: 'memory_discrimination', attribution_status: 'single_kc_fallback',
    });
  }
  events.sort((a, b) => {
    const ta = Date.parse(a.occurred_at);
    const tb = Date.parse(b.occurred_at);
    const order = Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb ? ta - tb : a.occurred_at.localeCompare(b.occurred_at);
    return order || a.ref.localeCompare(b.ref) || a.rev - b.rev;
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

type MistakeSources = {
  readonly drips?: readonly MistakeDripInput[];
  readonly crystals?: readonly MistakeCrystalInput[];
  readonly revokedIds?: ReadonlySet<string>;
  readonly confusableMap?: ReadonlyMap<string, readonly string[]>;
  readonly conceptTitles?: ReadonlyMap<string, string>;
  readonly attemptPaperIds?: ReadonlyMap<string, string>;
};

function mistakeCardsByConcept(input: MistakeSources) {
  const revoked = (...ids: string[]) => ids.some(id => input.revokedIds?.has(id));
  const byConcept = new Map<string, {
    head: string; gloss: string; example?: string; dripId?: string; sourceContext: MemorizeSourceContext;
  }>();
  const hrefFor = (attemptId?: string) => {
    if (!attemptId) return '/review';
    const paper = input.attemptPaperIds?.get(attemptId);
    return paper ? `/papers/${paper}` : `/materials/records/${attemptId}`;
  };
  for (const drip of input.drips ?? []) {
    if (revoked(drip.dripId, drip.conceptId, drip.attemptId, drip.questionId)) continue;
    const head = input.conceptTitles?.get(drip.conceptId) ?? drip.conceptTitle.trim();
    if (!head) continue;
    const stage = formatErrorStageLabel(drip.errorStage);
    byConcept.set(drip.conceptId, {
      head, gloss: `近期错题易错点${stage ? `（${stage}）` : ''}：先核对适用条件再作答。`, dripId: drip.dripId,
      sourceContext: { label: stage ? `来自近期错题 · ${stage}` : '来自近期错题', href: hrefFor(drip.attemptId) },
    });
  }
  for (const crystal of input.crystals ?? []) {
    if (revoked(crystal.id, crystal.conceptId, ...crystal.sourceIds)) continue;
    const head = input.conceptTitles?.get(crystal.conceptId) ?? crystal.patternKey.trim();
    const rule = crystal.rule.trim();
    if (!head || !rule) continue;
    const prev = byConcept.get(crystal.conceptId);
    byConcept.set(crystal.conceptId, {
      head: prev?.head ?? head, gloss: rule, example: rule,
      ...(prev?.dripId && { dripId: prev.dripId }),
      sourceContext: prev?.sourceContext ?? {
        label: '错因微卡',
        href: hrefFor(crystal.sourceIds[0]),
      },
    });
  }
  return byConcept;
}

export function mergeMistakeMicrocardRows(baseRows: readonly MemorizeSessionRow[], input: MistakeSources): readonly MemorizeSessionRow[] {
  const byConcept = mistakeCardsByConcept(input);
  if (!byConcept.size) return baseRows;
  const existingByKey = new Map(baseRows.map((row, idx) => [vocabScheduleKey(row), idx]));
  const updatedBase = [...baseRows];
  const prepended: MemorizeSessionRow[] = [];
  function classify(conceptId: string, head: string) {
    const lang = /^[\x20-\x7E]+$/.test(head) && /[A-Za-z]/.test(head) ? 'en' : 'zh';
    const key = vocabStudyKey(lang, head) || `concept:${conceptId}`;
    const pairs = input.confusableMap;
    const kind: MemorizeCardKind =
      pairs?.has(conceptId) || pairs?.has(head) || pairs?.has(head.toLowerCase()) ? 'concept_pair' : 'fact';
    return { lang, key, kind } as const;
  }
  for (const [conceptId, card] of byConcept) {
    const { lang, key, kind } = classify(conceptId, card.head);
    const idx = existingByKey.get(key);
    if (idx === undefined) {
      prepended.push({
        key, head: card.head, lang, gloss: card.gloss, origin: 'personal', kind, conceptId,
        ...(card.dripId && { dripId: card.dripId }),
        ...(card.example && { example: card.example }),
        sourceContext: card.sourceContext,
      });
      continue;
    }
    const prev = updatedBase[idx]!;
    const dripId = prev.dripId ?? card.dripId;
    updatedBase[idx] = {
      ...prev, kind: prev.kind ?? kind, conceptId: prev.conceptId ?? conceptId,
      ...(dripId && { dripId }),
      sourceContext: prev.sourceContext ?? card.sourceContext,
    };
  }
  return [...prepended, ...updatedBase];
}
