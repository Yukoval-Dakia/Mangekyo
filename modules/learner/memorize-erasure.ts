import { listFactIds, readCurrentFactValues, type FactId, type ReadTransaction } from '@mangekyo/kernel';
import { frozenBankQuestionBasis } from '@mangekyo/module-content/facts/asset-contract';
import { declareVocabCueCommand, vocabCueType } from './vocab-cue.ts';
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
