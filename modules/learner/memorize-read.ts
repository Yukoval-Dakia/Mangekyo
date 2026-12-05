import { createCommandReadContext, factId, listFactIds, readable, readCurrentFactValues, stableId, type CanonicalEvidenceSliceV2, type ConceptGraphNodeV2, type EvidenceEventV2, type ReadContext, type ReadTransaction, type Revision, type Tick } from '@mangekyo/kernel';
import { knowledgeEdgeType } from '@mangekyo/module-content/facts/knowledge-edge';
import { catalogById, catalogHead, memorizeCatalogs, type Catalog, type CatalogEntry } from '@mangekyo/module-content/facts/memorize-catalog';
import { vocabDeck, vocabDeckChunkId, vocabDeckType, type VocabDeck, type VocabDeckEntry } from '@mangekyo/module-content/facts/vocab-deck';
import { buildCanonicalEvidenceSliceV2 } from './evidence-slice-v2.ts';
import type { CognitionBeliefSummary, CognitionOutput, CognitionStoppingSignal } from './retention.ts';
import { addDays, vocabEncounterType, vocabStudyKey, type MemorizeTaskMode, type SessionRow, type VocabEncounter, type VocabEncounterSchedule } from './vocab-encounter.ts';
import { readStudyEntries, readStudyOccurrence, type AnswerReader, type StudyEntry } from './study-mark-read.ts';
import type { StudyReaders } from './study-mark.ts';
import { markStudyText, studyKey, studyMark, studyMarkId, studyMarkType, withdrawStudyMark } from './study-mark.ts';
import { vocabRehearsed } from './vocab-rehearsal.ts';

export const catalogReadType = 'learner.catalogRead';
export const readCatalogEntry = 'learner.readCatalogEntry';

/** 本人读过某个内置词条的一次记录；同一词条同一天只算一次，不代表掌握。 */
export function catalogRead(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('背诵记录无效。');
  const value = input as Record<string, unknown>;
  if (typeof value.catalogId !== 'string' || typeof value.entryId !== 'string' ||
      typeof value.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.day)) throw new Error('背诵记录无效。');
  const catalog = catalogById(value.catalogId);
  const entry = catalog?.entries.find(item => item.id === value.entryId);
  if (!catalog || !entry) throw new Error('这个词条不在内置词书里。');
  return { catalogId: catalog.id, entryId: entry.id, day: value.day };
}
export const catalogReadId = (catalogId: string, entryId: string, day: string) => factId(stableId('catalog-read', catalogId, entryId, day));

export async function catalogReadToday(read: ReadContext, catalogId: string, entryId: string, day: string) {
  const fact = await readable(() => read.fact(catalogReadId(catalogId, entryId, day), { mode: 'following' }));
  return fact?.type === catalogReadType;
}

export async function catalogProgress(tx: ReadTransaction, read: ReadContext, catalog: Catalog, day: string) {
  const ids = await listFactIds(tx, { types: [catalogReadType] });
  let todayRead = 0, totalRead = 0;
  for (const id of ids) {
    const fact = await readable(() => read.fact(id, { mode: 'following' }));
    if (fact?.type !== catalogReadType) continue;
    const data = fact.value as { catalogId?: string; day?: string };
    if (data.catalogId !== catalog.id) continue;
    totalRead += 1;
    if (data.day === day) todayRead += 1;
  }
  return { todayRead, totalRead, total: catalog.entries.length };
}

export type DeckCard =
  | (StudyEntry & { readonly kind: 'personal'; readonly title: string; readonly definition?: string; readonly catalogBadge?: string })
  | { readonly kind: 'catalog'; readonly key: string; readonly language: 'en' | 'zh'; readonly head: string; readonly title: string;
      readonly definition?: string; readonly sentence: string; readonly wordIndex: number; readonly occurrences: StudyEntry['occurrences']; readonly entryId: string; readonly completed: boolean };

/** 个人复习与词书叠加：真题出处挂在同一词下，词书提供释义与例句。 */
export async function readDeckCards(tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader, day: string, limit = 8): Promise<readonly DeckCard[]> {
  const entries = await readStudyEntries(tx, readers, answer);
  const english = memorizeCatalogs[0]!, personal: DeckCard[] = [];
  for (const entry of entries) {
    // 当日已回看过的项不再出现（同词多处合并为 1 项：任一处读过即完成这次回看，不代表掌握）；次日仍卡住可再安排。
    let rehearsed = false;
    for (const item of entry.occurrences) if (await vocabRehearsed(progressRead, item.id, item.rev, day)) { rehearsed = true; break; }
    if (rehearsed) continue;
    const head = entry.language === 'en' ? catalogHead(english, entry.key) : undefined;
    personal.push({ kind: 'personal', ...entry, title: entry.head, ...(head?.language === 'en' ? { definition: head.definition, catalogBadge: `内置词书 + ${entry.occurrences.length} 道真题` } : {}) });
    if (personal.length === limit) break;
  }
  return personal.slice(0, limit);
}

