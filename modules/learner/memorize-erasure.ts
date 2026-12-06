import { createCommandReadContext, factId, isFactNotFound, LifecycleError, listFactIds, readCurrentFactValues, stableId, type FactId, type ReadTransaction } from '@mangekyo/kernel';
import { frozenBankQuestionBasis } from '@mangekyo/module-content/views/asset-contract';
import { eraseVocabDeckCommand, importVocabDeckCommand, updateVocabDeckCommand, vocabDeckChunkCount, vocabDeckChunkId, vocabDeckType } from '@mangekyo/module-content/views/vocab-deck';
import { declareVocabCueCommand, vocabCueType } from './vocab-cue.ts';
import { memorizeCatalogs } from '@mangekyo/module-content/views/memorize-catalog';
import { vocabEncounterType } from './views/vocab-encounter.ts';
import { completeVocabRehearsal, vocabRehearsalType } from './vocab-rehearsal.ts';
import { markStudyText, studyMarkType, withdrawStudyMark } from './study-mark.ts';

type Source = { readonly id: string };
type Question = { readonly kind?: string; readonly sourceQuestionRef?: Source; readonly sourceBasis?: readonly Source[] };
type Paper = { readonly materialId?: string | null; readonly questions?: readonly Question[] };
const every = { includeRetracted: true, matchHistoricalRevisions: true } as const;
const byField = async (tx: ReadTransaction, types: readonly string[], field: string, values: readonly string[]) =>
  (await Promise.all(values.map(value => listFactIds(tx, { types, jsonField: [field, value], ...every })))).flat();

/** D06：交入材料永久删除时，关联的背诵/标词事实与命令载荷全部纳入擦除集合。 */
export async function memorizeErasurePlan(tx: ReadTransaction, materialId: string) {
  const direct = await byField(tx, [vocabCueType, vocabRehearsalType, studyMarkType], 'materialId', [materialId]);
  // 从这份材料生成的试卷按 Owner 裁决保留，但试卷上的标词及其完成记录随原稿一并擦除。
  // 卷的 materialId 与题目的固定来源引用都算：快练卷的 materialId 为 null，题仍可指向交入确认题。
  const sources = new Set<string>([materialId]);
  const affected = new Set<string>();
  const papers = await readCurrentFactValues(tx, await listFactIds(tx, { types: ['activity.workbookPaper'], ...every }));
  const assets = await readCurrentFactValues(tx, await listFactIds(tx, { types: ['content.asset'], ...every }));
  // 题库与图谱题目通过固定 basis 指向原稿；沿这些已存引用匹配，不依赖当前授权。
  const entries = await readCurrentFactValues(tx, await listFactIds(tx, { types: ['activity.workspaceEntry'], ...every }));
  const linked = [...assets, ...entries];
  for (let changed = true; changed;) {
    changed = false;
    for (const item of linked) {
      if (sources.has(String(item.id))) continue;
      const basis = (item.value as { basis?: readonly Source[] })?.basis ?? [];
      if (basis.some(source => sources.has(source.id))) { sources.add(String(item.id)); changed = true; }
    }
  }
  for (const paper of papers) {
    const value = paper.value as Paper;
    const questions = value.questions ?? [];
    // bank 题在发放时把来源题与 sourceBasis 冻结进卷；题目内容可能来自这份材料的确认题。
    if ((value.materialId !== null && value.materialId !== undefined && sources.has(value.materialId))
      || questions.some(question => {
        if (question.kind !== 'bank' || !question.sourceQuestionRef) return false;
        try { return frozenBankQuestionBasis(question).some(source => sources.has(source.id)); }
        catch { return false; }
      })
      || questions.some(question => question.sourceQuestionRef && sources.has(question.sourceQuestionRef.id))) {
      affected.add(String(paper.id));
    }
  }
  const marks = await byField(tx, [studyMarkType], 'paperId', [...affected]);
  const rehearsals = await byField(tx, [vocabRehearsalType], 'cueId', marks);
  const ids: FactId[] = [...new Set([...direct, ...marks, ...rehearsals])];
  return { ids, commandTypes: [declareVocabCueCommand, completeVocabRehearsal, markStudyText, withdrawStudyMark, 'learner.completeStudyMark'] as const };
}

