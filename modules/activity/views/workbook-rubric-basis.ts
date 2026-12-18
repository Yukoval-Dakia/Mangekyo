import {
  type FactId, type FactSnapshot, type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel';
import { catchUnavailable, openFactOrNull, tryOr } from './validation.ts';
import { legacyRubricInput } from './workbook-assessment-values.ts';
import { readWorkbookQuestionAttachments } from './workbook-attachments.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { isWorkbookUnavailable } from './workbook-read-helpers.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
} from './workbook-values.ts';

// 送评和回看都从作答冻结的同一题位重建依赖，不能由历史清单自行声明哪些材料属于本题。
export async function workbookRubricBasis(
  read: Pick<ReadContext, 'fact'>, paperId: FactId, attemptId: FactId, questionId: string, historyTx?: ReadTransaction,
) {
  const paper = await openFactOrNull(read, paperId);
  const submission = await openFactOrNull(read, attemptId);
  if (paper?.type !== workbookPaperType || submission?.type !== workbookAttemptType) return;
  const original = tryOr(() => workbookPaper(paper.value));
  const attempt = tryOr(() => workbookAttempt(submission.value));
  if (!attempt || attempt.paperId !== paperId || !original || !sameWorkbookJson(original, attempt.paper)) return;
  const item = legacyRubricInput(attempt, questionId);
  if (item.state !== 'ready') return;
  const { question } = item;
  const facts = new Map<FactId, FactSnapshot>([[paperId, paper], [attemptId, submission]]);
  if (question.sharedMaterials?.length) {
    const ok = await catchUnavailable(
      () => readFrozenWorkbookBank(read, { ...attempt.paper, questions: [question] }, (fact, mode) => {
        if (mode === 'following') facts.set(fact.ref.id, fact);
      }, historyTx).then(() => true),
      isWorkbookUnavailable,
    );
    if (!ok) return;
  }
  const attached = await readWorkbookQuestionAttachments(async id => {
    const fact = await openFactOrNull(read, id);
    if (fact) facts.set(id, fact);
    return fact ?? null;
  }, attempt, questionId);
  if (attached.length !== (attempt.questionAttachments?.[questionId]?.length ?? 0)) return;
  const inputs = Array.from(facts.values(), ({ ref, accessEpoch }) => ({
    kind: 'fact' as const, id: ref.id, rev: ref.rev, accessEpoch, mode: 'following' as const,
  }));
  const attachmentIds = new Set(attached.map(photo => photo.originalId));
  return { attempt, question, inputs, facts, attachmentIds };
}