/**
 * 宿主编排（PRD §5 允许的宿主读取聚合，不登记路由、不碰 SQL）。
 * 注入读取端口与判分端口，把概览、词书队列、单条卡片的形状一次组好。
 */
export async function readMemorizeOverview(
  tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader,
  day: string, limit: number, storage?: ReadContext,
  options?: { readonly derive?: MemorizeCognitionDerive; readonly asOf?: string },
) {
  const personal = await readDeckCards(tx, readers, progressRead, answer, day, limit);
  const progress = await Promise.all(memorizeCatalogs.map(catalog => catalogProgress(tx, progressRead, catalog, day)));
  const decks = storage ? await readVocabDecks(tx, storage, options) : [];
  return { day, personal, decks, catalogs: memorizeCatalogs.map((catalog, index) => ({ id: catalog.id, title: catalog.title, language: catalog.language, builtin: true, progress: progress[index] })) };
}

export async function readMemorizeQueue(
  tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader,
  day: string, deckId: string | null, size: number,
  options?: { readonly derive?: MemorizeCognitionDerive; readonly asOf?: string },
) {
  const deck = deckId && deckId !== 'personal' ? await readCatalogQueue(tx, readers, progressRead, answer, deckId, day, size) : undefined;
  const overview = await readMemorizeOverview(tx, readers, progressRead, answer, day, deckId === 'personal' ? size : 8, undefined, options);
  return { deck, ...overview };
}

/** 单条回看：读不到或撤权即 undefined，由宿主转成 404，不泄露标题与残句。 */
export async function readMemorizeOccurrence(tx: ReadTransaction, readers: StudyReaders, answer: AnswerReader, id: string) {
  return readStudyOccurrence(tx, readers, id, answer);
}

/** 标词命令：解析并复用稳定身份，幂等。 */
export function prepareStudyMark(input: unknown) {
  const mark = studyMark(input);
  return { type: markStudyText, id: studyMarkId(mark), input: mark };
}

export function prepareStudyWithdraw(id: string) {
  return { type: withdrawStudyMark, id, input: { id } };
}

/** 完成一次背诵：词书按内置条目，个人按词位与当日；幂等，不代表掌握。 */
export async function prepareMemorizeCompletion(tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader,
  input: { readonly kind: 'catalog' | 'personal'; readonly id: string; readonly day: string; readonly entryId?: string },
) {
  if (input.kind === 'catalog') {
    const entry = catalogRead({ catalogId: input.id, entryId: input.entryId, day: input.day });
    if (await catalogReadToday(progressRead, entry.catalogId, entry.entryId, entry.day)) return undefined;
    return { type: 'learner.readCatalogEntry', id: `${entry.catalogId}:${entry.entryId}:${entry.day}`, input: entry };
  }
  const found = await readStudyOccurrence(tx, readers, input.id, answer);
  if (!found) return null;
  return { type: 'learner.completeStudyMark', id: `${found.id}:${found.rev}:${input.day}`,
    input: { cueId: found.id, cueRev: found.rev, materialId: found.mark.kind === 'material' ? found.mark.materialId : found.mark.paperId, day: input.day } };
}

/** 词书队列：按词书顺序取下一组未读词条；同词若已在真题标过，把出处一并带上。 */
export async function readCatalogQueue(tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader, catalogId: string, day: string, size = 20) {
  const catalog = catalogById(catalogId);
  if (!catalog || (catalog.language !== 'en' && catalog.language !== 'zh')) return undefined;
  const personal = await readStudyEntries(tx, readers, answer);
  const queue: DeckCard[] = [];
  for (const entry of catalog.entries) {
    if (queue.length >= size) break;
    if (await catalogReadToday(progressRead, catalog.id, entry.id, day)) continue;
    const text = entry.language === 'en' ? entry.example : entry.sentence;
    const at = entry.language === 'en' ? text.toLowerCase().indexOf(entry.word.toLowerCase()) : entry.miss[0]!;
    const end = entry.language === 'en' ? at + entry.word.length : entry.miss[0]! + 1;
    const marked = personal.find(item => item.key === (entry.language === 'en' ? studyKey('en', entry.word) : entry.id));
    queue.push({
      kind: 'catalog', key: entry.language === 'en' ? studyKey('en', entry.word) : entry.id, language: entry.language,
      head: entry.language === 'en' ? entry.word : entry.work, title: catalog.title, entryId: entry.id,
      definition: entry.language === 'en' ? entry.definition : entry.hint, sentence: text, wordIndex: Math.max(0, at), occurrences: marked?.occurrences ?? [], completed: false,
      ...(entry.language === 'zh' ? { work: entry.work, author: entry.author, miss: entry.miss } : {}),
    });
  }
  return { catalog: { id: catalog.id, title: catalog.title, language: catalog.language as 'en' | 'zh', builtin: true as const, license: catalog.license }, cards: queue };
}