/** D06：整包删除一本导入词书。绝不触碰 learner.studyMark / vocabCue / vocabRehearsal——试卷与阅读原件的标词独立存续。 */
export async function eraseVocabDeckPlan(tx: ReadTransaction, deckId: string, expectedRev?: number) {
  const keyOf = (lang: 'en' | 'zh', head: string) => (lang === 'en' ? head.toLowerCase() : head).replace(/[\s\p{P}\p{S}]/gu, '');
  const entriesOf = async (root: string, entryCount: number) => {
    const chunkIds: FactId[] = [];
    for (let index = 0; index < vocabDeckChunkCount(entryCount); index += 1) chunkIds.push(vocabDeckChunkId(root, index));
    const keys: string[] = [];
    for (const row of await readCurrentFactValues(tx, chunkIds)) {
      for (const entry of (row.value as { entries?: readonly { head?: string; lang?: 'en' | 'zh' }[] }).entries ?? []) {
        if (typeof entry.head === 'string' && entry.lang) keys.push(keyOf(entry.lang, entry.head));
      }
    }
    return { chunkIds, keys };
  };
  const deck = await createCommandReadContext(tx, 'storage').fact(factId(deckId), { mode: 'following' }).catch(error => {
    if (isFactNotFound(error)) return undefined;
    throw error;
  });
  if (!deck || deck.type !== vocabDeckType) throw new LifecycleError(404, '这本词书不存在或已删除。');
  if (expectedRev !== undefined && deck.ref.rev !== expectedRev) throw new LifecycleError(409, '这本词书已在别处更新，请刷新后再试。');
  const { entryCount = 0, mediaCount = 0 } = deck.value as { entryCount?: number; mediaCount?: number };
  const own = await entriesOf(deckId, entryCount);
  const ids = new Set<FactId>([deckId as FactId, ...own.chunkIds]);
  for (const id of await listFactIds(tx, { types: [vocabEncounterType], jsonField: ['deckId', deckId], ...every })) ids.add(id);
  // 停用只是退出今日编排，不是放弃这本词书；其共享词排程仍须保留。
  const kept = new Set<string>();
  for (const row of await readCurrentFactValues(tx, await listFactIds(tx, { types: [studyMarkType] }))) {
    const value = row.value as { key?: string; language?: 'en' | 'zh'; withdrawn?: boolean };
    if (typeof value.key === 'string' && value.withdrawn !== true) kept.add(keyOf(value.language ?? 'en', value.key));
  }
  for (const catalog of memorizeCatalogs) {
    for (const entry of catalog.entries) kept.add(entry.language === 'en' ? keyOf('en', entry.word) : entry.id);
  }
  for (const row of await readCurrentFactValues(tx, await listFactIds(tx, { types: [vocabDeckType] }))) {
    const value = row.value as { entryCount?: number; enabled?: boolean };
    if (String(row.id) === deckId || typeof value.entryCount !== 'number') continue;
    for (const key of (await entriesOf(String(row.id), value.entryCount)).keys) kept.add(key);
  }
  const ownKeys = new Set(own.keys);
  for (const row of await readCurrentFactValues(tx, await listFactIds(tx, { types: [vocabEncounterType], ...every }))) {
    const val = row.value as { key?: string; deckId?: string } | undefined;
    if (!val) continue;
    if (val.deckId === deckId || (typeof val.key === 'string' && ownKeys.has(val.key) && !kept.has(val.key))) ids.add(row.id);
  }
  const liveLegacySchedules = new Set(await listFactIds(tx, { types: ['learner.vocabSchedule'] }));
  for (const key of own.keys) {
    const legacyId = factId(stableId('vocab-schedule', key));
    if (!kept.has(key) && liveLegacySchedules.has(legacyId)) ids.add(legacyId);
  }
  return {
    ids: [...ids],
    hasMedia: mediaCount > 0,
    commandTypes: [importVocabDeckCommand, updateVocabDeckCommand, eraseVocabDeckCommand, 'learner.recordVocabEncounter'] as const,
  };
}
