import {
  factId, isFactUnavailable, listFactIds, readable,
  type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { materialType } from './library-values.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { historicalWorkbookMount, withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import { openWorkbookCorrectionSource } from './workbook-correction.ts';
import {
  workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, WorkbookSourceMismatch,
  type WorkbookPaper, type WorkbookQuestion,
} from './views/workbook-values.ts';

type Read = { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> };
const unavailable = (error: unknown) => isFactUnavailable(error) || error instanceof WorkbookSourceMismatch;

export async function openWorkbookStudySource(
  scope: ActivityEvidenceReadScope, read: Read, teaching: Pick<ReadContext, 'fact'>,
  paperId: FactId, submission: FactSnapshot, itemId: string,
) {
  if (submission.type !== workbookAttemptType) return;
  const attempt = workbookAttempt(submission.value);
  const question = attempt.paper.questions.find(item => item.id === itemId);
  if (!question || !attempt.feedback.some(item => item.questionId === itemId && item.answer !== null)) return;
  try {
    const mount = await historicalWorkbookMount(scope, paperId, submission, read, unavailable);
    if (!mount?.attemptRef) return;
    await openWorkbookCorrectionSource(withWorkbookWorkspaceBasis(teaching), attempt.paper.materialId, question);
    await readFrozenWorkbookBank(read, attempt.paper);
    return { paper: mount.paper, attempt: mount.attemptRef, itemId, href: `/papers/${paperId}?${new URLSearchParams({ attempt: mount.attemptRef.id, item: itemId })}` };
  } catch (error) {
    if (!unavailable(error)) throw error;
    return undefined;
  }
}

export async function readFrozenQuestionText(
  scope: ReadTransaction, read: Read, teaching: Pick<ReadContext, 'fact'>,
  paperId: string, paperRev: number, questionId: string, attemptId: string | undefined,
): Promise<{ title: string; text: string } | undefined> {
  const verify = async (paper: WorkbookPaper, question: WorkbookQuestion) => {
    try {
      if (paper.materialId !== null) {
        const material = await teaching.fact(factId(paper.materialId), { mode: 'following', requirePurpose: 'teaching' });
        if (material.type !== materialType) throw new WorkbookSourceMismatch('来源材料当前不可读取。');
      }
      await readFrozenWorkbookBank(teaching, paper);
      if (question.kind !== 'bank' && question.sourceQuestionRef) {
        const source = await withWorkbookWorkspaceBasis(teaching).fact(factId(question.sourceQuestionRef.id), {
          mode: 'pinned', rev: question.sourceQuestionRef.rev, requirePurpose: 'teaching',
        });
        if (source.type !== 'content.asset' && source.type !== 'activity.workspaceEntry') {
          throw new WorkbookSourceMismatch('来源题目当前不可读取。');
        }
      }
      return { title: paper.title, text: question.prompt };
    } catch (error) {
      if (!unavailable(error)) throw error;
      return undefined;
    }
  };
  const submitted = attemptId ? factId(attemptId)
    : (await listFactIds(scope, { types: [workbookAttemptType], purpose: 'storage', jsonField: ['paperId', paperId], order: 'created_desc', limit: 1 }))[0];
  let paper: WorkbookPaper | undefined;
  if (submitted) {
    const fact = await readable(() => read.fact(submitted, { mode: 'following' }));
    const attempt = fact?.type === workbookAttemptType ? workbookAttempt(fact.value) : undefined;
    paper = attempt?.paperId === paperId ? attempt.paper : undefined;
  } else {
    const fact = await readable(() => read.fact(factId(paperId), { mode: 'pinned', rev: paperRev as Revision }));
    paper = fact?.type === workbookPaperType ? workbookPaper(fact.value) : undefined;
  }
  const question = paper?.questions.find(item => item.id === questionId);
  return paper && question ? verify(paper, question) : undefined;
}

export async function readSubmittedFeedback(
  read: Read, attemptId: string, questionId: string,
): Promise<{ readonly state: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unknown' | 'unsubmitted'; readonly text: string | null } | undefined> {
  const fact = await readable(() => read.fact(factId(attemptId), { mode: 'following' }));
  const feedback = fact?.type === workbookAttemptType ? workbookAttempt(fact.value).feedback.find(item => item.questionId === questionId) : undefined;
  if (!feedback) return;
  const known = ['correct', 'incorrect', 'partial', 'pending'] as const;
  const state = feedback.answer == null ? 'unsubmitted' : (known as readonly string[]).includes(feedback.result) ? feedback.result as (typeof known)[number] : 'unknown';
  return { state, text: feedback.answer == null ? null : String(feedback.answer) };
}