/** 导入词书的一块词条：deck 事实 + 分片事实拼接（分片是词条的唯一存储）。 */
export async function readVocabDeckBlocks(tx: ReadTransaction, read: ReadContext) {
  const ids = await listFactIds(tx, { types: [vocabDeckType], purpose: 'storage', order: 'created_desc' });
  const blocks: { id: string; rev: number; deck: VocabDeck; entries: VocabDeckEntry[] }[] = [];
  for (const id of ids) {
    const fact = await readable(() => read.fact(id, { mode: 'following' }));
    if (fact?.type !== vocabDeckType) continue;
    const deck = vocabDeck(fact.value), entries: VocabDeckEntry[] = [];
    for (let index = 0; index * 200 < deck.entryCount; index += 1) {
      const chunk = await readable(() => read.fact(vocabDeckChunkId(String(id), index), { mode: 'following' }));
      if (chunk) entries.push(...(chunk.value as { entries: readonly VocabDeckEntry[] }).entries);
    }
    blocks.push({ id: String(id), rev: fact.ref.rev, deck, entries });
  }
  return blocks;
}
export type MemorizeCardKind = 'vocab' | 'formula' | 'concept_pair' | 'fact';
export type MemorizeSourceContext = { readonly label: string; readonly href?: string };
export type MemorizeSessionRow = SessionRow & {
  readonly kind?: MemorizeCardKind;
  readonly conceptId?: string;
  readonly topic?: string;
  readonly sourceContext?: MemorizeSourceContext;
  readonly lapseStreak?: number;
};
export type MemorizeScheduleWithLapse = VocabEncounterSchedule;

/** 从背诵 encounter 序列推导每个词条末尾连续遗忘/揭晓次数。 */
export function deriveLapseStreaks(
  encounters: readonly Pick<VocabEncounter, 'key' | 'createdAt' | 'signal'>[],
): ReadonlyMap<string, number> {
  const byKey = new Map<string, Pick<VocabEncounter, 'key' | 'createdAt' | 'signal'>[]>();
  for (const enc of encounters) {
    const list = byKey.get(enc.key) ?? [];
    list.push(enc);
    byKey.set(enc.key, list);
  }
  const streaks = new Map<string, number>();
  for (const [key, list] of byKey) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    let streak = 0;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]!.signal.outcome === 'correct') break;
      streak += 1;
    }
    if (streak > 0) streaks.set(key, streak);
  }
  return streaks;
}

export type MemorizeCognitionDerive = (slice: CanonicalEvidenceSliceV2) => Promise<CognitionOutput | null>;

export function buildMemorizeCognitionSlice(
  encounters: readonly MemorizeCognitionEncounter[],
  asOfAt: string,
  watermark: Tick = '0' as Tick,
): CanonicalEvidenceSliceV2 {
  const { events, nodes } = projectMemorizeEvidenceForCognition(encounters);
  return buildCanonicalEvidenceSliceV2({
    clock_watermark: watermark,
    as_of_at: asOfAt,
    authorization: { purpose: ['teaching'], recipient_id: 'memorize-cognition', inputs: [] },
    concept_graph: { nodes, edges: [] },
    events,
    constraints: { budget_min: null, locks: [], deadlines: [] },
    candidate_pool: [],
  });
}

function cognitionLevelFromBelief(
  belief: CognitionBeliefSummary | undefined,
  last: VocabEncounter,
): VocabEncounterSchedule['level'] {
  if (last.signal.outcome !== 'correct') return 0;
  if (!belief || belief.state !== 'observed') {
    return last.signal.hintUsed ? 0 : 1;
  }
  const prob = belief.probability ?? 0.5;
  const sLong = belief.control_state?.s_long ?? 0;
  if (prob < 0.45) return 0;
  if (sLong >= 18 && prob >= 0.85) return 4;
  if (sLong >= 7 && prob >= 0.75) return 3;
  if (sLong >= 1.65 && prob >= 0.60) return 2;
  return 1;
}

