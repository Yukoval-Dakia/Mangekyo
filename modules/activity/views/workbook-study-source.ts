import {
  factId, listFactIds, readable,
  type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel';
import type { ActivityEvidenceReadScope } from './evidence-read.ts';
import { materialType } from './library-values.ts';
import { catchUnavailable } from './validation.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { historicalWorkbookMount, withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import { openWorkbookCorrectionSource } from './workbook-correction.ts';
import { feedbackOf, isWorkbookUnavailable, questionOf } from './workbook-read-helpers.ts';
import { WorkspaceInputError } from './workspace-entry-values.ts';
import {
  workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType, WorkbookSourceMismatch,
  type WorkbookAttempt, type WorkbookPaper,
} from './workbook-values.ts';

type Read = { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> };

export async function openWorkbookStudySource(
  scope: ActivityEvidenceReadScope, read: Read, teaching: Pick<ReadContext, 'fact'>,
  paperId: FactId, submission: FactSnapshot, itemId: string,
) {
  if (submission.type !== workbookAttemptType) return;
  const attempt = workbookAttempt(submission.value);
  const question = questionOf(attempt.paper, itemId);
  if (!question || !attempt.feedback.some(item => item.questionId === itemId && item.answer !== null)) return;
  return catchUnavailable(async () => {
    const mount = await historicalWorkbookMount(scope, paperId, submission, read, isWorkbookUnavailable);
    if (!mount?.attemptRef) return;
    await openWorkbookCorrectionSource(withWorkbookWorkspaceBasis(teaching), attempt.paper.materialId, question);
    await readFrozenWorkbookBank(read, attempt.paper);
    return { paper: mount.paper, attempt: mount.attemptRef, itemId, href: `/papers/${paperId}?${new URLSearchParams({ attempt: mount.attemptRef.id, item: itemId })}` };
  }, isWorkbookUnavailable);
}

export function workbookStudyReaders(
  tx: ReadTransaction, storage: ReadContext, teaching: ReadContext & { readonly checksWorkspaceBasis: true },
) {
  // 只保留本快照最近一卷，不按标词数量累积作答、题面和来源事实。
  let last: { paperId: string; rev: number; attemptId: string | undefined; pending: ReturnType<typeof openFrozenPaper> } | undefined;
  async function questionSource(paperId: string, rev: number, questionId: string, attemptId: string | undefined) {
    if (!last || last.paperId !== paperId || last.rev !== rev || last.attemptId !== attemptId) {
      // 词汇读取器已沿工作区依据核对授权恢复，不再按旧代次重复拒绝题源。
      last = { paperId, rev, attemptId, pending: openFrozenPaper(tx, storage, teaching, paperId, rev, attemptId, teaching) };
    }
    return (await last.pending)?.question(questionId);
  }
  async function answer(attemptId: string, questionId: string) {
    const current = await last?.pending;
    if (current?.submitted !== attemptId || !current.authorized.has(questionId)) return;
    return submittedFeedback(current.attempt, questionId);
  }
  return { material: teaching, question: { fact: storage.fact, questionSource }, answer };
}

export async function readFrozenQuestionText(
  scope: ReadTransaction, read: Read, teaching: Pick<ReadContext, 'fact'>,
  paperId: string, paperRev: number, questionId: string, attemptId: string | undefined,
): Promise<{ title: string; text: string } | undefined> {
  const source = await openFrozenPaper(scope, read, teaching, paperId, paperRev, attemptId);
  return source?.question(questionId);
}

async function readAttempt(read: Read, id: FactId) {
  const fact = await readable(() => read.fact(id, { mode: 'following' }));
  return fact?.type === workbookAttemptType ? workbookAttempt(fact.value) : undefined;
}

async function openFrozenPaper(
  scope: ReadTransaction, read: Read, teaching: Pick<ReadContext, 'fact'>,
  paperId: string, paperRev: number, attemptId: string | undefined,
  questionSources: Read = withWorkbookWorkspaceBasis(teaching),
) {
  const submitted = attemptId ? factId(attemptId) : (await listFactIds(scope, {
    types: [workbookAttemptType], purpose: 'storage', jsonField: ['paperId', paperId], order: 'created_desc', limit: 1,
  }))[0];
  const attempt = submitted ? await readAttempt(read, submitted) : undefined;
  let paper: WorkbookPaper;
  if (submitted) {
    if (attempt?.paperId !== paperId) return;
    paper = attempt.paper;
  } else {
    const fact = await readable(() => read.fact(factId(paperId), { mode: 'pinned', rev: paperRev as Revision }));
    if (fact?.type !== workbookPaperType) return;
    paper = workbookPaper(fact.value);
  }
  async function verifyPaper() {
    if (paper.materialId !== null) {
      const material = await teaching.fact(factId(paper.materialId), { mode: 'following', requirePurpose: 'teaching' });
      if (material.type !== materialType) throw new WorkbookSourceMismatch('来源材料当前不可读取。');
    }
    await readFrozenWorkbookBank(teaching, paper);
  }
  let verified: Promise<void> | undefined;
  const authorized = new Set<string>();
  const question = (id: string) => catchUnavailable(async () => {
    const item = questionOf(paper, id);
    if (!item) return;
    await (verified ??= verifyPaper());
    if (!authorized.has(id) && item.kind !== 'bank' && item.sourceQuestionRef) {
      const source = await questionSources.fact(factId(item.sourceQuestionRef.id), {
        mode: 'pinned', rev: item.sourceQuestionRef.rev, requirePurpose: 'teaching',
      });
      if (source.type !== 'content.asset' && source.type !== 'activity.workspaceEntry') {
        throw new WorkbookSourceMismatch('来源题目当前不可读取。');
      }
    }
    authorized.add(id);
    return { title: paper.title, text: item.prompt };
  }, error => isWorkbookUnavailable(error) || error instanceof WorkspaceInputError);
  return { submitted, attempt, question, authorized };
}

export async function readSubmittedFeedback(read: Read, attemptId: string, questionId: string) {
  return submittedFeedback(await readAttempt(read, factId(attemptId)), questionId);
}

function submittedFeedback(attempt: WorkbookAttempt | undefined, questionId: string) {
  const feedback = attempt && feedbackOf(attempt, questionId);
  if (!feedback) return;
  const known = ['correct', 'incorrect', 'partial', 'pending'] as const;
  if (feedback.answer == null) return { state: 'unsubmitted', text: null } as const;
  const state = known.find(result => result === feedback.result) ?? 'unknown';
  return { state, text: String(feedback.answer) } as const;
}
