import { factId, isFactUnavailable, type FactId, type FactSnapshot, type ReadContext, type Revision } from '@mangekyo/kernel';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { historicalWorkbookMount, withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import { openWorkbookCorrectionSource } from './workbook-correction.ts';
import { workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, WorkbookSourceMismatch } from './workbook-values.ts';

type Read = { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> };

export async function openWorkbookStudySource(
  scope: ActivityEvidenceReadScope, read: Read, teaching: Pick<ReadContext, 'fact'>, paperId: FactId, submission: FactSnapshot, itemId: string,
) {
  if (submission.type !== workbookAttemptType) return;
  const attempt = workbookAttempt(submission.value);
  const question = attempt.paper.questions.find(item => item.id === itemId);
  if (!question || !attempt.feedback.some(item => item.questionId === itemId && item.answer !== null)) return;
  const unavailable = (error: unknown) => isFactUnavailable(error) || error instanceof WorkbookSourceMismatch;
  try {
    const mount = await historicalWorkbookMount(scope, paperId, submission, read, unavailable);
    if (!mount?.attemptRef) return;
    await openWorkbookCorrectionSource(withWorkbookWorkspaceBasis(teaching), attempt.paper.materialId, question);
    await readFrozenWorkbookBank(read, attempt.paper);
    const query = new URLSearchParams({ attempt: mount.attemptRef.id, item: itemId });
    return { paper: mount.paper, attempt: mount.attemptRef, itemId, href: `/papers/${paperId}?${query}` };
  } catch (error) {
    if (!unavailable(error)) throw error;
    return undefined;
  }
}

/**
 * 标记时绑定的那次作答里冻结的题面：优先读绑定的 attemptId，没有就取该卷最近一次提交。
 * 只返回题干文本与卷名，不附带作答；作答由调用方按同一 attempt 读取。
 */
export async function readFrozenQuestionText(
  scope: ActivityEvidenceReadScope, read: Read, paperId: string, paperRev: number, questionId: string, attemptId: string | undefined,
): Promise<{ title: string; text: string } | undefined> {
  const open = async (id: string) => {
    const fact = await read.fact(factId(id), { mode: 'following' });
    if (fact.type !== workbookAttemptType) return;
    const attempt = workbookAttempt(fact.value);
    if (attempt.paperId !== paperId) return;
    const question = attempt.paper.questions.find(item => item.id === questionId);
    return question ? { title: attempt.paper.title, text: question.prompt } : undefined;
  };
  if (attemptId) return open(attemptId);
  const { rows } = await scope.query<{ id: string }>(`SELECT f.id FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
    WHERE f.learner_id=$1 AND f.type=$2 AND r.data->>'paperId'=$3 ORDER BY f.created_tick DESC LIMIT 1`, [scope.learner, workbookAttemptType, paperId]);
  if (rows[0]) return open(rows[0].id);
  // 标记时还没交卷：题面取标记所绑定的试卷版本，不读当前版本。
  const paper = await read.fact(factId(paperId), { mode: 'pinned', rev: paperRev as Revision });
  if (paper.type !== workbookPaperType) return;
  const question = workbookPaper(paper.value).questions.find(item => item.id === questionId);
  return question ? { title: workbookPaper(paper.value).title, text: question.prompt } : undefined;
}

/** 那次真实作答在某题的判分：原样返回，不猜分、不补全。 */
export async function readSubmittedFeedback(
  read: Read, attemptId: string, questionId: string,
): Promise<{ readonly state: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unknown' | 'unsubmitted'; readonly text: string | null } | undefined> {
  const fact = await read.fact(factId(attemptId), { mode: 'following' }).catch(() => undefined);
  if (!fact || fact.type !== workbookAttemptType) return undefined;
  const feedback = workbookAttempt(fact.value).feedback.find(item => item.questionId === questionId);
  if (!feedback) return undefined;
  const state = feedback.answer == null ? 'unsubmitted' : feedback.result === 'correct' ? 'correct' : feedback.result === 'incorrect' ? 'incorrect' : feedback.result === 'partial' ? 'partial' : feedback.result === 'pending' ? 'pending' : 'unknown';
  return { state, text: feedback.answer == null ? null : String(feedback.answer) };
}