/** 将 cognition@6.1 输出权威投影为词条复习排程（零硬编码间隔）。 */
export function projectMemorizeSchedulesFromCognition(
  encounters: readonly MemorizeCognitionEncounter[],
  cognitionOutput: CognitionOutput | null,
  asOfDay?: string,
): { readonly schedules: ReadonlyMap<string, VocabEncounterSchedule>; readonly stoppingSignal?: CognitionStoppingSignal } {
  const byKey = new Map<string, MemorizeCognitionEncounter[]>();
  for (const item of encounters) {
    const list = byKey.get(item.value.key) ?? [];
    list.push(item);
    byKey.set(item.value.key, list);
  }
  const beliefByKc = new Map<string, CognitionBeliefSummary>();
  for (const belief of cognitionOutput?.beliefs_v2 ?? []) {
    beliefByKc.set(belief.kc_id, belief);
  }
  const map = new Map<string, VocabEncounterSchedule>();
  for (const [key, list] of byKey) {
    list.sort((a, b) => a.value.createdAt.localeCompare(b.value.createdAt) || a.ref.id.localeCompare(b.ref.id));
    const lastEntry = list[list.length - 1]!;
    const last = lastEntry.value;
    let lapseStreak = 0;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]!.value.signal.outcome === 'correct') break;
      lapseStreak += 1;
    }
    const kcId = lastEntry.conceptId?.trim() || `vocab:${last.lang}:${last.key}`;
    const belief = beliefByKc.get(kcId);
    const cs = belief?.state === 'observed' ? belief.control_state : undefined;
    const level = cognitionLevelFromBelief(belief, last);
    const today = asOfDay ?? last.day;
    let dueDay: string;
    if (cs) {
      if (cs.r_long < cs.r_mrr) {
        dueDay = today;
      } else if (cs.crossing_at) {
        dueDay = cs.crossing_at.slice(0, 10);
      } else {
        dueDay = addDays(last.day, Math.max(1, Math.min(365, Math.round(cs.s_long))));
      }
    } else {
      dueDay = last.signal.outcome === 'correct' && !last.signal.hintUsed ? addDays(last.day, 1) : last.day;
    }
    map.set(key, {
      key,
      lang: last.lang,
      level,
      dueDay,
      lastOutcome: last.signal.outcome,
      updatedAt: last.createdAt,
      encounters: list.length,
      lapseStreak,
      ...(cs ? { rLong: cs.r_long, rMrr: cs.r_mrr, stabilityDays: cs.s_long, ...(cs.crossing_at ? { crossingAt: cs.crossing_at } : {}) } : {}),
    });
  }
  return {
    schedules: map,
    ...(cognitionOutput?.stopping_signal ? { stoppingSignal: cognitionOutput.stopping_signal } : {}),
  };
}

export async function readVocabEncounterScheduleState(
  tx: ReadTransaction,
  options?: { readonly derive?: MemorizeCognitionDerive; readonly asOf?: string },
): Promise<{ readonly schedules: ReadonlyMap<string, VocabEncounterSchedule>; readonly stoppingSignal?: CognitionStoppingSignal }> {
  const ids = await listFactIds(tx, { types: [vocabEncounterType], purpose: 'teaching', order: 'created_desc' });
  if (!ids.length) return { schedules: new Map() };
  const rows = await readCurrentFactValues(tx, ids);
  const byId = new Map(rows.map(row => [row.id, row]));
  const encounters: MemorizeCognitionEncounter[] = [];
  let latestCreatedAt = '';
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    const row = byId.get(ids[i]!);
    const v = row?.value as VocabEncounter | undefined;
    if (row && v && typeof v.key === 'string' && v.signal && typeof v.createdAt === 'string') {
      if (v.createdAt > latestCreatedAt) latestCreatedAt = v.createdAt;
      encounters.push({ ref: { id: row.id, rev: 1 }, value: v });
    }
  }
  if (!encounters.length) return { schedules: new Map() };
  const asOf = options?.asOf ?? (latestCreatedAt || new Date().toISOString());
  const effectiveAsOf = latestCreatedAt && asOf < latestCreatedAt ? latestCreatedAt : asOf;
  const output = options?.derive
    ? await options.derive(buildMemorizeCognitionSlice(encounters, effectiveAsOf)).catch(() => null)
    : null;
  return projectMemorizeSchedulesFromCognition(encounters, output, effectiveAsOf.slice(0, 10));
}

