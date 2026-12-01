import { factId, isFactUnavailable, listFactIds, readable, type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { materialType } from './library-values.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { historicalWorkbookMount, withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import { openWorkbookCorrectionSource } from './workbook-correction.ts';
import { workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, WorkbookSourceMismatch, type WorkbookPaper, type WorkbookQuestion } from './workbook-values.ts';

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
  scope: ReadTransaction, read: Read, teaching: Pick<ReadContext, 'fact'>, paperId: string, paperRev: number, questionId: string, attemptId: string | undefined,
): Promise<{ title: string; text: string } | undefined> {
  const open = async (id: string) => {
    const fact = await readable(() => read.fact(factId(id), { mode: 'following' }));
    if (fact?.type !== workbookAttemptType) return;
    const attempt = workbookAttempt(fact.value);
    const question = attempt.paper.questions.find(item => item.id === questionId);
    if (!question || attempt.paperId !== paperId) return;
    return { paper: attempt.paper, question, title: attempt.paper.title };
  };
  const source = async (paper: WorkbookPaper, question: WorkbookQuestion) => {
    try {
      if (paper.materialId !== null) {
        const material = await teaching.fact(factId(paper.materialId), { mode: 'following', requirePurpose: 'teaching' });
        if (material.type !== materialType) throw new WorkbookSourceMismatch('来源材料当前不可读取。');
      }
      await readFrozenWorkbookBank(teaching, paper);
      if (question.kind !== 'bank' && question.sourceQuestionRef) {
        const source = await withWorkbookWorkspaceBasis(teaching).fact(factId(question.sourceQuestionRef.id), { mode: 'pinned', rev: question.sourceQuestionRef.rev, requirePurpose: 'teaching' });
        if (source.type !== 'content.asset' && source.type !== 'activity.workspaceEntry') throw new WorkbookSourceMismatch('来源题目当前不可读取。');
      }
      return { title: paper.title, text: question.prompt };
    } catch (error) {
      if (isFactUnavailable(error) || error instanceof WorkbookSourceMismatch) return undefined;
      throw error;
    }
  };
  const submitted = attemptId ? factId(attemptId)
    : (await listFactIds(scope, { types: [workbookAttemptType], purpose: 'storage', jsonField: ['paperId', paperId], order: 'created_desc', limit: 1 }))[0];
  if (submitted) return open(submitted).then(found => found && source(found.paper, found.question));
  // 标记时还没交卷：题面取标记所绑定的试卷版本，不读当前版本。
  const paper = await readable(() => read.fact(factId(paperId), { mode: 'pinned', rev: paperRev as Revision }));
  if (paper?.type !== workbookPaperType) return;
  const frozen = workbookPaper(paper.value), question = frozen.questions.find(item => item.id === questionId);
  return question && source(frozen, question);
}

/** 那次真实作答在某题的判分：原样返回，不猜分、不补全。 */
export async function readSubmittedFeedback(
  read: Read, attemptId: string, questionId: string,
): Promise<{ readonly state: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unknown' | 'unsubmitted'; readonly text: string | null } | undefined> {
  const fact = await readable(() => read.fact(factId(attemptId), { mode: 'following' }));
  if (!fact || fact.type !== workbookAttemptType) return undefined;
  const feedback = workbookAttempt(fact.value).feedback.find(item => item.questionId === questionId);
  if (!feedback) return undefined;
  const state = feedback.answer == null ? 'unsubmitted' : feedback.result === 'correct' ? 'correct' : feedback.result === 'incorrect' ? 'incorrect' : feedback.result === 'partial' ? 'partial' : feedback.result === 'pending' ? 'pending' : 'unknown';
  return { state, text: feedback.answer == null ? null : String(feedback.answer) };
}
