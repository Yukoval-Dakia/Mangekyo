import { createCommandReadContext, factId, listFactIds, readable, readCurrentFactValues, stableId, type ReadContext, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import { catalogById, catalogHead, memorizeCatalogs, type Catalog, type CatalogEntry } from '@mangekyo/module-content/facts/memorize-catalog';
import { vocabDeck, vocabDeckChunkId, vocabDeckType, type VocabDeck, type VocabDeckEntry } from '@mangekyo/module-content/facts/vocab-deck';
import { vocabScheduleType, type MemorizeTaskMode, type SessionRow, type VocabScheduleState } from './memorize-schedule.ts';
import { vocabStudyKey } from './vocab-encounter.ts';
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
export async function readMemorizeOverview(tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader, day: string, limit: number, storage?: ReadContext) {
  const personal = await readDeckCards(tx, readers, progressRead, answer, day, limit);
  const progress = await Promise.all(memorizeCatalogs.map(catalog => catalogProgress(tx, progressRead, catalog, day)));
  const decks = storage ? await readVocabDecks(tx, storage) : [];
  return { day, personal, decks, catalogs: memorizeCatalogs.map((catalog, index) => ({ id: catalog.id, title: catalog.title, language: catalog.language, builtin: true, progress: progress[index] })) };
}

export async function readMemorizeQueue(tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, answer: AnswerReader, day: string, deckId: string | null, size: number) {
  const deck = deckId && deckId !== 'personal' ? await readCatalogQueue(tx, readers, progressRead, answer, deckId, day, size) : undefined;
  const overview = await readMemorizeOverview(tx, readers, progressRead, answer, day, deckId === 'personal' ? size : 8);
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
async function scheduleMap(tx: ReadTransaction, read: ReadContext) {
  const values = await readCurrentFactValues(tx, await listFactIds(tx, { types: [vocabScheduleType], purpose: 'teaching' }));
  const map = new Map<string, VocabScheduleState>();
  for (const row of values) {
    const value = row.value as VocabScheduleState;
    if (value && typeof value.key === 'string') map.set(value.key, value);
  }
  return map;
}
/** 词书列表与客观进度：「已在语境认出 N」= schedule.level ≥ 2 的词条计数，不代表掌握。 */
export async function readVocabDecks(tx: ReadTransaction, read: ReadContext) {
  const schedules = await scheduleMap(tx, read);
  return (await readVocabDeckBlocks(tx, read)).map(({ id, rev, deck, entries }) => ({
    id, rev, title: deck.title, lang: deck.lang, entryCount: deck.entryCount, mediaCount: deck.mediaCount, enabled: deck.enabled,
    learned: entries.filter(entry => (schedules.get(vocabStudyKey(entry.lang, entry.head))?.level ?? 0) >= 2).length,
    hasAudio: deck.mediaManifest.some(media => media.kind === 'audio'), hasExamples: entries.some(entry => entry.example !== undefined),
  }));
}
/** 今日词书编排词池：启用词书词条 + 仍具教学授权的未撤回个人标词（dueDay ≤ day 才算到期）。 */
export async function readVocabPracticeWords(tx: ReadTransaction, read: ReadContext, day: string) {
  const schedules = await scheduleMap(tx, read);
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
  options: { readonly deckId?: string | null },
): Promise<{ rows: readonly SessionRow[]; schedules: ReadonlyMap<string, VocabScheduleState>; source: { kind: string; label: string } } | undefined> {
  const catalog = catalogById(options.deckId ?? null);
  const blocks = catalog || options.deckId === 'personal' ? [] : (await readVocabDeckBlocks(tx, read)).filter(block => options.deckId ? block.id === options.deckId : block.deck.enabled);
  if (options.deckId && !catalog && options.deckId !== 'personal' && !blocks.length) return undefined;
  const rows = new Map<string, SessionRow>();
  const backtraces = new Map<string, readonly string[]>();
  const includePersonal = !options.deckId || options.deckId === 'personal';
  const english = memorizeCatalogs[0]!;
  for (const entry of await readStudyEntries(tx, readers, answer)) {
    const first = entry.occurrences[0], key = vocabStudyKey(entry.language, entry.key);
    const trace = entry.occurrences.slice(0, 4).map(occurrence => occurrence.id);
    if (trace.length) backtraces.set(key, trace);
    if (includePersonal) rows.set(key, { key, head: entry.head, lang: entry.language, origin: 'personal',
      gloss: entry.language === 'en' ? ((catalogHead(english, entry.key) as { definition?: string } | undefined)?.definition ?? '') : '',
      ...(first ? { example: first.sentence, backtrace: trace } : {}) });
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
  return { rows: [...rows.values()], schedules: await scheduleMap(tx, read), source: { kind: options.deckId ? 'deck' : 'today', label } };
}