export async function readVocabEncounterSchedules(
  tx: ReadTransaction,
  options?: { readonly derive?: MemorizeCognitionDerive; readonly asOf?: string },
): Promise<ReadonlyMap<string, VocabEncounterSchedule>> {
  return (await readVocabEncounterScheduleState(tx, options)).schedules;
}
/** 词书列表与客观进度：「已在语境认出 N」= schedule.level ≥ 2 的词条计数，不代表掌握。 */
export async function readVocabDecks(
  tx: ReadTransaction, read: ReadContext,
  options?: { readonly derive?: MemorizeCognitionDerive; readonly asOf?: string },
) {
  const schedules = await readVocabEncounterSchedules(tx, options);
  return (await readVocabDeckBlocks(tx, read)).map(({ id, rev, deck, entries }) => ({
    id, rev, title: deck.title, lang: deck.lang, entryCount: deck.entryCount, mediaCount: deck.mediaCount, enabled: deck.enabled,
    learned: entries.filter(entry => (schedules.get(vocabStudyKey(entry.lang, entry.head))?.level ?? 0) >= 2).length,
    hasAudio: deck.mediaManifest.some(media => media.kind === 'audio'), hasExamples: entries.some(entry => entry.example !== undefined),
  }));
}
/** 今日词书编排词池：启用词书词条 + 仍具教学授权的未撤回个人标词（dueDay ≤ day 才算到期）。 */
export async function readVocabPracticeWords(
  tx: ReadTransaction, read: ReadContext, day: string,
  options?: { readonly derive?: MemorizeCognitionDerive; readonly asOf?: string },
) {
  const schedules = await readVocabEncounterSchedules(tx, options);
  const teach = createCommandReadContext(tx, 'teaching');
  const words: { key: string; head: string; lang: 'en' | 'zh'; origin: 'imported' | 'personal'; dueLevel?: number }[] = [];
  for (const row of await readCurrentFactValues(tx, await listFactIds(tx, { types: [studyMarkType], purpose: 'teaching' }))) {
    const value = row.value as { kind?: string; materialId?: string; materialRev?: number; paperId?: string; paperRev?: number; key?: string; head?: string; language?: 'en' | 'zh'; withdrawn?: boolean };
    if (typeof value.key !== 'string' || typeof value.head !== 'string' || !value.language || value.withdrawn === true) continue;
    if (value.kind === 'material') {
      if (!value.materialId || !value.materialRev || !await readable(() => teach.fact(factId(value.materialId!), { mode: 'pinned', rev: value.materialRev as Revision, requirePurpose: 'teaching' }))) continue;
    } else if (value.kind === 'question') {
      const paper = value.paperId && value.paperRev ? await readable(() => read.fact(factId(value.paperId!), { mode: 'pinned', rev: value.paperRev as Revision })) : undefined;
      const sourceId = (paper?.value as { materialId?: string | null } | undefined)?.materialId;
      if (!paper || (sourceId && !await readable(() => teach.fact(factId(sourceId), { mode: 'following', requirePurpose: 'teaching' })))) continue;
    }
    const key = vocabStudyKey(value.language, value.key), schedule = schedules.get(key);
    words.push({ key, head: value.head, lang: value.language, origin: 'personal', ...(schedule && schedule.dueDay <= day ? { dueLevel: schedule.level } : {}) });
  }
  for (const { deck, entries } of await readVocabDeckBlocks(tx, read)) {
    if (!deck.enabled) continue;
    for (const entry of entries) {
      const key = vocabStudyKey(entry.lang, entry.head), schedule = schedules.get(key);
      if (!words.some(word => word.key === key)) words.push({ key, head: entry.head, lang: entry.lang, origin: 'imported', ...(schedule && schedule.dueDay <= day ? { dueLevel: schedule.level } : {}) });
    }
  }
  return words;
}
/** 统一会话行读取：personal/内置 catalog id/导入 deckId/无参（个人+启用导入词书）；选卡由宿主用 plan 纯逻辑完成。 */
export async function readMemorizeSessionRows(
  tx: ReadTransaction, readers: StudyReaders, read: ReadContext, answer: AnswerReader,
  options: { readonly deckId?: string | null; readonly derive?: MemorizeCognitionDerive; readonly asOf?: string },
): Promise<{ rows: readonly MemorizeSessionRow[]; schedules: ReadonlyMap<string, MemorizeScheduleWithLapse>; stoppingSignal?: CognitionStoppingSignal; source: { kind: string; label: string } } | undefined> {
  const catalog = catalogById(options.deckId ?? null);
  const blocks = catalog || options.deckId === 'personal' ? [] : (await readVocabDeckBlocks(tx, read)).filter(block => options.deckId ? block.id === options.deckId : block.deck.enabled);
  if (options.deckId && !catalog && options.deckId !== 'personal' && !blocks.length) return undefined;
  const rows = new Map<string, MemorizeSessionRow>();
  const backtraces = new Map<string, readonly string[]>();
  const includePersonal = !options.deckId || options.deckId === 'personal';
  const english = memorizeCatalogs[0]!;
  for (const entry of await readStudyEntries(tx, readers, answer)) {
    const first = entry.occurrences[0], key = vocabStudyKey(entry.language, entry.key);
    const trace = entry.occurrences.slice(0, 4).map(occurrence => occurrence.id);
    if (trace.length) backtraces.set(key, trace);
    if (includePersonal) rows.set(key, { key, head: entry.head, lang: entry.language, origin: 'personal',
      gloss: entry.language === 'en' ? ((catalogHead(english, entry.key) as { definition?: string } | undefined)?.definition ?? '') : '',
      ...(first ? { example: first.sentence, backtrace: trace, sourceContext: {
        label: first.title || (first.mark.kind === 'question' ? '原题出处' : '学习材料'),
        href: first.mark.kind === 'question' ? `/papers/${first.mark.paperId}` : `/materials/records/${first.mark.materialId}`,
      } } : {}) });
  }
  for (const block of blocks) {
    const audio = new Set(block.deck.mediaManifest.filter(media => media.kind === 'audio').map(media => media.key));
    for (const entry of block.entries) {
      const key = vocabStudyKey(entry.lang, entry.head), existing = rows.get(key), audioKey = entry.mediaKeys.find(k => audio.has(k));
      const backtrace = existing?.backtrace ?? backtraces.get(key);
      rows.set(key, {
        key, head: existing?.head ?? entry.head, lang: entry.lang, gloss: entry.gloss || existing?.gloss || '', origin: 'imported', deckId: block.id,
        ...(entry.phonetic !== undefined ? { phonetic: entry.phonetic } : existing?.phonetic !== undefined ? { phonetic: existing.phonetic } : {}),
        ...(entry.example !== undefined ? { example: entry.example } : existing?.example !== undefined ? { example: existing.example } : {}),
        ...(entry.cloze !== undefined ? { cloze: entry.cloze } : {}),
        ...(audioKey !== undefined ? { audioKey } : existing?.audioKey !== undefined ? { audioKey: existing.audioKey } : {}),
        ...(backtrace !== undefined ? { backtrace } : {}),
        ...(existing?.sourceContext !== undefined ? { sourceContext: existing.sourceContext } : {}),
      });
    }
  }
  if (catalog) for (const entry of catalog.entries) {
    const isEn = entry.language === 'en';
    const key = isEn ? vocabStudyKey('en', entry.word) : entry.id;
    const backtrace = backtraces.get(key);
    rows.set(key, {
      key, head: isEn ? entry.word : entry.miss.map(at => entry.sentence[at]).join(''), lang: entry.language, origin: 'catalog',
      gloss: isEn ? entry.definition : entry.hint, example: isEn ? entry.example : entry.sentence,
      ...(backtrace !== undefined ? { backtrace } : {}),
    });
  }
  const label = catalog ? catalog.title : options.deckId === 'personal' ? '个人生词本' : blocks[0]?.deck.title ?? '今日一组';
  const scheduleState = await readVocabEncounterScheduleState(tx, {
    ...(options.derive ? { derive: options.derive } : {}),
    ...(options.asOf ? { asOf: options.asOf } : {}),
  });
  return {
    rows: [...rows.values()],
    schedules: scheduleState.schedules,
    ...(scheduleState.stoppingSignal ? { stoppingSignal: scheduleState.stoppingSignal } : {}),
    source: { kind: options.deckId ? 'deck' : 'today', label },
  };
}

