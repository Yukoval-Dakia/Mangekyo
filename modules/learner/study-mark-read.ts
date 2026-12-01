import { factId, listFactIds, readable, type FactId, type ReadContext, type ReadTransaction } from '@mangekyo/kernel';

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

type Scope = {
  readonly learner: string;
  query<Row>(sql: string, params: readonly (string | number | null | readonly string[])[]): Promise<{ rows: readonly Row[] }>;
};
export type SubmittedFeedback = { readonly state: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unknown' | 'unsubmitted'; readonly text: string | null };
export type AnswerReader = (attemptId: string, questionId: string) => Promise<SubmittedFeedback | undefined>;
type QuestionText = Parameters<typeof readStudySource>[2];

/**
 * 出处读取统一走教学用途。材料读不到、题目撤权或来源删除时该处直接省略，
 * 不返回标题、残句、作答，也不返回「曾有几处」——隐藏计数本身也可能泄露。
 */
export async function readStudyOccurrence(scope: Scope, readers: StudyReaders, ref: { id: string; rev: number }, questionText: QuestionText, answer: AnswerReader): Promise<StudyOccurrence | undefined> {
  const fact = await readable(() => readers.question.fact(factId(ref.id), { mode: 'pinned', rev: ref.rev as never }));
  if (!fact || fact.type !== studyMarkType) return;
  const mark = studyMark(fact.value);
  const source = await readStudySource(readers, mark, questionText);
  if (!source || !studySlice(source.text, mark)) return;
  const excerpt = studySentence(source.text, mark.start, mark.end);
  const occurrence: StudyOccurrence = { ...ref, mark, title: source.title, text: source.text, sentence: excerpt.sentence, wordIndex: excerpt.wordIndex,
    ...(mark.kind === 'question' ? { questionId: mark.questionId, questionTitle: `第 ${mark.questionId.replace(/^q/, '')} 题` } : {}) };
  if (mark.kind !== 'question') return occurrence;
  const judged = await submittedAnswer(scope, readers.question, mark, answer);
  return judged === undefined ? { ...occurrence, answer: { state: mark.attemptId ? 'unknown' : 'unsubmitted', text: null } } : { ...occurrence, answer: judged };
}

/** 只认绑定的那次真实作答；没有就如实未交卷，不猜分。 */
async function submittedAnswer(scope: Scope, read: Pick<ReadContext, 'fact'>, mark: Extract<StudyMark, { kind: 'question' }>, answer: AnswerReader) {
  if (!mark.attemptId) {
    const { rows } = await scope.query<{ id: string }>(`SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.type=$2 AND r.data->>'paperId'=$3 ORDER BY f.created_tick DESC LIMIT 1`, [scope.learner, 'activity.workbookAttempt', mark.paperId]);
    if (!rows[0]) return undefined;
    return answerOf(read, answer, rows[0].id, mark);
  }
  return answerOf(read, answer, mark.attemptId, mark);
}

async function answerOf(read: Pick<ReadContext, 'fact'>, answer: AnswerReader, attemptId: string, mark: Extract<StudyMark, { kind: 'question' }>) {
  const feedback = await answer(attemptId, mark.questionId);
  if (!feedback) return undefined;
  return feedback;
}

/** 个人复习：同一规范化键的全部可读出处合成 1 项，最近标记在前，每天最多 limit 项。 */
export async function readStudyEntries(tx: ReadTransaction & Scope, readers: StudyReaders, questionText: QuestionText, answer: AnswerReader, limit = 8): Promise<StudyEntry[]> {
  const ids = await listFactIds(tx, { types: [studyMarkType], purpose: 'storage', order: 'changed_desc' });
  const entries = new Map<string, StudyOccurrence[]>();
  for (const id of ids) {
    const occurrence = await readStudyOccurrence(tx, readers, { id, rev: 1 }, questionText, answer);
    if (!occurrence) continue;
    entries.set(occurrence.mark.key, [...(entries.get(occurrence.mark.key) ?? []), occurrence]);
  }
  return [...entries].slice(0, limit).map(([key, marks]) => ({
    key, language: marks[0]!.mark.language, head: marks[0]!.mark.head, occurrences: marks,
  }));
}
