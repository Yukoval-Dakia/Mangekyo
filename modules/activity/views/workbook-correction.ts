import type { WorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import {
  factId, revisionsOnlyChangeGrants, type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision,
} from '@mangekyo/kernel';
import type { AssessmentResult } from './assessment-values.ts';
import { sameHelpRef } from './help-exposure-values.ts';
import { materialType } from './library-values.ts';
import { catchUnavailable, memoAsync, openAttachmentReader, openFactOrNull, optionalRecord, scoreReleaseItem } from './validation.ts';
import { readWorkbookQuestionAttachments } from './workbook-attachments.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import { isWorkbookUnavailable, releaseItemOf } from './workbook-read-helpers.ts';
import {
  gradeWorkbookQuestion, normalizeExactWorkbookAnswer, workbookAttempt, workbookAttemptType, WorkbookSourceMismatch,
  type WorkbookAnswer, type WorkbookAttempt, type WorkbookQuestion, type WorkbookRubricAssessmentView,
} from './workbook-values.ts';
import { WorkspaceInputError } from './workspace-entry-values.ts';
import { workbookCorrection, workbookCorrectionTarget, type SavedCorrection, type WorkbookCorrectionVerdict } from './workbook-correction-values.ts';

export function gradeWorkbookCorrectionAnswer(
  attempt: WorkbookAttempt, question: WorkbookQuestion, index: number, rawAnswer: WorkbookAnswer,
): { readonly correctedAnswer: WorkbookAnswer; readonly verdict: WorkbookCorrectionVerdict } {
  const supplied = typeof rawAnswer === 'number' ? String(rawAnswer) : rawAnswer;
  const { answer: correctedAnswer, feedback: { result } } = gradeWorkbookQuestion(attempt.paper, question, supplied, index);
  const grade = { correctedAnswer, verdict: result === 'unanswered' ? 'pending' as const : result };
  if (question.kind !== 'bank' || grade.verdict !== 'pending' || correctedAnswer === null) return grade;
  const criteria = releaseItemOf(attempt.paper, question.id)?.criteria;
  if (criteria?.length !== 1 || criteria[0]?.evaluator.id !== 'frozen-value-match') return grade;
  const equivalent = optionalRecord(criteria[0].parameters)?.equivalentAnswers;
  if (!Array.isArray(equivalent) || !equivalent.length) return grade;
  const norm = normalizeExactWorkbookAnswer(String(correctedAnswer));
  const matches = equivalent.some(e => e.value !== undefined && normalizeExactWorkbookAnswer(String(e.value)) === norm);
  return { correctedAnswer, verdict: matches ? 'correct' : 'incorrect' };
}

export async function readWorkbookCorrections(ids: readonly FactId[], read: ReadContext, unavailable: (error: unknown) => boolean) {
  const saved: SavedCorrection[] = [];
  for (const id of ids) {
    const fact = await openFactOrNull(read, id, { mode: 'following' }, unavailable);
    if (!fact) continue;
    saved.push({ ...workbookCorrection(fact.value), id });
  }
  return groupWorkbookCorrections(saved);
}

export function groupWorkbookCorrections(saved: readonly SavedCorrection[]) {
  const byAttempt = Map.groupBy(saved, row => row.attempt.id);
  for (const rows of byAttempt.values()) {
    rows.sort((a, b) => Date.parse(a.correctedAt) - Date.parse(b.correctedAt) || a.id.localeCompare(b.id));
  }
  return byAttempt;
}

export const sameWorkbookCorrectionAttempt = (saved: SavedCorrection, original: FactSnapshot) =>
  sameHelpRef(saved.attempt, original.ref) && saved.accessEpoch === original.accessEpoch;

export const correctionCompleted = (saved: SavedCorrection) =>
  saved.repairedStepIndex === undefined ? saved.verdict !== 'incorrect' : saved.verdict === 'correct';

// 仅供本人回看与去重。教学证据仍须精确匹配作答版本和授权代次。
export async function personalWorkbookCorrections(
  tx: ReadTransaction, original: FactSnapshot, paperId: string, itemIds: readonly string[], rows: readonly SavedCorrection[],
) {
  const { id, rev } = original.ref;
  const matches: SavedCorrection[] = [];
  if (!rows.length || !itemIds.length) return matches;
  const grantsOnly = memoAsync((from: Revision) => revisionsOnlyChangeGrants(tx, id, from, rev));
  for (const saved of rows) {
    if (saved.paperId !== paperId || saved.attempt.id !== id || !itemIds.includes(saved.itemId)) continue;
    const delta = rev - saved.attempt.rev;
    if (sameWorkbookCorrectionAttempt(saved, original) ||
        (delta > 0 && BigInt(original.accessEpoch) - BigInt(saved.accessEpoch) === BigInt(delta) &&
          await grantsOnly(saved.attempt.rev))) matches.push(saved);
  }
  return matches;
}

export function workbookCorrectionItems(
  attempt: WorkbookAttempt, assessments: readonly WorkbookRubricAssessmentView[],
  formal?: AssessmentResult, appeals?: WorkbookAppealGrades,
): string[] {
  const latest = new Map(assessments.map(grade => [grade.questionId, grade.verdict]));
  const byItem = Map.groupBy(formal?.outcomes ?? [], outcome => outcome.itemId);
  return attempt.feedback.filter(({ questionId, result }) => {
    if (result === 'unanswered') return false;
    const appeal = appeals?.get(questionId);
    const item = !appeal && releaseItemOf(attempt.paper, questionId);
    if (item) {
      const scored = scoreReleaseItem(item.criteria, byItem.get(questionId) ?? [], questionId);
      return scored !== undefined && scored.earned < scored.maximum;
    }
    const verdict = appeal?.verdict ?? latest.get(questionId) ?? result;
    return verdict === 'incorrect' || verdict === 'partial';
  }).map(({ questionId }) => questionId);
}

// 原答只有照片时，须重开该题的整组原件，不能用其他题的照片或失效的引用代替。
async function openAnsweredItem(read: Pick<ReadContext, 'fact'>, attempt: WorkbookAttempt, question: WorkbookQuestion) {
  if (attempt.answers[question.id] == null) {
    const photos = await readWorkbookQuestionAttachments(openAttachmentReader(read), attempt, question.id);
    if (!photos.length || photos.length !== attempt.questionAttachments?.[question.id]?.length) {
      throw new WorkbookSourceMismatch('找不到该题完整可读的原作答。');
    }
  }
  await openWorkbookCorrectionSource(read, attempt.paper.materialId, question);
}

export async function readableCorrectionItems(
  sources: Pick<ReadContext, 'fact'>, attempt: WorkbookAttempt, eligible: ReadonlySet<string>,
) {
  const ids: string[] = [];
  for (const question of attempt.paper.questions) {
    if (!eligible.has(question.id)) continue;
    const open = () => openAnsweredItem(sources, attempt, question);
    if (await catchUnavailable(() => open().then(() => true), isWorkbookUnavailable)) ids.push(question.id);
  }
  return ids;
}

export async function openWorkbookCorrectionSource(
  read: Pick<ReadContext, 'fact'>, materialId: string | null, question: WorkbookQuestion,
) {
  if (materialId !== null && (await read.fact(factId(materialId), { mode: 'following' })).type !== materialType) {
    throw new WorkbookSourceMismatch('原作答的来源材料无效。');
  }
  if (question.kind !== 'bank' && question.sourceQuestionRef) {
    try { await read.fact(factId(question.sourceQuestionRef.id), { mode: 'pinned', rev: question.sourceQuestionRef.rev }); }
    catch (error) {
      if (error instanceof WorkspaceInputError) throw new WorkbookSourceMismatch(error.message);
      throw error;
    }
  }
}

export async function openWorkbookCorrectionTarget(
  read: ReadContext, target: ReturnType<typeof workbookCorrectionTarget>, historyTx?: ReadTransaction,
) {
  const fact = await read.fact(target.attempt.id, { mode: 'following' });
  if (fact.type !== workbookAttemptType || fact.ref.rev !== target.attempt.rev) {
    throw new WorkbookSourceMismatch('作答已变化，请重新打开原作答。');
  }
  const attempt = workbookAttempt(fact.value);
  const index = attempt.paper.questions.findIndex(item => item.id === target.itemId);
  const question = attempt.paper.questions[index];
  if (attempt.paperId !== target.paperId || !question) {
    throw new WorkbookSourceMismatch('在这份作答中找不到已提交的题位。');
  }
  await openAnsweredItem(withWorkbookWorkspaceBasis(read), attempt, question);
  const basis = attempt.paper.assessmentRelease ? attempt.paper : { ...attempt.paper, questions: [question] };
  await readFrozenWorkbookBank(read, basis, undefined, historyTx);
  return { fact, attempt, question, index };
}