export type MemorizeCognitionEncounter = {
  readonly ref: { readonly id: string; readonly rev: number };
  readonly value: VocabEncounter;
  readonly conceptId?: string;
};
export type MemorizeCognitionProjection = {
  readonly events: readonly EvidenceEventV2[];
  readonly nodes: readonly ConceptGraphNodeV2[];
};

/** 将背诵 encounter 规范投影为 cognition@6.1 `memory_discrimination` 证据（含连续 ln(RT) 时长）；受助/揭晓严格标 hinted/solution_seen 零污染。 */
export function projectMemorizeEvidenceForCognition(
  encounters: readonly MemorizeCognitionEncounter[],
): MemorizeCognitionProjection {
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
    const helpLevel: EvidenceEventV2['help_level'] =
      rawOutcome === 'revealed' ? 'solution_seen' : hintUsed ? 'hinted' : 'independent';
    const outcome: EvidenceEventV2['outcome'] = rawOutcome === 'correct' ? 'correct' : 'incorrect';
    const novelty: EvidenceEventV2['item_novelty'] =
      taskMode === 'transfer' ? 'transfer' : taskMode === 'cloze' || taskMode === 'shadow' ? 'isomorphic' : 'same';
    events.push({
      ref: ref.id,
      rev: ref.rev,
      fact_ref: { id: ref.id, rev: ref.rev },
      occurred_at: value.createdAt,
      concept_ids: [kcId],
      item_novelty: novelty,
      help_level: helpLevel,
      outcome,
      claim_ids: [],
      effective_duration_ms: latencyMs,
      representation: taskMode,
      context: 'memory_discrimination',
      attribution_status: 'single_kc_fallback',
    });
  }
  events.sort((a, b) => {
    const ta = Date.parse(a.occurred_at), tb = Date.parse(b.occurred_at);
    return (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb ? ta - tb : a.occurred_at.localeCompare(b.occurred_at))
      || a.ref.localeCompare(b.ref)
      || a.rev - b.rev;
  });
  const nodes: ConceptGraphNodeV2[] = [...kcIds].sort().map(kc_id => ({ kc_id, kli_profile: 'memory_discrimination' }));
  return { events, nodes };
}

