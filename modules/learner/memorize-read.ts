import { factId, listFactIds, readable, stableId, type ReadContext, type ReadTransaction } from '@mangekyo/kernel';
import { catalogById, catalogHead, memorizeCatalogs, type Catalog, type CatalogEntry } from '@mangekyo/module-content/facts/memorize-catalog';
import { readStudyEntries, readStudyOccurrence, type AnswerReader, type StudyEntry } from './study-mark-read.ts';
import type { StudyReaders } from './study-mark.ts';
import { markStudyText, studyKey, studyMark, studyMarkId, withdrawStudyMark } from './study-mark.ts';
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
export async function readDeckCards(tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, questionText: Parameters<typeof readStudyEntries>[2], answer: AnswerReader, day: string, limit = 8): Promise<readonly DeckCard[]> {
  const entries = await readStudyEntries(tx, readers, questionText, answer);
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
export async function readMemorizeOverview(tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, questionText: Parameters<typeof readStudyEntries>[2], answer: AnswerReader, day: string, limit: number) {
  const personal = await readDeckCards(tx, readers, progressRead, questionText, answer, day, limit);
  const progress = await Promise.all(memorizeCatalogs.map(catalog => catalogProgress(tx, progressRead, catalog, day)));
  return { day, personal, catalogs: memorizeCatalogs.map((catalog, index) => ({ id: catalog.id, title: catalog.title, language: catalog.language, builtin: true, progress: progress[index] })) };
}

export async function readMemorizeQueue(tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, questionText: Parameters<typeof readStudyEntries>[2], answer: AnswerReader, day: string, deckId: string | null, size: number) {
  const deck = deckId && deckId !== 'personal' ? await readCatalogQueue(tx, readers, progressRead, questionText, answer, deckId, day, size) : undefined;
  const overview = await readMemorizeOverview(tx, readers, progressRead, questionText, answer, day, deckId === 'personal' ? size : 8);
  return { deck, ...overview };
}

/** 单条回看：读不到或撤权即 undefined，由宿主转成 404，不泄露标题与残句。 */
export async function readMemorizeOccurrence(tx: ReadTransaction, readers: StudyReaders, questionText: Parameters<typeof readStudyEntries>[2], answer: AnswerReader, id: string) {
  return readStudyOccurrence(tx, readers, id, questionText, answer);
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
export async function prepareMemorizeCompletion(tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, questionText: Parameters<typeof readStudyEntries>[2], answer: AnswerReader,
  input: { readonly kind: 'catalog' | 'personal'; readonly id: string; readonly day: string; readonly entryId?: string },
) {
  if (input.kind === 'catalog') {
    const entry = catalogRead({ catalogId: input.id, entryId: input.entryId, day: input.day });
    if (await catalogReadToday(progressRead, entry.catalogId, entry.entryId, entry.day)) return undefined;
    return { type: 'learner.readCatalogEntry', id: `${entry.catalogId}:${entry.entryId}:${entry.day}`, input: entry };
  }
  const found = await readStudyOccurrence(tx, readers, input.id, questionText, answer);
  if (!found) return null;
  return { type: 'learner.completeStudyMark', id: `${found.id}:${found.rev}:${input.day}`,
    input: { cueId: found.id, cueRev: found.rev, materialId: found.mark.kind === 'material' ? found.mark.materialId : found.mark.paperId, day: input.day } };
}

/** 词书队列：按词书顺序取下一组未读词条；同词若已在真题标过，把出处一并带上。 */
export async function readCatalogQueue(tx: ReadTransaction, readers: StudyReaders, progressRead: ReadContext, questionText: Parameters<typeof readStudyEntries>[2], answer: AnswerReader, catalogId: string, day: string, size = 20) {
  const catalog = catalogById(catalogId);
  if (!catalog || (catalog.language !== 'en' && catalog.language !== 'zh')) return undefined;
  const personal = await readStudyEntries(tx, readers, questionText, answer);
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
