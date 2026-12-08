import type { WorkbookAppealGrades } from '@mangekyo/module-learner/views/workbook-appeal-grade';
import { factId, type FactId, type FactSnapshot, type ReadContext } from '@mangekyo/kernel';
import type { AssessmentResult } from './views/assessment-values.ts';
import { helpRef, sameHelpRef } from './help-exposure-values.ts';
import { materialType } from './library-values.ts';
import { retentionDeadline } from './views/retention-posttest.ts';
import {
  isTick, ITEM_ID_PATTERN, openFactOrNull, parseEnum, pushToMap, scoreReleaseItem, textValue,
} from './validation.ts';
import { object } from './values.ts';
import { readFrozenWorkbookBank } from './workbook-bank.ts';
import { withWorkbookWorkspaceBasis } from './workbook-context-read.ts';
import { questionOf, releaseItemOf } from './workbook-read-helpers.ts';
import {
  gradeWorkbookQuestion, normalizeExactWorkbookAnswer, workbookAttempt, workbookAttemptType, WorkbookSourceMismatch,
  type WorkbookAnswer, type WorkbookAttempt, type WorkbookQuestion, type WorkbookRubricAssessmentView,
} from './views/workbook-values.ts';
import { WorkspaceInputError } from './workspace-values.ts';

export const workbookCorrectionType = 'activity.workbookCorrection';
export const recordWorkbookCorrection = 'activity.recordWorkbookCorrection';
const correctionVerdicts = ['correct', 'incorrect', 'partial', 'self-check', 'pending'] as const;
export type WorkbookCorrectionVerdict = (typeof correctionVerdicts)[number];

function optionalCorrectedAnswer(value: unknown): WorkbookAnswer | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('订正答案格式无效。');
    return value === 0 ? 0 : value;
  }
  if (typeof value !== 'string') throw new Error('订正答案格式无效。');
  return value.trim() ? textValue(value.trim(), () => new Error('订正答案格式无效。'), { limit: 8000 }) : undefined;
}

function optionalCorrectionNote(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('订正备注必须是文字。');
  return value.trim() ? textValue(value, () => new Error('订正备注长度无效。'), { limit: 2000 }) : undefined;
}

export function workbookCorrectionTarget(input: unknown) {
  const row = object(input);
  const { paperId, attempt, itemId } = row;
  if (typeof paperId !== 'string' || typeof itemId !== 'string' || !ITEM_ID_PATTERN.test(itemId)) throw new Error('订正需要原卷、作答和题位。');
  const correctedAnswer = optionalCorrectedAnswer(row.correctedAnswer ?? row.answer);
  const note = optionalCorrectionNote(row.note);
  return {
    paperId: factId(paperId), attempt: helpRef(attempt), itemId,
    ...(correctedAnswer !== undefined ? { correctedAnswer } : {}), ...(note !== undefined ? { note } : {}),
  };
}

export function workbookCorrection(input: unknown) {
  const row = object(input);
  const { accessEpoch, correctedAt, verdict } = row;
  if (!isTick(accessEpoch)) throw new Error('订正缺少原作答的授权代次。');
  const parsedVerdict = verdict === undefined ? undefined : parseEnum(verdict, correctionVerdicts, () => new Error('订正判定结果无效。'));
  return {
    ...workbookCorrectionTarget(row), accessEpoch, correctedAt: retentionDeadline(correctedAt),
    ...(parsedVerdict !== undefined ? { verdict: parsedVerdict } : {}),
  };
}