const CONFUSABLE_EDGE_KINDS = new Set(['contrasts_with', 'confuses_with', 'confusable']);
const endpointLabels = (raw: unknown): { readonly title: string; readonly aliases: readonly string[] } | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  const title = (typeof v.title === 'string' && v.title.trim()) || (typeof v.name === 'string' && v.name.trim()) || (typeof v.head === 'string' && v.head.trim()) || '';
  if (!title) return undefined;
  const aliases = Array.isArray(v.aliases) ? v.aliases.filter((a): a is string => typeof a === 'string' && Boolean(a.trim())).map(a => a.trim()) : [];
  return { title, aliases };
};

/** 从知识图谱读取教学授权的 `confuses_with / contrasts_with / confusable` 易混邻居映射（D06 fail-closed）。 */
export async function readMemorizeConfusableMap(
  tx: ReadTransaction,
  teachRead: ReadContext,
): Promise<ReadonlyMap<string, readonly string[]>> {
  const edgeIds = await listFactIds(tx, { types: [knowledgeEdgeType], purpose: 'teaching' });
  const cache = new Map<string, { readonly title: string; readonly aliases: readonly string[] } | null>();
  const readEndpoint = async (id: string) => {
    if (cache.has(id)) return cache.get(id) ?? undefined;
    const snap = await readable(() => teachRead.fact(factId(id), { mode: 'following', requirePurpose: 'teaching' }));
    const labels = snap ? endpointLabels(snap.value) : undefined;
    cache.set(id, labels ?? null);
    return labels;
  };
  const neighbors = new Map<string, Set<string>>();
  const link = (sourceId: string, source: { readonly title: string; readonly aliases: readonly string[] }, targetTitle: string) => {
    const keys = [sourceId, source.title, source.title.toLowerCase(), vocabStudyKey('en', source.title), vocabStudyKey('zh', source.title), ...source.aliases];
    for (const k of keys) {
      if (!k) continue;
      const set = neighbors.get(k) ?? new Set<string>();
      set.add(targetTitle);
      neighbors.set(k, set);
    }
  };
  for (const edgeId of edgeIds) {
    const edge = await readable(() => teachRead.fact(edgeId, { mode: 'following', requirePurpose: 'teaching' }));
    if (!edge || edge.type !== knowledgeEdgeType || !edge.value || typeof edge.value !== 'object') continue;
    const raw = edge.value as { kind?: string; from?: { sourceUse?: { id?: string } }; to?: { sourceUse?: { id?: string } } };
    if (!raw.kind || !CONFUSABLE_EDGE_KINDS.has(raw.kind)) continue;
    const fromId = raw.from?.sourceUse?.id, toId = raw.to?.sourceUse?.id;
    if (!fromId || !toId || fromId === toId) continue;
    const [fromLabels, toLabels] = await Promise.all([readEndpoint(fromId), readEndpoint(toId)]);
    if (!fromLabels || !toLabels) continue;
    link(fromId, fromLabels, toLabels.title);
    link(toId, toLabels, fromLabels.title);
  }
  const result = new Map<string, readonly string[]>();
  for (const [k, set] of neighbors) result.set(k, [...set].sort());
  return result;
}

