import { factId, learnerId, type ReadTransaction } from '@mangekyo/kernel';
import { gradeWorkbook, workbookPaper, type WorkbookAttempt } from '../../views/workbook-values.ts';

export const id = (n: number) => factId('01KFS4AAA' + String(n).padStart(17, '0'));
export const learner = learnerId(id(0));
export const unexpected = async (): Promise<never> => { throw new Error('意外读取'); };
export const tx: ReadTransaction = { learner, query: unexpected };

export function gradedPaper(
  questions: readonly object[], answers: object,
  { title = '练习卷', savedAt = '2026-11-19T00:00:00.000Z', paperId = id(1), requestId = 'request-1',
    gradingVersion = 'workbook-v2', questionAttachments = undefined as WorkbookAttempt['questionAttachments'] } = {},
) {
  const paper = workbookPaper({ title, savedAt, questions });
  const attempt = {
    paper, paperId, submittedAt: savedAt, requestId, gradingVersion,
    ...(questionAttachments && { questionAttachments }),
    ...gradeWorkbook(paper, answers, questionAttachments),
  };
  return { paper, attempt };
}
