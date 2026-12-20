import { factId, listFactIds, listLiveFactRows, readable, type ReadTransaction } from '@mangekyo/kernel';

import { studyMark } from '../facts/vocabulary/study-mark.ts';
import { studyMarkType, type StudyMark } from './study-mark-values.ts';
import { readStudySource, studySentence, studySlice, type StudyReaders } from './study-mark.ts';

/** 一处仍可读的出处。原句、题面与作答都在读取时从绑定版本取，不落进标词事实。 */
export type StudyOccurrence = {
  readonly id: string; readonly rev: number; readonly mark: StudyMark;
  readonly purpose: readonly string[];
  readonly title: string; readonly text: string; readonly questionId?: string; readonly questionTitle?: string;
  readonly sentence: string; readonly wordIndex: number;
  readonly answer?: SubmittedFeedback;
};
export type StudyEntry = {
  readonly key: string; readonly language: 'en' | 'zh'; readonly head: string;
  readonly occurrences: readonly StudyOccurrence[];
};

export type SubmittedFeedback = { readonly state: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unknown' | 'unsubmitted'; readonly text: string | null };
export type AnswerReader = (attemptId: string, questionId: string) => Promise<SubmittedFeedback | undefined>;

/**
 * 出处读取统一走教学用途。材料读不到、题目撤权或来源删除时该处直接省略，
 * 不返回标题、残句、作答，也不返回「曾有几处」——隐藏计数本身也可能泄露。
 */
export async function readStudyOccurrence(tx: ReadTransaction, readers: StudyReaders, id: string, answer: AnswerReader): Promise<StudyOccurrence | undefined> {
  const fact = await readable(() => readers.question.fact(factId(id), { mode: 'following' }));
  if (!fact || fact.type !== studyMarkType) return;
  const mark = studyMark(fact.value);
  const opened = await openStudyMark(tx, readers, mark, answer);
  if (!opened) return;
  const { source, feedback } = opened;
  const excerpt = studySentence(source.text, mark.start, mark.end);
  return {
    id: fact.ref.id,
    rev: fact.ref.rev,
    mark,
    purpose: fact.purpose,
    title: source.title,
    text: source.text,
    ...excerpt,
    ...(mark.kind === 'question'
      ? { questionId: mark.questionId, questionTitle: `第 ${mark.questionId.replace(/^q/, '')} 题` }
      : {}),
    ...(feedback && { answer: feedback }),
  };
}

async function openStudyMark(tx: ReadTransaction, readers: StudyReaders, mark: StudyMark, answer: AnswerReader) {
  // 撤回是 correct 而非墓碑：读到 withdrawn 直接视为不存在，绝不渲染原句/标题/作答。
  if (mark.withdrawn === true) return;
  const source = await readStudySource(readers, mark);
  if (!source || !studySlice(source.text, mark)) return;
  if (mark.kind !== 'question') return { source };
  const [attemptId] = mark.attemptId ? [mark.attemptId] : await listFactIds(tx, {
    types: ['activity.workbookAttempt'], purpose: 'storage', jsonField: ['paperId', mark.paperId], order: 'created_desc', limit: 1,
  });
  const judged = attemptId ? await answer(attemptId, mark.questionId) : undefined;
  if (attemptId && !judged) return;
  return { source, feedback: judged ?? { state: 'unsubmitted' as const, text: null } };
}

/** 计划只取可从原文重新定位的词，按教学用途批量读取标记，不把题面或作答带入候选。 */
export async function readPracticeStudyMarks(tx: ReadTransaction, readers: StudyReaders, answer: AnswerReader) {
  const marks: StudyMark[] = [];
  const rows = await listLiveFactRows(tx, { types: [studyMarkType], purpose: 'teaching', order: 'changed_desc' });
  for (const row of rows) {
    if (!row.purpose.includes('storage') && !row.purpose.includes('all')) continue;
    let mark: StudyMark;
    try {
      mark = studyMark(row.data);
    } catch {
      continue;
    }
    if (await openStudyMark(tx, readers, mark, answer)) marks.push(mark);
  }
  return marks;
}

export async function readStudyEntriesBounded(
  tx: ReadTransaction,
  readers: StudyReaders,
  answer: AnswerReader,
  options: Readonly<{ limit?: number; purpose?: string }> = {},
): Promise<{ readonly entries: StudyEntry[]; readonly truncated: boolean }> {
  const purpose = options.purpose ?? 'storage';
  const limit = options.limit;
  const ids = await listFactIds(tx, {
    types: [studyMarkType],
    purpose,
    order: 'changed_desc',
    ...(limit !== undefined ? { limit: limit + 1 } : {}),
  });
  const truncated = limit !== undefined && ids.length > limit;
  const pageIds = limit !== undefined ? ids.slice(0, limit) : ids;
  const occurrences: StudyOccurrence[] = [];
  for (const id of pageIds) {
    const occurrence = await readStudyOccurrence(tx, readers, id, answer);
    if (occurrence) occurrences.push(occurrence);
  }
  const grouped = Map.groupBy(occurrences, occurrence => occurrence.mark.key);
  const entries = [...grouped].map(([key, marks]) => ({
    key, language: marks[0]!.mark.language, head: marks[0]!.mark.head, occurrences: marks,
  }));
  return { entries, truncated };
}

export async function readStudyEntries(
  tx: ReadTransaction, readers: StudyReaders, answer: AnswerReader,
): Promise<StudyEntry[]> {
  return (await readStudyEntriesBounded(tx, readers, answer)).entries;
}