export type MistakeDripInput = {
  readonly dripId: string;
  readonly attemptId: string;
  readonly questionId: string;
  readonly conceptId: string;
  readonly conceptTitle: string;
  readonly errorStage: string;
};
export type MistakeCrystalInput = {
  readonly id: string;
  readonly conceptId: string;
  readonly patternKey: string;
  readonly rule: string;
  readonly sourceIds: readonly string[];
};
const STAGE_LABELS: Record<string, string> = { reading: '审题漏条件', modeling: '建模错位', execution: '计算/推理失误', strategy: '策略偏差', expression: '表达疏漏' };
const FORMULA_HINT = /[$=^√∫∑±×÷≤≥≠≈]/;
const inferCardLang = (text: string): 'en' | 'zh' => (/^[\x20-\x7E]+$/.test(text) && /[A-Za-z]/.test(text) ? 'en' : 'zh');
const inferCardKind = (head: string, gloss: string, conceptId: string, confusableMap?: ReadonlyMap<string, readonly string[]>): MemorizeCardKind =>
  FORMULA_HINT.test(head) || FORMULA_HINT.test(gloss) ? 'formula'
    : (confusableMap?.has(conceptId) || confusableMap?.has(head) || confusableMap?.has(head.toLowerCase())) ? 'concept_pair'
      : 'fact';

/** 将未撤回的错题微卡滴灌与错因规律合并进背诵会话行（带 backtrace 与 sourceContext）。 */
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
  const byConcept = new Map<string, { head: string; gloss: string; example?: string; backtrace: string[]; sourceContext: MemorizeSourceContext }>();
  const hrefFor = (attemptId?: string) => {
    if (!attemptId) return '/review';
    const paperId = input.attemptPaperIds?.get(attemptId);
    return paperId ? `/papers/${paperId}` : `/materials/records/${attemptId}`;
  };
  for (const drip of input.drips ?? []) {
    if (revoked && (revoked.has(drip.dripId) || revoked.has(drip.conceptId) || revoked.has(drip.attemptId) || revoked.has(drip.questionId))) continue;
    const stage = STAGE_LABELS[drip.errorStage] ?? '易错点';
    const head = input.conceptTitles?.get(drip.conceptId) ?? drip.conceptTitle.trim();
    if (!head) continue;
    byConcept.set(drip.conceptId, {
      head,
      gloss: `近期错题易错点（${stage}）：先核对适用条件再作答。`,
      backtrace: [drip.attemptId],
      sourceContext: { label: `来自近期错题 · ${stage}`, href: hrefFor(drip.attemptId) },
    });
  }
  for (const crystal of input.crystals ?? []) {
    if (revoked && (revoked.has(crystal.id) || revoked.has(crystal.conceptId))) continue;
    const head = input.conceptTitles?.get(crystal.conceptId) ?? crystal.patternKey.trim();
    if (!head || !crystal.rule.trim()) continue;
    const existing = byConcept.get(crystal.conceptId);
    const trace = [...new Set([...(existing?.backtrace ?? []), ...crystal.sourceIds])].slice(0, 4);
    byConcept.set(crystal.conceptId, {
      head: existing?.head ?? head,
      gloss: crystal.rule.trim(),
      example: crystal.rule.trim(),
      backtrace: trace,
      sourceContext: existing?.sourceContext ?? { label: `错因微卡 · ${Math.max(1, crystal.sourceIds.length)} 次错题归纳`, href: hrefFor(crystal.sourceIds[0]) },
    });
  }
  if (!byConcept.size) return baseRows;
  const existingByKey = new Map(baseRows.map((row, idx) => [row.key, idx]));
  const updatedBase = [...baseRows];
  const prepended: MemorizeSessionRow[] = [];
  for (const [conceptId, card] of byConcept) {
    const lang = inferCardLang(card.head);
    const key = vocabStudyKey(lang, card.head) || `concept:${conceptId}`;
    const kind = inferCardKind(card.head, card.gloss, conceptId, input.confusableMap);
    const foundIdx = existingByKey.get(key);
    if (foundIdx !== undefined) {
      const prev = updatedBase[foundIdx]!;
      updatedBase[foundIdx] = {
        ...prev,
        kind: prev.kind ?? kind,
        conceptId: prev.conceptId ?? conceptId,
        backtrace: prev.backtrace?.length ? prev.backtrace : card.backtrace,
        sourceContext: prev.sourceContext ?? card.sourceContext,
      };
    } else {
      prepended.push({
        key, head: card.head, lang, gloss: card.gloss, origin: 'personal', kind, conceptId,
        ...(card.example ? { example: card.example } : {}),
        ...(card.backtrace.length ? { backtrace: card.backtrace } : {}),
        sourceContext: card.sourceContext,
      });
    }
  }
  return [...prepended, ...updatedBase];
}
