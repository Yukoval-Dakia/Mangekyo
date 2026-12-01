import { factId, listFactIds, readable, type ReadTransaction } from '@mangekyo/kernel';

import { readStudySource, studyMark, studyMarkType, studySentence, studySlice, type StudyMark, type StudyReaders } from './study-mark.ts';

/** 一处仍可读的出处。原句、题面与作答都在读取时从绑定版本取，不落进标词事实。 */
export type StudyOccurrence = {
  readonly id: string; readonly rev: number; readonly mark: StudyMark;
  readonly title: string; readonly text: string; readonly questionId?: string; readonly questionTitle?: string;
  readonly sentence: string; readonly wordIndex: number;
  readonly answer?: { readonly state: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unknown' | 'unsubmitted'; readonly text: string | null };
};
export type StudyEntry = {
  readonly key: string; readonly language: 'en' | 'zh'; readonly head: string;
  readonly occurrences: readonly StudyOccurrence[];
};

export type SubmittedFeedback = { readonly state: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unknown' | 'unsubmitted'; readonly text: string | null };
export type AnswerReader = (attemptId: string, questionId: string) => Promise<SubmittedFeedback | undefined>;
type QuestionText = Parameters<typeof readStudySource>[2];

/**
 * 出处读取统一走教学用途。材料读不到、题目撤权或来源删除时该处直接省略，
 * 不返回标题、残句、作答，也不返回「曾有几处」——隐藏计数本身也可能泄露。
 */
export async function readStudyOccurrence(tx: ReadTransaction, readers: StudyReaders, id: string, questionText: QuestionText, answer: AnswerReader): Promise<StudyOccurrence | undefined> {
  const fact = await readable(() => readers.question.fact(factId(id), { mode: 'following' }));
  if (!fact || fact.type !== studyMarkType) return;
  const mark = studyMark(fact.value);
  // 撤回是 correct 而非墓碑：读到 withdrawn 直接视为不存在，绝不渲染原句/标题/作答。
  if (mark.withdrawn === true) return;
  const source = await readStudySource(readers, mark, questionText);
  if (!source || !studySlice(source.text, mark)) return;
  const excerpt = studySentence(source.text, mark.start, mark.end);
  const occurrence: StudyOccurrence = { id: fact.ref.id, rev: fact.ref.rev, mark, title: source.title, text: source.text, sentence: excerpt.sentence, wordIndex: excerpt.wordIndex,
    ...(mark.kind === 'question' ? { questionId: mark.questionId, questionTitle: `第 ${mark.questionId.replace(/^q/, '')} 题` } : {}) };
  if (mark.kind !== 'question') return occurrence;
  const [attemptId] = mark.attemptId ? [mark.attemptId] : await listFactIds(tx, {
    types: ['activity.workbookAttempt'], purpose: 'storage', jsonField: ['paperId', mark.paperId], order: 'created_desc', limit: 1,
  });
  const judged = attemptId ? await answer(attemptId, mark.questionId) : undefined;
  return judged === undefined ? { ...occurrence, answer: { state: mark.attemptId ? 'unknown' : 'unsubmitted', text: null } } : { ...occurrence, answer: judged };
}

export async function readStudyEntries(tx: ReadTransaction, readers: StudyReaders, questionText: QuestionText, answer: AnswerReader): Promise<StudyEntry[]> {
  const ids = await listFactIds(tx, { types: [studyMarkType], purpose: 'storage', order: 'changed_desc' });
  const entries = new Map<string, StudyOccurrence[]>();
  for (const id of ids) {
    const occurrence = await readStudyOccurrence(tx, readers, id, questionText, answer);
    if (!occurrence) continue;
    entries.set(occurrence.mark.key, [...(entries.get(occurrence.mark.key) ?? []), occurrence]);
  }
  return [...entries].map(([key, marks]) => ({
    key, language: marks[0]!.mark.language, head: marks[0]!.mark.head, occurrences: marks,
  }));
}