export function gradeWorkbookCorrectionAnswer(
  attempt: WorkbookAttempt, question: WorkbookQuestion, index: number, rawAnswer: WorkbookAnswer,
): { readonly correctedAnswer: WorkbookAnswer; readonly verdict: WorkbookCorrectionVerdict } {
  const supplied = typeof rawAnswer === 'number' ? String(rawAnswer) : rawAnswer;
  const graded = gradeWorkbookQuestion(attempt.paper, question, supplied, index);
  let verdict: WorkbookCorrectionVerdict = graded.feedback.result === 'unanswered' ? 'pending' : graded.feedback.result;
  if (question.kind === 'bank' && verdict === 'pending' && graded.answer !== null) {
    const criteria = attempt.paper.assessmentRelease?.items.find(item => item.itemId === question.id)?.criteria;
    if (criteria?.length === 1 && criteria[0]?.evaluator.id === 'frozen-value-match') {
      const eq = (criteria[0].parameters as { equivalentAnswers?: readonly { kind?: unknown; value?: unknown }[] } | undefined)?.equivalentAnswers;
      if (Array.isArray(eq) && eq.length) {
        const norm = normalizeExactWorkbookAnswer(String(graded.answer));
        verdict = eq.some(e => e.value !== undefined && normalizeExactWorkbookAnswer(String(e.value)) === norm) ? 'correct' : 'incorrect';
      }
    }
  }
  return { correctedAnswer: graded.answer, verdict };
}

type SavedCorrection = ReturnType<typeof workbookCorrection> & { id: FactId };

export async function readWorkbookCorrections(ids: readonly FactId[], read: ReadContext, unavailable: (error: unknown) => boolean) {
  const byAttempt = new Map<FactId, SavedCorrection[]>();
  for (const id of ids) {
    const fact = await openFactOrNull(read, id, { mode: 'following' }, unavailable);
    if (!fact) continue;
    const data = workbookCorrection(fact.value);
    pushToMap(byAttempt, data.attempt.id, { ...data, id });
  }
  for (const rows of byAttempt.values()) {
    rows.sort((a, b) => Date.parse(a.correctedAt) - Date.parse(b.correctedAt) || a.id.localeCompare(b.id));
  }
  return byAttempt;
}

export const sameWorkbookCorrectionAttempt = (saved: SavedCorrection, original: FactSnapshot) =>
  sameHelpRef(saved.attempt, original.ref) && saved.accessEpoch === original.accessEpoch;

export function workbookCorrectionItems(
  attempt: WorkbookAttempt, assessments: readonly WorkbookRubricAssessmentView[],
  formal?: AssessmentResult, appeals?: WorkbookAppealGrades,
): string[] {
  return attempt.feedback.filter(({ questionId, answer, result }) => {
    if (answer === null) return false;
    const appeal = appeals?.get(questionId);
    if (appeal) return appeal.verdict === 'incorrect' || appeal.verdict === 'partial';
    const item = releaseItemOf(attempt.paper, questionId);
    if (!item) {
      const verdict = assessments.findLast(grade => grade.questionId === questionId)?.verdict ?? result;
      return verdict === 'incorrect' || verdict === 'partial';
    }
    const scored = formal ? scoreReleaseItem(item.criteria, formal.outcomes, questionId, 'strict') : undefined;
    return scored !== undefined && scored.earned < scored.maximum;
  }).map(({ questionId }) => questionId);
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

export async function openWorkbookCorrectionTarget(read: ReadContext, target: ReturnType<typeof workbookCorrectionTarget>) {
  const fact = await read.fact(target.attempt.id, { mode: 'following' });
  if (fact.type !== workbookAttemptType || fact.ref.rev !== target.attempt.rev) {
    throw new WorkbookSourceMismatch('作答已变化，请重新打开原作答。');
  }
  const attempt = workbookAttempt(fact.value);
  const index = attempt.paper.questions.findIndex(item => item.id === target.itemId);
  const question = index >= 0 ? attempt.paper.questions[index] : undefined;
  if (attempt.paperId !== target.paperId || !question ||
      !attempt.feedback.some(item => item.questionId === target.itemId && item.answer !== null)) {
    throw new WorkbookSourceMismatch('在这份作答中找不到已提交的题位。');
  }
  await openWorkbookCorrectionSource(withWorkbookWorkspaceBasis(read), attempt.paper.materialId, question);
  await readFrozenWorkbookBank(read, attempt.paper);
  return { fact, attempt, question, index };
}
